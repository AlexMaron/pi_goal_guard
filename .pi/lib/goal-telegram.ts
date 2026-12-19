import {createHash, randomUUID} from 'node:crypto';
import * as fs from 'node:fs';
import {homedir} from 'node:os';
import * as path from 'node:path';
import {performance} from 'node:perf_hooks';

const POLL = 5_000, TIMEOUT = 4_000, MAX_TTL = 120_000, BATCH = 8, QUEUE = 256;
const MAX_RESPONSE = 32_768, MAX_DISK = 512_000;
const DEVICE = /^[a-z][a-z0-9_-]{0,31}$/;
export const PLAN_NAME = /^[a-zA-Z0-9_-]{1,80}$/;
const settings = ['GG_HUB_URL', 'GG_DEVICE_ID', 'GG_DEVICE_TOKEN', 'GG_SESSION_ID',
  'GG_ALLOWED_PLANS', 'GG_ALLOW_TEXT_START', 'GG_ALLOW_PRIVILEGED_RESUME'] as const;
const eventText = {
  stage_done: 'Stage accepted.', done: 'Goal accepted.', blocked: 'Goal blocked.',
  surrendered: 'Goal surrendered.', error: 'Goal Guard needs attention.',
} as const;
export type EventKind = keyof typeof eventText;
type Event = {id: string; type: EventKind; text: string};
export type Ack = {ok: boolean; text: AckText};
type Receipt = Ack & {id: string};
type Queue = {events: Event[]; acks: Receipt[]};
const statusTexts = ['Guard idle.', 'Guard active.', 'Guard waiting.', 'Guard paused.',
  'Guard blocked.', 'Guard done.', 'Guard surrendered.', 'Local STOP/HOLD present.', 'Guard configuration unavailable.'] as const;
export type GuardStatus = typeof statusTexts[number];
const ackTexts = [...statusTexts, 'No active goal.', 'Guard resumed.', 'Nothing to resume.',
  'Privileged resume not allowed.', 'Session busy.', 'Goal already in progress.', 'Plan not allowed.',
  'Text start not allowed.', 'Invalid goal text.', 'Goal started.', 'Command expired.', 'Goal changed.',
  'Command not applied.', 'Command outcome unknown; not repeated.'] as const;
type AckText = typeof ackTexts[number];
export type Command = {id: string; sessionId: string; action: 'status'|'stop'|'resume'|'start'|'plan'; arg: string; expiresAt: number};
export type TelegramConfig = {url: string; device: string; token: string; sessionId: string;
  plans: ReadonlySet<string>; textStart: boolean; privilegedResume: boolean};

type Adapter = {
  current: () => boolean;
  snapshot: () => {status: GuardStatus; active: boolean; revision: string};
  apply: (command: Command, revision: string) => Ack;
  warn: (message: string) => void;
};

const id = (x: unknown): x is string => typeof x === 'string' && !!x.trim() && x.length <= 128;
const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const absent = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
const key = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const canonical = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
const invalid = () => new Error('Invalid Goal Guard Telegram data');

function within(parent: string, child: string) {
  const rel = path.relative(canonical(parent), canonical(child));
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}
function outsideProject(cwd: string, file: string) {
  if (within(fs.realpathSync(cwd), file)) throw invalid();
  for (let dir = file; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) throw invalid();
    if (path.dirname(dir) === dir) break;
  }
}
function readJson(file: string, max: number, privateFile = false): unknown {
  if (!fs.lstatSync(file).isFile()) throw invalid(); // don't open pipes, devices or queue symlinks
  const fd = fs.openSync(file, 'r');
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > max || (privateFile && process.platform !== 'win32' &&
        ((st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())))) throw invalid();
    const buf = Buffer.alloc(st.size + 1);
    const size = fs.readSync(fd, buf, 0, buf.length, 0);
    if (size !== st.size) throw invalid();
    return JSON.parse(buf.toString('utf8', 0, size));
  } finally { fs.closeSync(fd); }
}
export function telegramConfig(cwd: string, sessionId: string, env = process.env): TelegramConfig | undefined {
  const selectedFile = env.GG_CONFIG_FILE;
  const hasEnv = settings.some(name => env[name] !== undefined);
  if (selectedFile === undefined && !hasEnv) return;
  let source: Record<string, unknown> = env;
  if (selectedFile !== undefined) {
    if (hasEnv || !path.isAbsolute(selectedFile)) throw invalid();
    const file = fs.realpathSync(selectedFile);
    outsideProject(cwd, file);
    if (!within(fs.realpathSync(homedir()), file)) throw invalid();
    const value = readJson(file, 16_384, true);
    if (!obj(value) || Object.keys(value).some(k => !settings.some(s => s === k))) throw invalid();
    source = value;
  }
  const {GG_HUB_URL: raw, GG_DEVICE_ID: device, GG_DEVICE_TOKEN: token, GG_SESSION_ID: bound} = source;
  if (!id(bound)) throw invalid();
  if (bound !== sessionId) return;
  if (typeof raw !== 'string' || raw.length > 2048 || !/^https?:\/\/[^/@?#\\\s]+\/?$/i.test(raw) ||
      typeof device !== 'string' || !DEVICE.test(device) || typeof token !== 'string' ||
      Buffer.byteLength(token) < 32 || token.length > 4096 || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) ||
      bound.includes(token) || device.includes(token) || raw.includes(token)) throw invalid();
  const url = new URL(raw);
  const loopback = url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (url.username || url.password || url.pathname !== '/' ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) ||
      (url.protocol === 'https:' && env.NODE_TLS_REJECT_UNAUTHORIZED === '0')) throw invalid();
  for (const name of settings.slice(4)) {
    const value = source[name];
    if (value !== undefined && (typeof value !== 'string' || value.length > 8192)) throw invalid();
    if (name !== 'GG_ALLOWED_PLANS' && value !== undefined && value !== '0' && value !== '1') throw invalid();
  }
  const plans = (source.GG_ALLOWED_PLANS as string | undefined ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (plans.some(p => !PLAN_NAME.test(p) || p.includes(token))) throw invalid();
  return {url: new URL('/v1/sync', url).href, device, token, sessionId: bound, plans: new Set(plans),
    textStart: source.GG_ALLOW_TEXT_START === '1', privilegedResume: source.GG_ALLOW_PRIVILEGED_RESUME === '1'};
}

