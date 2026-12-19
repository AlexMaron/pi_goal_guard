import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { win32 } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { identifyProcess, watchProcess } from '../lib/goal-process.ts';

const windows = { skip: process.platform !== 'win32', timeout: 25_000 };
const event = (emitter, name) => once(emitter, name, { signal: AbortSignal.timeout(12_000) });
const collect = (t, ref) => {
  const reasons = [];
  const result = new Promise(resolve => {
    const cancel = watchProcess(ref, reason => { reasons.push(reason); resolve(reason); });
    t.after(cancel);
  });
  assert.deepEqual(reasons, [], 'callback must not run synchronously');
  return { reasons, result };
};

// Capture only the helper we start; readiness comes from the real Windows helper.
function captureWatch(t, ref, callback) {
  let helper;
  const realSpawn = spawn;
  const spy = t.mock.method(childProcess, 'spawn', (...args) => (helper = realSpawn(...args)));
  syncBuiltinESMExports();
  let cancel;
  try {
    cancel = watchProcess(ref, callback);
    t.after(cancel);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(spy.mock.calls[0].arguments[2].windowsHide, true);
  assert.equal(spy.mock.calls[0].arguments[2].shell, false);
  const lines = createInterface({ input: helper.stdout });
  t.after(() => lines.close());
  return { cancel, ready: event(lines, 'line'), exited: event(helper, 'exit') };
}

function nodeFixture(t, source, ...args) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, ...args], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = event(child, 'exit');
  void exited.catch(() => {});
  const lines = createInterface({ input: child.stdout });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    lines.close();
  });
  return { child, lines, exited };
}

async function target(t) {
  const fixture = nodeFixture(t, `
    import { createInterface } from 'node:readline';
    createInterface({ input: process.stdin }).on('line', line => {
      if (line === 'finish') process.exit(23);
      else if (line === 'ping') console.log('pong');
    });
    setTimeout(() => process.exit(99), 15000);
    console.log('ready');
  `);
  assert.deepEqual(await event(fixture.lines, 'line'), ['ready']);
  const { child, lines } = fixture;
  return {
    ...fixture,
    finish: () => child.stdin.write('finish\n'),
    async ping() {
      const response = event(lines, 'line');
      child.stdin.write('ping\n');
      assert.deepEqual(await response, ['pong']);
    },
  };
}

test('invalid PID/ref (including self and nonnumeric input); immediate cancel is silent', async t => {
  for (const pid of [0, -1, 1.5, NaN, Infinity, 2 ** 32, process.pid, '1; exit']) {
    assert.throws(() => identifyProcess(pid), /Недопустимый PID/);
    assert.match(await collect(t, { pid, startFileTime: '1' }).result, /Ошибка наблюдения.*некорректная ссылка/);
  }
  const other = process.pid === 1 ? 2 : 1;
  for (const ref of [null, { pid: other, startFileTime: '1\n' }, { pid: other, startFileTime: '1; exit' }]) {
    assert.match(await collect(t, ref).result, /некорректная ссылка/);
  }
  const calls = [];
  const cancel = watchProcess(null, reason => calls.push(reason));
  cancel(); cancel();
  await new Promise(setImmediate);
  assert.deepEqual(calls, []);
});

test('unsupported platform does not start a helper', async t => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const fail = () => assert.fail('unexpected child process');
  t.mock.method(childProcess, 'spawn', fail);
  t.mock.method(childProcess, 'spawnSync', fail);
  syncBuiltinESMExports();
  let watch;
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const other = process.pid === 1 ? 2 : 1;
    assert.throws(() => identifyProcess(other), /только в Windows/);
    watch = collect(t, { pid: other, startFileTime: '1' });
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.match(await watch.result, /Ошибка наблюдения.*только в Windows/);
});

