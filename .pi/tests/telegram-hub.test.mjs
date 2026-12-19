import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { startHub } from '../telegram/hub.mjs';

// Throwaway values generated in-process. Never read environment credentials.
// Every test transport is restricted to a local mock.
const ephemeral = () => randomBytes(24).toString('hex');
const TOKEN = [12345, ephemeral()].join(':');
const OWNER = 811;
const KEYS = { alpha: ephemeral(), beta: ephemeral() };
const SEED_TIME = 1_900_000_000_000;

async function until(fn, note) {
  const end = Date.now() + 4500;
  while (Date.now() < end) {
    const result = fn();
    if (result) return result;
    await sleep(15);
  }
  assert.fail(note ?? 'condition not reached');
}

async function fixture(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'gg-hub-test-'));
  const env = { GG_TELEGRAM_OWNER_ID: String(OWNER), GG_TELEGRAM_BOT_TOKEN: TOKEN,
    GG_DEVICE_KEYS_JSON: JSON.stringify(KEYS), GG_HUB_DB: join(dir, 'hub.sqlite') };
  const batches = [];
  const polls = [];
  const sends = [];
  const received = [];
  const logs = [];
  const pollReplies = [];
  const sendReplies = [];
  let activePolls = 0;
  let maxPolls = 0;
  let now = SEED_TIME;
  let hub;
  const mock = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const send = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.url === '/getUpdates') {
      polls.push(body);
      maxPolls = Math.max(maxPolls, ++activePolls);
      res.once('close', () => activePolls--);
      const reply = pollReplies.shift();
      if (reply === 'hang') return;
      if (reply) return send(reply.status, reply.body);
      await sleep(20);
      if (!res.destroyed) send(200, { ok: true, result: batches.shift() ?? [] });
    } else if (req.url === '/sendMessage') {
      sends.push(body);
      const reply = sendReplies.shift();
      if (reply === 'hang') return;
      if (reply) return send(reply.status, reply.body);
      received.push(body);
      send(200, { ok: true, result: { message_id: received.length } });
    } else send(404, { ok: false });
  });
  await new Promise((ready) => mock.listen(0, '127.0.0.1', ready));
  t.after(async () => {
    await hub?.close();
    await new Promise((ready) => { mock.close(ready); mock.closeAllConnections(); });
    await rm(dir, { recursive: true, force: true });
  });
  const opts = {
    env, port: 0, sweepMs: 20, clock: () => now, log: (m) => logs.push(m),
    fetchImpl: (url, init) => {
      assert.equal(url.split('/').slice(0, -1).join('/'), `https://api.telegram.org/bot${TOKEN}`);
      assert.equal(init.redirect, 'error');
      return fetch(`http://127.0.0.1:${mock.address().port}/${url.split('/').at(-1)}`, init);
    }, ...overrides,
  };
  const start = async () => (hub = await startHub(opts));
  await start();
  assert.equal(hub.address.address, '127.0.0.1');
  function push(...batch) { batches.push(batch); }
  function message(update_id, text, fields = {}) {
    return { update_id, message: { text, date: Math.floor(now / 1000),
      from: { id: OWNER, is_bot: false }, chat: { id: OWNER, type: 'private' }, ...fields } };
  }
  async function consumed(id) {
    await until(() => polls.some((p) => p.offset === id + 1), `offset did not advance after ${id}`);
  }
  const payload = (alias, data) => ({ device: alias, sessionId: `${alias}-s1`, status: 'ready', active: false,
    events: [], acks: [], ...data });
  function sync(alias, data = {}, options = {}) {
    const body = options.body ?? JSON.stringify(payload(alias, data));
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${KEYS[alias]}`, ...options.headers };
    return fetch(`http://127.0.0.1:${hub.address.port}${options.path ?? '/v1/sync'}`,
      { method: options.method ?? 'POST', headers, body: options.method === 'GET' ? undefined : body });
  }
  async function commands(alias, data = {}) {
    const r = await sync(alias, data);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(Object.keys(body), ['commands']);
    assert.ok(body.commands.length <= 1);
    return body.commands;
  }
  return { start, shutdown: () => hub.close(), done: () => hub.done, opts, env, polls, sends, received, logs,
    pollReplies, sendReplies, push, message, consumed, sync, commands, maxPolls: () => maxPolls,
    clock: () => now, advance(ms) { now += ms; }, count: (s) => received.filter((m) => m.text.includes(s)).length };
}