function safeId(value: unknown, token: string): value is string { return id(value) && !value.includes(token); }
function receipt(value: unknown, token: string): value is Receipt {
  return obj(value) && safeId(value.id, token) && typeof value.ok === 'boolean' && ackTexts.some(t => t === value.text);
}
function event(value: unknown, token: string): value is Event {
  return obj(value) && safeId(value.id, token) && Object.keys(eventText).some(t => t === value.type && eventText[t as EventKind] === value.text);
}
function loadQueue(file: string, token: string): Queue {
  try {
    const data = readJson(file, MAX_DISK);
    if (!obj(data) || !Array.isArray(data.events) || !Array.isArray(data.acks) ||
        data.events.length > QUEUE || data.acks.length > QUEUE || !data.events.every(e => event(e, token)) ||
        !data.acks.every(a => receipt(a, token))) throw invalid();
    return {events: data.events.map(({id, type, text}) => ({id, type, text})),
      acks: data.acks.map(({id, ok, text}) => ({id, ok, text}))};
  } catch (e) { if (!absent(e)) throw e; return {events: [], acks: []}; }
}
function atomic(file: string, data: unknown) {
  const next = file + '.next'; // single writer holds the session lock
  fs.rmSync(next, {force: true});
  fs.writeFileSync(next, JSON.stringify(data), {mode: 0o600, flag: 'wx', flush: true});
  fs.renameSync(next, file);
  if (process.platform !== 'win32') {
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
}
// Pi's fetch can use a global environment proxy dispatcher. Never send a
// cleartext loopback bearer via such a proxy (regardless of NO_PROXY syntax).
function unsafeTransport(cfg: TelegramConfig) {
  return cfg.url.startsWith('http:')
    ? Object.entries(process.env).some(([name, value]) => /^(?:https?|all)_proxy$/i.test(name) && !!value)
    : process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0';
}
function privateDir(dir: string) {
  fs.mkdirSync(dir, {mode: 0o700, recursive: true});
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || (process.platform !== 'win32' &&
      ((st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())))) throw invalid();
  return dir;
}
async function body(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw invalid();
  const buf = Buffer.alloc(MAX_RESPONSE);
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(buf.subarray(0, size)));
      if (size + chunk.value.length > buf.length) throw invalid();
      buf.set(chunk.value, size);
      size += chunk.value.length;
    }
  } finally { void reader.cancel().catch(() => {}); }
}
function command(value: unknown, cfg: TelegramConfig): Command | undefined {
  if (!obj(value) || !Array.isArray(value.commands) || value.commands.length > 1) throw invalid();
  if (!value.commands.length) return;
  const c: unknown = value.commands[0];
  if (!obj(c) || !safeId(c.id, cfg.token) || !id(c.sessionId) || typeof c.arg !== 'string' || c.arg.length > 3000 ||
      typeof c.expiresAt !== 'number' || !Number.isSafeInteger(c.expiresAt)) throw invalid();
  const {id: cid, sessionId, action, arg, expiresAt} = c;
  if (action !== 'status' && action !== 'stop' && action !== 'resume' && action !== 'plan' && action !== 'start') throw invalid();
  if ((action === 'status' || action === 'stop' || action === 'resume') && arg !== '') throw invalid();
  if (sessionId !== cfg.sessionId) return;
  return {id: cid, sessionId, action, arg, expiresAt};
}

