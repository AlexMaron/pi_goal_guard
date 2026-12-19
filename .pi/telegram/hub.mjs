import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ALIAS, isObject, lockDatabase, openStore, validSync } from './store.mjs';

const BEARER = /^[A-Za-z0-9._~+/-]+=*$/;
const BODY_LIMIT = 256 * 1024;
const digest = (s) => createHash('sha256').update(s).digest();
const configError = (name) => new Error(`invalid configuration: ${name}`);

function config(env) {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw configError('NODE_TLS_REJECT_UNAUTHORIZED');
  const rawId = env.GG_TELEGRAM_OWNER_ID ?? '';
  const ownerId = Number(rawId);
  if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(ownerId)) throw configError('GG_TELEGRAM_OWNER_ID');
  const token = env.GG_TELEGRAM_BOT_TOKEN ?? '';
  const botId = /^([1-9]\d*):[A-Za-z0-9_-]+$/.exec(token)?.[1];
  if (!botId) throw configError('GG_TELEGRAM_BOT_TOKEN');
  const invalidKeys = () => configError('GG_DEVICE_KEYS_JSON');
  let keys;
  try { keys = JSON.parse(env.GG_DEVICE_KEYS_JSON ?? ''); } catch { throw invalidKeys(); }
  if (!isObject(keys) || Object.keys(keys).length === 0) throw invalidKeys();
  const hashes = new Map();
  const unique = new Set();
  for (const [alias, key] of Object.entries(keys)) {
    // RFC 6750 bearer syntax, no non-ASCII or whitespace that HTTP intermediaries could reinterpret.
    if (!ALIAS.test(alias) || typeof key !== 'string' || key.length < 32 || key.length > 4096 || !BEARER.test(key)) {
      throw invalidKeys();
    }
    const hash = digest(key);
    const fingerprint = hash.toString('hex');
    if (unique.has(fingerprint)) throw invalidKeys();
    unique.add(fingerprint);
    hashes.set(alias, hash);
  }
  const rawPort = env.GG_HUB_PORT ?? '8787';
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535) throw configError('GG_HUB_PORT');
  const host = env.GG_HUB_HOST ?? '127.0.0.1';
  if (!host || /\s/.test(host)) throw configError('GG_HUB_HOST');
  const path = resolve(env.GG_HUB_DB ?? resolve(homedir(), '.gg-telegram-hub', 'hub.sqlite'));
  return { ownerId, token, botId, hashes, host, port, path };
}

function respond(res, status, data) {
  if (res.destroyed || res.writableEnded) return;
  if (status >= 400) res.setHeader('Connection', 'close');
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const decoder = new TextDecoder('utf-8', { fatal: true });
function httpApi(store, hashes, clock, log) {
  return async (req, res) => {
    const error = (status, reason) => respond(res, status, { error: reason });
    if (req.url !== '/v1/sync') return error(404, 'not_found');
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return error(405, 'method_not_allowed');
    }
    if (req.headersDistinct.authorization?.length !== 1) return error(401, 'unauthorized');
    const secret = /^Bearer ([^ ]{32,4096})$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!secret || !BEARER.test(secret)) return error(401, 'unauthorized');
    const hash = digest(secret);
    let alias;
    for (const [name, expected] of hashes) if (timingSafeEqual(hash, expected)) alias = name;
    if (!alias) return error(401, 'unauthorized');
    if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(req.headers['content-type'] ?? '')
      || (req.headers['content-encoding'] && req.headers['content-encoding'].toLowerCase() !== 'identity')) {
      return error(415, 'unsupported_media_type');
    }
    if (Number(req.headers['content-length']) > BODY_LIMIT) return error(413, 'payload_too_large');
    let payload;
    try {
      const chunks = [];
      let bytes = 0;
      for await (const part of req.iterator({ destroyOnReturn: false })) {
        bytes += part.length;
        if (bytes > BODY_LIMIT) return error(413, 'payload_too_large');
        chunks.push(part);
      }
      payload = JSON.parse(decoder.decode(Buffer.concat(chunks, bytes)));
    } catch {
      return error(400, 'invalid_json');
    }
    if (!validSync(payload)) return error(400, 'invalid_payload');
    if (payload.device !== alias) return error(401, 'unauthorized');
    try {
      const commands = store.sync(payload, clock());
      return commands === null ? error(409, 'session_conflict') : respond(res, 200, { commands });
    } catch {
      log('sync storage failure');
      return error(503, 'unavailable');
    }
  };
}

async function readTelegram(response) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  try {
    const chunks = [];
    let bytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 4 * 1024 * 1024) return null;
      chunks.push(value);
    }
    return JSON.parse(decoder.decode(Buffer.concat(chunks, bytes)));
  } catch {
    return null;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function telegram(fetchImpl, token, closing, requestTimeouts) {
  return async (method, body) => {
    try {
      const response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.any([closing, AbortSignal.timeout(requestTimeouts[method])]),
      });
      const result = await readTelegram(response);
      if (response.ok && result?.ok === true) return { ok: true, result: result.result };
      const code = response.ok ? result?.error_code : response.status;
      const after = result?.parameters?.retry_after ?? Number(response.headers.get('retry-after'));
      return { ok: false, code, after: Number.isSafeInteger(after) && after > 0 ? Math.min(after, 86_400) * 1000 : 0 };
    } catch {
      // Fetch exceptions and causes can include URL, token, headers or body.
      return { ok: false };
    }
  };
}

