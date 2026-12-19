import { execFile, spawn, spawnSync } from 'node:child_process';
import { win32 } from 'node:path';

/** Local Windows identity. FILETIME is decimal text to preserve all bits in JSON. */
export interface ProcessRef {
  readonly pid: number;
  readonly startFileTime: string;
}

const UNSUPPORTED = 'Наблюдение за процессами поддерживается только в Windows';
const WATCH_ERROR = 'Ошибка наблюдения за процессом';
const INVALID_PID = 'Недопустимый PID';
const GONE = 10;
const REPLACED = 11;
const FAILURE = 12;
const STARTUP_TIMEOUT_MS = 10_000;

// Use the same kernel handle for GetProcessTimes and the wait. Process.Handle in
// Windows PowerShell's .NET Framework can demand more access than needed here.
// Only PROCESS_QUERY_LIMITED_INFORMATION and SYNCHRONIZE are requested.
const script = String.raw`
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class PiGoalProcess {
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern SafeWaitHandle OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")]
  private static extern uint GetProcessId(SafeWaitHandle process);
  [DllImport("kernel32.dll")]
  private static extern bool GetProcessTimes(SafeWaitHandle process, out long creation,
      out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll")]
  private static extern uint WaitForSingleObject(SafeWaitHandle process, uint milliseconds);

  private const uint Rights = 0x1000u | 0x100000u;
  private const uint Signaled = 0u, Timeout = 258u;

  private sealed class ProcessWait : WaitHandle {
    public ProcessWait(SafeWaitHandle handle) {
      // Borrow the handle, which stays owned by Run's outer using block.
      SafeWaitHandle = new SafeWaitHandle(handle.DangerousGetHandle(), false);
    }
  }

  // The private stdin pipe has no data protocol. A single blocking read ends
  // on cancellation or parent death (even forced termination), without PID lookup.
  private static void WaitForParentPipe(ManualResetEvent parentGone) {
    try { Console.OpenStandardInput().ReadByte(); }
    catch (IOException) { /* A broken pipe also ends the watch. */ }
    parentGone.Set();
  }

  public static int QueryBatch(string pids) {
    foreach (string item in pids.Split(',')) {
      uint pid = UInt32.Parse(item, CultureInfo.InvariantCulture);
      Console.Write(item + " ");
      int status = Run(pid, "");
      if (status != 0) Console.WriteLine("-" + status);
    }
    return 0;
  }

  public static int Run(uint pid, string expected) {
    var process = OpenProcess(Rights, false, pid);
    int openError = Marshal.GetLastWin32Error();
    using (process) {
      if (process.IsInvalid) return openError == 87 ? ${GONE} : ${FAILURE};
      uint actualPid = GetProcessId(process);
      if (actualPid == 0) return ${FAILURE};
      if (actualPid != pid) return ${GONE};
      long creation, exit, kernel, user;
      if (!GetProcessTimes(process, out creation, out exit, out kernel, out user) || creation <= 0)
        return ${FAILURE};
      string identity = creation.ToString(CultureInfo.InvariantCulture);
      if (String.IsNullOrEmpty(expected)) {
        uint state = WaitForSingleObject(process, 0);
        if (state == Signaled) return ${GONE};
        if (state != Timeout) return ${FAILURE};
        Console.WriteLine(identity);
        return 0;
      }
      if (!String.Equals(identity, expected, StringComparison.Ordinal)) return ${REPLACED};
      // If the target exits first, the pipe thread may still be blocked. The
      // event stays owned by that background thread until the helper exits.
      var parentGone = new ManualResetEvent(false);
      var pipe = new Thread(() => WaitForParentPipe(parentGone)) { IsBackground = true };
      using (var target = new ProcessWait(process)) {
        pipe.Start();
        Console.WriteLine("READY");
        return WaitHandle.WaitAny(new WaitHandle[] { parentGone, target }) == 0 ? 0 : ${GONE};
      }
    }
  }
}
'@
  if ($env:PI_GOAL_PROCESS_BATCH) { exit ([PiGoalProcess]::QueryBatch($env:PI_GOAL_PROCESS_BATCH)) }
  exit ([PiGoalProcess]::Run([uint32]$env:PI_GOAL_PROCESS_PID, $env:PI_GOAL_PROCESS_START))
} catch {
  exit ${FAILURE}
}
`;
const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];

function validPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid <= 0xffffffff && pid !== process.pid;
}

export function validIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 19 &&
    value[0] !== '0' && !/\D/.test(value) && BigInt(value) <= 0x7fffffffffffffffn;
}

