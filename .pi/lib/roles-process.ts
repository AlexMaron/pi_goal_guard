import { probeProcesses, validIdentity, type ProcessObservation } from './goal-process.ts';

const WINDOWS_EPOCH_MS = 11_644_473_600_000n;
const RETRY_MS = 30_000;
const BATCH_LIMIT = 128;

export function processStartedMs(startFileTime: string) {
  return Number(BigInt(startFileTime) / 10_000n - WINDOWS_EPOCH_MS);
}

export type RoleProcess = {
  pid: number;
  // Must identify the immutable registry record, not just its PID.
  key: string;
  // A witnessed upper bound on creation of the original PID, with clock/file
  // precision slack already added. Never substitute an elapsed-time lease.
  latestStart?: number;
  startFileTime?: string;
};

type Sample = { until: number; retired: boolean };

export class RoleProcesses {
  private samples = new Map<string, Sample>();
  private queue = new Map<string, RoleProcess>();
  private drain: Promise<void> | undefined;

  private readonly probe: typeof probeProcesses;
  private readonly now: () => number;

  constructor(probe = probeProcesses, now = () => performance.now()) {
    this.probe = probe;
    this.now = now;
  }

  // Unknown stays busy. A retirement result is monotonic for this record, even
  // if the numeric PID changes hands again. A positive match is NOT permanent.
  busy(ref: RoleProcess) {
    const cached = this.samples.get(ref.key);
    if (cached?.retired) return false;
    try { process.kill(ref.pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    }
    if (process.platform === 'win32' && (!cached || this.now() >= cached.until)) {
      this.queue.set(ref.key, ref);
      this.drain ??= Promise.resolve().then(() => this.flush());
    }
    return true;
  }

  // Call outside the registry lock. Inside the transaction always re-read the
  // actual records and fail closed on anything that was not probed.
  async ready() { await this.drain; }

  private async flush() {
    try {
      while (this.queue.size) {
        const refs = [...this.queue.values()].slice(0, BATCH_LIMIT);
        for (const ref of refs) {
          this.queue.delete(ref.key);
          this.samples.set(ref.key, { until: Infinity, retired: false });
        }
        let sample = new Map<number, ProcessObservation>();
        try { sample = await this.probe(refs.map(ref => ref.pid)); }
        catch { /* Failure to prove retirement never releases a lease. */ }
        const until = this.now() + RETRY_MS;
        for (const ref of refs) {
          const observation = sample.get(ref.pid);
          const retired = observation === 'gone' || (observation !== undefined && (
            validIdentity(ref.startFileTime) ? observation.startFileTime !== ref.startFileTime
              : ref.latestStart !== undefined && processStartedMs(observation.startFileTime) > ref.latestStart
          ));
          this.samples.set(ref.key, { until, retired });
        }
      }
    } finally { this.drain = undefined; }
  }
}