const backoff = (n) => Math.min(60_000, 1000 * 2 ** Math.min(n, 6));
const validUpdate = (u) => isObject(u) && Number.isSafeInteger(u.update_id) && u.update_id >= 0 && u.update_id < Number.MAX_SAFE_INTEGER;

export async function startHub({ env = process.env, fetchImpl = fetch, clock = Date.now,
  port: testPort, sweepMs = 1000, requestTimeouts = { getUpdates: 35_000, sendMessage: 10_000 },
  log = (message) => console.error(`[telegram-hub] ${message}`) } = {}) {
  const { ownerId, token, botId, hashes, host, port, path } = config(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const unlock = lockDatabase(path);
  let store;
  let server;
  try {
    store = openStore(path, ownerId, botId, new Set(hashes.keys()), clock);
    const api = httpApi(store, hashes, clock, log);
    server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000, connectionsCheckingInterval: 1000 },
      (req, res) => void api(req, res).catch(() => {
        log('HTTP handler failure');
        if (!res.headersSent) respond(res, 500, { error: 'internal_error' });
        else res.destroy();
      }));
    server.setTimeout(10_000, (socket) => socket.destroy());
    // Reject Expect requests rather than promising to read an unauthenticated upload.
    server.on('checkContinue', (_req, res) => respond(res, 417, { error: 'expectation_failed' }));
    await new Promise((ready, fail) => {
      server.once('error', fail);
      server.listen(testPort ?? port, host, () => {
        server.off('error', fail);
        ready();
      });
    });
  } catch (error) {
    try { store?.close(); } finally { unlock(); }
    throw error;
  }

  const closing = new AbortController();
  const { signal } = closing;
  const pause = (ms) => delay(ms, undefined, { signal }).catch(() => {});
  const call = telegram(fetchImpl, token, signal, requestTimeouts);
  async function poll() {
    let failures = 0;
    while (!signal.aborted) {
      let retryAfter = 0;
      try {
        const before = clock();
        const offset = store.offset(before);
        const res = await call('getUpdates', { offset, timeout: 25, limit: 25, allowed_updates: ['message'] });
        if (signal.aborted) return 0;
        if (res.code === 409 || res.code === 401 || res.code === 404) {
          log(res.code === 409 ? 'Telegram polling conflict; stop other pollers or remove the webhook' : 'Telegram rejected bot credentials');
          return 2;
        }
        if (res.ok && Array.isArray(res.result) && res.result.every(validUpdate)) {
          store.updates(res.result.sort((a, b) => a.update_id - b.update_id), offset, clock());
          failures = 0;
          // Prevent spinning if an intermediary does not actually long poll.
          if (!res.result.length) await pause(100);
          continue;
        }
        retryAfter = res.after ?? 0;
      } catch {
        // A SQLite failure leaves the offset unchanged; the batch will be replayed.
      }
      log('Telegram polling failed; will retry');
      await pause(Math.max(retryAfter, backoff(failures++)));
    }
    return 0;
  }
  async function outbox() {
    while (!signal.aborted) {
      try {
        const row = store.outboxHead();
        if (!row || row.due_at > clock()) {
          await pause(150);
          continue;
        }
        const res = await call('sendMessage', { chat_id: ownerId, text: row.text, link_preview_options: { is_disabled: true } });
        if (res.ok) store.sent(row.seq, clock());
        else if (!signal.aborted) {
          store.retry(row.seq, clock() + Math.max(res.after ?? 0, backoff(row.attempts)));
          log('Telegram notification failed; will retry');
        }
      } catch {
        log('outbox storage failure; will retry');
        await pause(1000);
      }
    }
  }
  const sweep = setInterval(() => {
    try { store.sweep(clock()); } catch { log('heartbeat sweep storage failure'); }
  }, sweepMs);
  const outgoing = outbox();
  const polling = poll();
  let shutdown;
  const stop = () => shutdown ??= (async () => {
    closing.abort();
    clearInterval(sweep);
    const stopped = new Promise((ready) => server.close(ready));
    server.closeAllConnections();
    await Promise.all([stopped, outgoing, polling]);
    try { store.close(); } finally { unlock(); }
  })();
  // Closing is serialized with in-flight writes. The poll checks the signal
  // before writing; no second getUpdates is issued until its predecessor ends.
  const done = polling.then(async (code) => { await stop(); return code; });
  return { address: server.address(), done, close: async () => { await stop(); await done; } };
}

async function main() {
  process.umask(0o077);
  let hub;
  try {
    hub = await startHub();
  } catch {
    // Neither exception messages nor stacks are safe to print here.
    console.error('[telegram-hub] startup failed; check environment, bind address, database ownership and singleton');
    return 1;
  }
  console.error('[telegram-hub] listening');
  const shutdown = () => { void hub.close().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try { return await hub.done; }
  finally {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  }
}

function isEntryPoint() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
if (isEntryPoint()) {
  try { process.exitCode = await main(); }
  catch {
    console.error('[telegram-hub] shutdown failed');
    process.exitCode = 1;
  }
}
