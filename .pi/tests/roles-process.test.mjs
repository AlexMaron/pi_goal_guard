import test from 'node:test';
import assert from 'node:assert/strict';
import { RoleProcesses, processStartedMs } from '../lib/roles-process.ts';
import { probeProcesses } from '../lib/goal-process.ts';

test('identity evidence is per record, batched and cached; unknown fails closed', { skip: process.platform !== 'win32' }, async () => {
  const pid = process.pid; // Existing unrelated occupant for all historical records.
  const sample = (await probeProcesses([pid])).get(pid);
  assert.equal(sample?.pid, pid);
  const start = processStartedMs(sample.startFileTime);
  let clock = 0;
  const calls = [];
  const checks = new RoleProcesses(async pids => {
    calls.push([...new Set(pids)]);
    // Deterministic access denial when resampling after the TTL.
    return calls.length === 1 ? new Map([[pid, sample]]) : new Map();
  }, () => clock);
  const old = { pid, key: 'legacy old', latestStart: start - 2000 };
  const ambiguous = { pid, key: 'legacy recent', latestStart: start + 2000 };
  const pinned = { pid, key: 'exact original', startFileTime: sample.startFileTime };
  const replaced = { pid, key: 'exact replaced', startFileTime: String(BigInt(sample.startFileTime) - 1n), latestStart: start + 2000 };
  for (const ref of [old, ambiguous, pinned, replaced]) assert(checks.busy(ref), 'pending probe never releases the writer');
  await checks.ready();
  for (let i = 0; i < 40; i++) {
    clock = i * 650;
    assert(!checks.busy(old));
    assert(!checks.busy(replaced));
    assert(checks.busy(ambiguous));
    assert(checks.busy(pinned));
    await checks.ready();
  }
  assert.deepEqual(calls, [[pid]], 'one batch, not once per watcher tick');
  clock = 30_001;
  assert(checks.busy(ambiguous));
  await checks.ready();
  assert(checks.busy(ambiguous), 'access failure stays closed');
  assert(!checks.busy(old) && !checks.busy(replaced), 'retirement never reverts even while the PID is occupied');
  assert.deepEqual(calls, [[pid], [pid]]);
});