test('live fixture: serialized identity, natural exit, once only', windows, async t => {
  const fixture = await target(t);
  const ref = identifyProcess(fixture.child.pid);
  const roundTrip = JSON.parse(JSON.stringify(ref));
  assert.deepEqual(roundTrip, ref);
  assert.equal(ref.pid, fixture.child.pid);
  assert.match(ref.startFileTime, /^\d+$/);
  const reasons = [];
  const watch = captureWatch(t, roundTrip, reason => reasons.push(reason));
  assert.deepEqual(await watch.ready, ['READY']);
  await fixture.ping();
  assert.deepEqual(reasons, []);
  fixture.finish();
  assert.deepEqual(await fixture.exited, [23, null]);
  await watch.exited;
  assert.deepEqual(reasons, [`Процесс PID ${ref.pid} завершился`]);
});

test('already ended fixture: identify throws and watch reports exit', windows, async t => {
  const fixture = await target(t);
  const ref = identifyProcess(fixture.child.pid);
  fixture.finish();
  assert.deepEqual(await fixture.exited, [23, null]);
  assert.throws(() => identifyProcess(ref.pid), /не существует или уже завершился/);
  assert.equal(await collect(t, ref).result, `Процесс PID ${ref.pid} завершился`);
});

test('same live PID, another start identity: replacement reason, not target exit', windows, async t => {
  const fixture = await target(t);
  const ref = identifyProcess(fixture.child.pid);
  const stale = { ...ref, startFileTime: String(BigInt(ref.startFileTime) - 1n) };
  assert.equal(await collect(t, stale).result, `PID ${ref.pid} теперь принадлежит другому процессу`);
  await fixture.ping();
  fixture.finish();
  assert.deepEqual(await fixture.exited, [23, null]);
});

test('cancel reaps the hidden helper but does not affect the target', windows, async t => {
  const fixture = await target(t);
  const ref = identifyProcess(fixture.child.pid);
  const reasons = [];
  const watch = captureWatch(t, ref, reason => reasons.push(reason));
  assert.deepEqual(await watch.ready, ['READY']);
  watch.cancel(); watch.cancel();
  assert.deepEqual(await watch.exited, [0, null]);
  await fixture.ping();
  fixture.finish();
  assert.deepEqual(await fixture.exited, [23, null]);
  assert.deepEqual(reasons, []);
});

test('failed watcher launch reports a distinct error once', windows, async t => {
  const fixture = await target(t);
  const ref = identifyProcess(fixture.child.pid);
  const original = process.env.SystemRoot;
  let watch;
  try {
    process.env.SystemRoot = win32.join(original, `__goal_process_missing_${process.pid}__`);
    watch = collect(t, ref);
  } finally {
    process.env.SystemRoot = original;
  }
  assert.match(await watch.result, /Ошибка наблюдения/);
  await fixture.ping();
  assert.equal(watch.reasons.length, 1);
  fixture.finish();
  assert.deepEqual(await fixture.exited, [23, null]);
});

test('forced death of a fixture owner reaps its watcher, not the target', windows, async t => {
  const fixture = await target(t);
  const ref = identifyProcess(fixture.child.pid);
  const owner = nodeFixture(t, `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { createInterface } from 'node:readline';
    import { watchProcess } from ${JSON.stringify(new URL('../lib/goal-process.ts', import.meta.url).href)};
    const spawn = childProcess.spawn;
    childProcess.spawn = (...args) => {
      const helper = spawn(...args);
      createInterface({ input: helper.stdout }).once('line', line => {
        if (line !== 'READY') throw Error('unexpected helper output');
        console.log(helper.pid);
      });
      return helper;
    };
    syncBuiltinESMExports();
    watchProcess(JSON.parse(process.argv[1]), reason => { throw Error(reason); });
  `, JSON.stringify(ref));
  const [pidText] = await event(owner.lines, 'line');
  assert.match(pidText, /^\d+$/);
  const helperRef = identifyProcess(Number(pidText));
  const watchdog = collect(t, helperRef);
  await fixture.ping();
  assert.deepEqual(watchdog.reasons, []);
  assert.equal(owner.child.kill('SIGKILL'), true);
  await owner.exited;
  assert.equal(await watchdog.result, `Процесс PID ${helperRef.pid} завершился`);
  await fixture.ping();
  fixture.finish();
  assert.deepEqual(await fixture.exited, [23, null]);
});