function inspect(f, sql) {
  const db = new DatabaseSync(f.env.GG_HUB_DB, { readOnly: true });
  try { return db.prepare(sql).all().map((x) => ({ ...x })); } finally { db.close(); }
}

function mutate(f, sql) {
  const db = new DatabaseSync(f.env.GG_HUB_DB);
  try { db.exec(sql); } finally { db.close(); }
}

test('strict environment validation and no credentials in startup diagnostics', async () => {
  const env = { GG_TELEGRAM_OWNER_ID: String(OWNER), GG_TELEGRAM_BOT_TOKEN: TOKEN, GG_DEVICE_KEYS_JSON: JSON.stringify(KEYS) };
  const cases = [
    ['GG_TELEGRAM_OWNER_ID', '-7'], ['GG_TELEGRAM_OWNER_ID', '123e2'], ['GG_TELEGRAM_OWNER_ID', '9007199254740992'],
    ['GG_TELEGRAM_OWNER_ID', '0'], ['GG_TELEGRAM_OWNER_ID', '1.0'], ['GG_TELEGRAM_BOT_TOKEN', ''],
    ['GG_TELEGRAM_BOT_TOKEN', `${TOKEN}/getUpdates`], ['GG_DEVICE_KEYS_JSON', '{"secret":"short"'],
    ['GG_DEVICE_KEYS_JSON', JSON.stringify({ ' bad': KEYS.alpha })], ['GG_DEVICE_KEYS_JSON', 'null'],
    ['GG_DEVICE_KEYS_JSON', '[]'], ['GG_DEVICE_KEYS_JSON', '{}'], ['GG_DEVICE_KEYS_JSON', '{"alpha":"short"}'],
    ['GG_DEVICE_KEYS_JSON', JSON.stringify({ alpha: KEYS.alpha, beta: KEYS.alpha })],
    ['GG_DEVICE_KEYS_JSON', JSON.stringify({ alpha: `${KEYS.alpha} and space` })], ['GG_HUB_PORT', '65536'],
    ['NODE_TLS_REJECT_UNAUTHORIZED', '0'],
  ];
  for (const [name, value] of cases) {
    await assert.rejects(startHub({ env: { ...env, [name]: value }, fetchImpl: assert.fail }),
      { message: `invalid configuration: ${name}` });
  }
});

test('HTTP authentication, contract validation and session conflict do not mutate other devices', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.sync('alpha', {}, { headers: { authorization: '' } })).status, 401);
  assert.equal((await f.sync('alpha', {}, { headers: { authorization: `Bearer ${'S'.repeat(32)}` } })).status, 401);
  assert.equal((await f.sync('alpha', { device: 'beta' })).status, 401);
  assert.equal((await f.sync('beta', { device: 'alpha' })).status, 401);
  assert.equal((await f.sync('alpha', {}, { path: '/else' })).status, 404);
  assert.equal((await f.sync('alpha', {}, { method: 'GET' })).status, 405);
  assert.equal((await f.sync('alpha', {}, { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await f.sync('alpha', {}, { body: '{ secret data' })).status, 400);
  assert.equal((await f.sync('alpha', {}, { body: Buffer.from([0xff]) })).status, 400);
  assert.equal((await f.sync('alpha', {}, { body: 'x'.repeat(256 * 1024 + 1) })).status, 413);
  const event = { id: 'event', type: 'done', text: '' };
  const invalid = [{ sessionId: '' }, { sessionId: 'x'.repeat(129) }, { status: 'x'.repeat(501) },
    { status: '\ud800' }, { active: 'true' }, { events: [null] }, { events: Array(9).fill(event) },
    { events: [{ ...event, id: '' }] }, { events: [{ ...event, id: 'x'.repeat(129) }] },
    { events: [{ ...event, type: 'shell' }] }, { events: [{ ...event, text: 'x'.repeat(1001) }] },
    { acks: [{ id: 'a', ok: 1, text: '' }] }, { acks: [{ id: 'a', ok: true, text: 'x'.repeat(1001) }] }];
  for (const data of invalid) assert.equal((await f.sync('alpha', data)).status, 400, JSON.stringify(data));
  assert.deepEqual(inspect(f, 'SELECT * FROM devices'), []);
  assert.deepEqual(await f.commands('alpha', { status: '🚦'.repeat(500) }), []);
  assert.equal((await f.sync('alpha', { sessionId: 'other', events: [event] })).status, 409);
  assert.deepEqual(inspect(f, 'SELECT * FROM events'), []);
  assert.deepEqual(inspect(f, 'SELECT alias, session_id FROM devices'), [{ alias: 'alpha', session_id: 'alpha-s1' }]);
  assert.deepEqual(await f.commands('beta'), []);
  assert.deepEqual(f.logs, []);
});