/** Polling is independent of Guard's turn scheduler. This module cannot send Pi prompts or invoke tools. */
export function connectTelegram(cfg: TelegramConfig, cwd: string, sessionFile: string, adapter: Adapter) {
  if (unsafeTransport(cfg)) throw invalid();
  const root = path.join(fs.realpathSync(homedir()), '.pi-goal-telegram');
  outsideProject(cwd, root);
  privateDir(root);
  const dir = privateDir(path.join(root, key(cfg.sessionId)));
  const lock = path.join(dir, 'client.lock');
  fs.mkdirSync(lock, {mode: 0o700}); // fail closed on a duplicate or after an unclean exit
  let closed = false, timer: ReturnType<typeof setTimeout> | undefined, request: AbortController | undefined;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    request?.abort();
    try { fs.rmdirSync(lock); } catch { adapter.warn('Goal Guard Telegram: could not release client lock.'); }
  }
  let spool: string, seen: string, queue: Queue;
  try {
    const binding = path.join(dir, 'session.json');
    const bound = {cwd: canonical(fs.realpathSync(cwd)), file: canonical(fs.realpathSync(sessionFile))};
    try {
      const saved = readJson(binding, 16_384);
      if (!obj(saved) || saved.cwd !== bound.cwd || saved.file !== bound.file) throw invalid();
    } catch (e) { if (!absent(e)) throw e; atomic(binding, bound); }
    const route = privateDir(path.join(dir, key(cfg.url, cfg.device)));
    seen = privateDir(path.join(route, 'commands'));
    spool = path.join(route, 'queue.json');
    queue = loadQueue(spool, cfg.token);
  } catch (e) { close(); throw e; }

  const current = () => !closed && adapter.current();
  function save(next: Queue) { atomic(spool, next); queue = next; }
  function storageFault() {
    close();
    adapter.warn('Goal Guard Telegram: local queue unavailable; client disabled.');
  }
  let overflow = false;
  function enqueue(...types: EventKind[]) {
    if (!current() || !types.length) return;
    const room = QUEUE - queue.events.length;
    if (types.length > room && !overflow) {
      overflow = true;
      adapter.warn('Goal Guard Telegram: event queue full; new events may be lost.');
    }
    if (!room) return;
    try { save({...queue, events: [...queue.events, ...types.slice(0, room).map(type => ({id: randomUUID(), type, text: eventText[type]}))]}); }
    catch { storageFault(); }
  }
  function apply(c: Command, revision: string, receivedAt: number) {
    if (queue.acks.some(a => a.id === c.id) || queue.acks.length >= QUEUE) return;
    const file = path.join(seen, key(c.id) + '.json');
    let ack: Receipt;
    try {
      const saved = readJson(file, 4096);
      if (!receipt(saved, cfg.token) || saved.id !== c.id) throw invalid();
      ack = {id: saved.id, ok: saved.ok, text: saved.text};
    } catch (e) {
      if (!absent(e)) throw e;
      const pending: Receipt = {id: c.id, ok: false, text: 'Command outcome unknown; not repeated.'};
      atomic(file, pending); // reserve before mutating Guard, even if the next process never sees an ack
      if (!current()) return;
      const now = Date.now();
      let result: Ack;
      if (c.expiresAt <= now || c.expiresAt > receivedAt + MAX_TTL) result = {ok: false, text: 'Command expired.'};
      else if (c.arg.includes(cfg.token)) result = {ok: false, text: 'Command not applied.'};
      else {
        try { result = adapter.apply(c, revision); }
        catch { result = {ok: false, text: 'Command outcome unknown; not repeated.'}; }
      }
      ack = {...result, id: c.id};
      atomic(file, ack);
    }
    save({...queue, acks: [...queue.acks, ack]});
  }
  let interval = POLL;
  function arm(ms: number) { timer = setTimeout(() => void sync(), ms); timer.unref(); }
  async function sync() {
    if (!current()) { close(); return; }
    if (unsafeTransport(cfg)) { close(); adapter.warn('Goal Guard Telegram: unsafe transport settings; client disabled.'); return; }
    const start = performance.now();
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), TIMEOUT);
    timeout.unref();
    try {
      const {status, active, revision} = adapter.snapshot();
      const events = queue.events.slice(0, BATCH), acks = queue.acks.slice(0, BATCH);
      const response = await fetch(cfg.url, {method: 'POST', redirect: 'error', signal: controller.signal,
        headers: {authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json'},
        body: JSON.stringify({device: cfg.device, sessionId: cfg.sessionId, status, active, events, acks})});
      const receivedAt = Date.now();
      if (!current() || controller.signal.aborted || response.status !== 200) throw invalid();
      if (events.length || acks.length) {
        try { save({events: queue.events.slice(events.length), acks: queue.acks.slice(acks.length)}); }
        catch { storageFault(); return; }
      }
      // A 200 confirms exactly the submitted batch, independently of command validity.
      const c = command(await body(response, controller.signal), cfg);
      if (!current() || controller.signal.aborted || performance.now() - start >= TIMEOUT) throw invalid();
      if (c) { try { apply(c, revision, receivedAt); } catch { storageFault(); return; } }
      interval = POLL;
    } catch { interval = Math.min(60_000, interval * 2); }
    finally {
      clearTimeout(timeout);
      controller.abort(); // cancel unread bodies, including non-200 responses
      request = undefined;
      if (current()) arm(Math.max(0, Math.ceil(interval - (performance.now() - start))));
    }
  }
  arm(POLL);
  return {close, enqueue};
}