function helper(pid: number, startFileTime = '', batch = '') {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:\\/i.test(root)) throw new Error('Не найден системный каталог Windows');
  const cwd = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0');
  return {
    file: win32.join(cwd, 'powershell.exe'),
    options: {
      cwd,
      windowsHide: true,
      shell: false,
      env: { ...process.env, PI_GOAL_PROCESS_PID: String(pid), PI_GOAL_PROCESS_START: startFileTime, PI_GOAL_PROCESS_BATCH: batch },
    },
  };
}

/** Resolve a live PID at a single point in time. The process can exit after that point. */
export function identifyProcess(pid: number): ProcessRef {
  if (!validPid(pid)) throw new Error(INVALID_PID);
  if (process.platform !== 'win32') throw new Error(UNSUPPORTED);
  const { file, options } = helper(pid);
  const result = spawnSync(file, args, { ...options, encoding: 'utf8', timeout: STARTUP_TIMEOUT_MS, maxBuffer: 16_384 });
  if (!result.error && result.status === GONE) throw new Error(`Процесс с PID ${pid} не существует или уже завершился`);
  const startFileTime = result.stdout?.trim();
  if (result.error || result.status !== 0 || !validIdentity(startFileTime)) {
    throw new Error(`Не удалось установить время запуска процесса PID ${pid}`, { cause: result.error });
  }
  return { pid, startFileTime };
}

export type ProcessObservation = ProcessRef | 'gone' | undefined;

/** Async batch using the same kernel query. Missing/denied/timed out is unknown, not an exit. */
export async function probeProcesses(pids: readonly number[]): Promise<Map<number, ProcessObservation>> {
  const batch = [...new Set(pids)].filter(pid => Number.isInteger(pid) && pid > 0 && pid <= 0xffffffff);
  const result = new Map<number, ProcessObservation>();
  if (process.platform !== 'win32' || !batch.length) return result;
  const { file, options } = helper(0, '', batch.join(','));
  const allowed = new Set(batch);
  return await new Promise(resolve => {
    execFile(file, args, { ...options, encoding: 'utf8', timeout: STARTUP_TIMEOUT_MS, maxBuffer: 65_536 }, (error, stdout) => {
      if (!error) for (const line of stdout.trim().split(/\r?\n/)) {
        const [rawPid, value] = line.trim().split(' ');
        const pid = Number(rawPid);
        if (!allowed.has(pid)) continue;
        if (value === `-${GONE}`) result.set(pid, 'gone');
        else if (validIdentity(value)) result.set(pid, { pid, startFileTime: value });
      }
      resolve(result);
    });
  });
}

/** Reports a stop reason, never a verdict on task success. Cancel is silent and idempotent. */
export function watchProcess(ref: ProcessRef, callback: (reason: string) => void): () => void {
  let done = false;
  let closePipe: (() => void) | undefined;
  const cancel = () => {
    if (done) return;
    done = true;
    closePipe?.();
    closePipe = undefined;
  };
  const report = (reason: string) => {
    if (done) return;
    cancel();
    callback(reason);
  };
  try {
    const { pid, startFileTime } = ref ?? {};
    if (!validPid(pid) || !validIdentity(startFileTime)) {
      queueMicrotask(() => report(`${WATCH_ERROR}: некорректная ссылка`));
    } else if (process.platform !== 'win32') {
      queueMicrotask(() => report(`${WATCH_ERROR}: ${UNSUPPORTED}`));
    } else {
      const { file, options } = helper(pid, startFileTime);
      const child = spawn(file, args, { ...options, stdio: ['pipe', 'pipe', 'ignore'] });
      // Only bootstrap is timed. After READY there is no timer and no PID polling.
      const startup = setTimeout(() => {
        child.kill(); // This is the helper's ChildProcess, never the target PID.
        report(`${WATCH_ERROR} PID ${pid}: истекло время запуска наблюдателя`);
      }, STARTUP_TIMEOUT_MS);
      closePipe = () => child.stdin.destroy();
      const failed = () => report(`${WATCH_ERROR} PID ${pid}`);
      child.stdout.once('data', () => clearTimeout(startup)); // the helper's only watch-mode output is READY
      child.stdout.on('error', failed);
      child.stdin.on('error', failed);
      child.once('error', () => {
        clearTimeout(startup);
        failed();
      });
      child.once('exit', code => {
        clearTimeout(startup);
        if (code === GONE) report(`Процесс PID ${pid} завершился`);
        else if (code === REPLACED) report(`PID ${pid} теперь принадлежит другому процессу`);
        else failed();
      });
    }
  } catch {
    queueMicrotask(() => report(WATCH_ERROR));
  }
  return cancel;
}