test('Telegram private owner ACL, no forwards/edits, help/devices, stale and malformed commands', async (t) => {
  const f = await fixture(t);
  await f.commands('alpha', { status: 'ready for testing' });
  const stop = '/stop alpha';
  const original = f.message(7, stop);
  f.push(f.message(1, stop, { from: { id: OWNER + 1 } }), f.message(2, stop, { chat: { id: OWNER + 1, type: 'private' } }),
    f.message(3, stop, { chat: { id: OWNER, type: 'supergroup' } }), f.message(4, stop, { forward_origin: {} }),
    f.message(5, stop, { forward_date: 1 }), f.message(6, stop, { is_automatic_forward: true }),
    { update_id: 7, edited_message: original.message }, { ...f.message(8, stop), callback_query: {} },
    f.message(9, stop, { sender_chat: {} }), f.message(10, stop, { from: { id: String(OWNER) } }),
    f.message(11, stop, { from: { id: OWNER, is_bot: true } }), { update_id: 12, channel_post: original.message },
    f.message(13, stop, { via_bot: { id: 314 } }), f.message(14, stop, { is_from_offline: true }),
    f.message(15, 'ordinary chat text'));
  await f.consumed(15);
  assert.equal(f.sends.length, 0);
  assert.deepEqual(await f.commands('alpha', { status: 'ready for testing' }), []);
  f.push(f.message(21, '/devices'), f.message(20, '/start'), f.message(22, '/help'), f.message(23, '/stop beta'),
    f.message(24, '/plan alpha ../../unknown'), f.message(25, `/start alpha ${'g'.repeat(3001)}`),
    f.message(26, '/status unknown'), f.message(27, '/exec alpha foo'), f.message(28, '/stop alpha extra'),
    f.message(29, stop, { date: f.clock() / 1000 - 120 }));
  await f.consumed(29);
  await until(() => f.received.length >= 10);
  assert.equal(f.count('эта справка'), 2);
  assert.equal(f.count('alpha: online — ready for testing'), 1);
  assert.equal(f.count('beta: offline, команда не принята'), 1);
  assert.equal(f.count('Некорректные аргументы'), 3);
  assert.equal(f.count('Неизвестное устройство'), 1);
  assert.equal(f.count('Команда не распознана'), 1);
  assert.equal(f.count('устарела и не принята'), 1);
  assert.deepEqual(await f.commands('alpha'), []);
  assert.ok(f.received.every((m) => m.chat_id === OWNER && !m.parse_mode && m.link_preview_options.is_disabled));
  assert.ok(f.polls.every((p) => p.timeout === 25 && p.allowed_updates.join() === 'message'));
});

test('two devices: update/ACK/event dedup, first unacked command only, refusal, exact wire shape, singleton', async (t) => {
  const f = await fixture(t);
  await assert.rejects(startHub(f.opts), /database lock/);
  await f.commands('alpha');
  await f.commands('beta');
  const m = f.message(31, '/status alpha');
  f.push(f.message(34, '/plan beta safe-plan'), f.message(35, '/start beta цель\nследующая строка'),
    f.message(33, '/resume alpha'), m, f.message(32, '/stop alpha'), m);
  await f.consumed(35);
  const [a1] = await f.commands('alpha');
  const [b1] = await f.commands('beta');
  assert.deepEqual(a1, { id: a1.id, sessionId: 'alpha-s1', action: 'status', arg: '', expiresAt: f.clock() + 120000 });
  assert.deepEqual(b1, { id: b1.id, sessionId: 'beta-s1', action: 'plan', arg: 'safe-plan', expiresAt: f.clock() + 120000 });
  assert.match(a1.id, /^[\da-f-]{36}$/);
  assert.notEqual(a1.id, b1.id);
  assert.deepEqual(await f.commands('alpha'), [a1]);
  const ack = { id: a1.id, ok: false, text: 'локальный отказ' };
  const event1 = { id: 'shared-id', type: 'stage_done', text: 'alpha stage' };
  const event2 = { id: 'shared-id', type: 'done', text: 'beta done' };
  assert.deepEqual(await f.commands('beta', { acks: [ack], events: [event2] }), [b1]);
  const queued = inspect(f, "SELECT id FROM commands WHERE action='stop'")[0];
  assert.deepEqual(await f.commands('alpha', { acks: [{ ...ack, id: queued.id }] }), [a1]);
  const [a2] = await f.commands('alpha', { acks: [ack, ack], events: [event1, event1] });
  assert.equal(a2.action, 'stop');
  assert.equal(a2.arg, '');
  assert.deepEqual(await f.commands('alpha', { acks: [{ ...ack, ok: true }], events: [{ ...event1, type: 'error' }] }), [a2]);
  const [a3] = await f.commands('alpha', { acks: [{ id: a2.id, ok: true, text: 'stopped' }] });
  assert.equal(a3.action, 'resume');
  assert.deepEqual(await f.commands('alpha', { acks: [{ id: a3.id, ok: true, text: '' }] }), []);
  const [b2] = await f.commands('beta', { acks: [{ id: b1.id, ok: false, text: 'план не разрешён' }] });
  assert.equal(b2.action, 'start');
  assert.equal(b2.arg, 'цель\nследующая строка');
  assert.deepEqual(await f.commands('beta', { events: ['blocked', 'surrendered', 'error'].map((type) => ({ id: type, type, text: type })) }), [b2]);
  f.push(m, f.message(35, '/stop beta'));
  await until(() => f.count('beta: error') === 1);
  assert.equal(f.count('принято в очередь'), 5);
  assert.equal(f.count('ACK — отказ: локальный отказ'), 1);
  assert.equal(f.count('ACK — отказ: план не разрешён'), 1);
  assert.equal(f.count('ACK — успех'), 2);
  for (const notification of ['alpha: stage_done', 'beta: done', 'beta: blocked', 'beta: surrendered']) assert.equal(f.count(notification), 1);
  assert.equal(inspect(f, 'SELECT command_id FROM acks').length, 4);
  assert.equal(f.maxPolls(), 1);
});

test('heartbeat lost once during work, stale queue not delivered, recovery/session replacement and TTL', async (t) => {
  const f = await fixture(t);
  await f.commands('alpha', { active: true });
  await f.commands('beta');
  f.push(f.message(40, '/start alpha first'), f.message(41, '/stop alpha'), f.message(42, '/status beta'));
  await f.consumed(42);
  const [first] = await f.commands('alpha', { active: true });
  assert.equal((await f.sync('alpha', { sessionId: 'alpha-s2' })).status, 409);
  f.advance(15_000);
  await until(() => f.count('alpha: offline —') === 1);
  assert.equal(f.count('beta: offline —'), 0);
  f.push(f.message(43, '/resume alpha'));
  await f.consumed(43);
  await until(() => f.count('alpha: offline, команда не принята') === 1);
  assert.deepEqual(await f.commands('alpha', { acks: [{ id: first.id, ok: true, text: 'late but completed' }] }), []);
  assert.deepEqual(await f.commands('alpha'), []);
  await until(() => f.count('поздний ACK') === 1);
  assert.equal(f.count('связь восстановлена'), 1);
  assert.equal(f.count('alpha: offline —'), 1);
  f.push(f.message(44, '/stop alpha'));
  await f.consumed(44);
  f.advance(15_000);
  assert.deepEqual(await f.commands('alpha', { sessionId: 'alpha-s2' }), []);
  assert.equal((await f.sync('alpha')).status, 409);
  const old = f.message(45, '/resume alpha', { date: Math.floor((f.clock() - 119_000) / 1000) });
  f.push(old);
  await f.consumed(45);
  f.advance(1000);
  assert.deepEqual(await f.commands('alpha', { sessionId: 'alpha-s2' }), []);
  await until(() => f.count('истёк срок команды') === 1);
  assert.equal(f.count('связь восстановлена'), 1); // second outage followed idle heartbeat
  f.advance(15_000);
  assert.equal((await f.sync('alpha')).status, 409); // a retired session cannot reclaim even a stale alias
  assert.deepEqual(await f.commands('alpha', { sessionId: 'alpha-s3' }), []);
});

test('TTL expires after 120 seconds even with uninterrupted heartbeats', async (t) => {
  const f = await fixture(t);
  await f.commands('alpha');
  f.push(f.message(46, '/start alpha long enough'));
  await f.consumed(46);
  const [c] = await f.commands('alpha', { active: true });
  for (let i = 0; i < 11; i++) {
    f.advance(10_000);
    assert.deepEqual(await f.commands('alpha', { active: true }), [c]);
  }
  f.advance(9999);
  assert.deepEqual(await f.commands('alpha', { active: true }), [c]);
  f.advance(1);
  assert.deepEqual(await f.commands('alpha', { active: true }), []);
  await until(() => f.count('истёк срок команды') === 1);
  assert.equal(f.count('offline'), 0);
});

test('SQLite rollback and restart preserve offset, queue, ACKs, events and retry outbox', async (t) => {
  const f = await fixture(t);
  const e = { id: 'persistent-event', type: 'done', text: 'persistent completion' };
  const m = f.message(50, '/status alpha');
  f.sendReplies.push({ status: 429, body: { ok: false, parameters: { retry_after: 7 }, description: TOKEN } });
  await f.commands('alpha');
  mutate(f, `CREATE TRIGGER abort_offset BEFORE UPDATE ON telegram_state BEGIN SELECT raise(ABORT, 'secret details'); END;`);
  f.push(m);
  await until(() => f.logs.includes('Telegram polling failed; will retry'));
  assert.equal(inspect(f, 'SELECT next_offset FROM telegram_state')[0].next_offset, 0);
  assert.equal(inspect(f, 'SELECT * FROM commands').length, 0);
  assert.equal(inspect(f, 'SELECT * FROM outbox').length, 0);
  mutate(f, 'DROP TRIGGER abort_offset');
  f.push(m, f.message(51, '/stop alpha'), f.message(52, '/resume beta'));
  await f.consumed(52);
  const [first] = await f.commands('alpha', { events: [e] });
  const ack = { id: first.id, ok: true, text: 'persistent ack' };
  const [second] = await f.commands('alpha', { acks: [ack] });
  assert.equal(second.action, 'stop');
  await until(() => f.logs.includes('Telegram notification failed; will retry'));
  assert.deepEqual(inspect(f, 'SELECT attempts, due_at FROM outbox ORDER BY seq LIMIT 1'), [{ attempts: 1, due_at: f.clock() + 7000 }]);
  await f.shutdown();
  await assert.rejects(startHub({ ...f.opts, env: { ...f.env, GG_TELEGRAM_OWNER_ID: '812' } }), /another owner/);
  const n = f.polls.length;
  f.push(m, f.message(51, '/start alpha replay'));
  await f.start();
  await until(() => f.polls[n]);
  assert.equal(f.polls[n].offset, 53);
  assert.deepEqual(await f.commands('alpha', { events: [e], acks: [ack] }), [second]);
  assert.equal(f.received.length, 0);
  f.advance(6999);
  await sleep(200);
  assert.equal(f.sends.length, 1);
  f.advance(1);
  await until(() => f.count('persistent ack') === 1);
  assert.equal(f.count('persistent completion'), 1);
  assert.equal(f.count('принято в очередь'), 2);
  assert.equal(f.count('beta: offline, команда не принята'), 1);
  assert.equal(inspect(f, 'SELECT * FROM commands').length, 2);
  assert.equal(inspect(f, 'SELECT * FROM outbox WHERE sent_at IS NULL').length, 0);
  assert.ok(!f.logs.some((l) => [TOKEN, KEYS.alpha, KEYS.beta, 'secret details', 'api.telegram.org', 'persistent ack'].some((v) => l.includes(v))));
});

test('abort hung Telegram poll and send, retry, fail closed on polling conflict', async (t) => {
  const f = await fixture(t, { requestTimeouts: { getUpdates: 250, sendMessage: 250 } });
  f.pollReplies.push('hang');
  f.sendReplies.push('hang');
  f.push(f.message(60, '/help'));
  await until(() => f.logs.includes('Telegram polling failed; will retry'));
  await f.consumed(60);
  await until(() => f.logs.includes('Telegram notification failed; will retry'));
  f.advance(1000);
  await until(() => f.received.length === 1);
  assert.equal(f.sends.length, 2);
  assert.equal(f.maxPolls(), 1);
  f.pollReplies.push({ status: 409, body: { ok: false, description: 'private diagnostic' } });
  assert.equal(await f.done(), 2);
  assert.ok(f.logs.some((m) => m.includes('polling conflict')));
  assert.ok(!f.logs.some((m) => m.includes('private diagnostic')));
});
