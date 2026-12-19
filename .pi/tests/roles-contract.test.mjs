import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// Exercise the release extension, not a real Pi runtime. Even an unexpected
// dispatch cannot start a child. No user profile or provider is consulted.
const entry = new URL('../extensions/roles.ts', import.meta.url).href;
const stubs = new Map([
  ['@earendil-works/pi-coding-agent', 'export const getAgentDir = () => process.env.ROLES_TEST_PROFILE;'],
  ['@earendil-works/pi-tui', 'export class TruncatedText {}; export const truncateToWidth = s => s, wrapTextWithAnsi = s => [s];'],
  ['@earendil-works/pi-ai', 'export const StringEnum = values => values;'],
  ['typebox', 'export const Type = new Proxy({}, { get: () => value => value });'],
  ['node:child_process', 'export const spawn = (...args) => globalThis.rolesFixtureSpawn(...args);'],
]);
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL === entry && stubs.has(specifier)) {
    return { url: `data:text/javascript,${encodeURIComponent(stubs.get(specifier))}`, shortCircuit: true };
  }
  return next(specifier, context);
} });
let roles;
try { ({ default: roles } = await import(entry)); } finally { hooks.deregister(); }

function harness(t, entries = []) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'roles-contract-')));
  const env = ['ROLES_TEST_PROFILE', 'GG_ROLES_MODEL'].map(k => [k, process.env[k]]);
  t.after(() => {
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  process.env.ROLES_TEST_PROFILE = path.join(tmp, 'profile');
  delete process.env.GG_ROLES_MODEL;
  const cwd = path.join(tmp, 'workspace');
  fs.mkdirSync(cwd);
  const dir = path.join(process.env.ROLES_TEST_PROFILE, 'goal-guard-roles', createHash('sha256')
    .update(process.platform === 'win32' ? cwd.toLowerCase() : cwd).digest('hex'));
  const parent = path.join(tmp, 'parent.jsonl'), id = randomUUID();
  fs.writeFileSync(parent, '');
  let trusted = true, idle = false, file = parent;
  const reports = [], widgets = [], events = new Map(), emitted = [], launches = [];
  globalThis.rolesFixtureSpawn = (...args) => {
    launches.push(args);
    const callbacks = new Map();
    const handle = { pid: null, once: (...row) => callbacks.set(...row), unref() {} };
    setImmediate(() => callbacks.get('exit')(0, null));
    return handle;
  };
  t.after(() => { delete globalThis.rolesFixtureSpawn; });
  const handlers = new Map(), tools = new Map(), commands = new Map();
  const ctx = { cwd, hasUI: true, mode: 'rpc', isProjectTrusted: () => trusted,
    sessionManager: { getSessionFile: () => file, getSessionId: () => id, getEntries: () => entries },
    modelRegistry: { getAvailable: () => [{ provider: 'fixture', id: 'local' }] },
    isIdle: () => idle, hasPendingMessages: () => false,
    ui: { setWidget: (_, lines) => widgets.push(lines), notify() {} } };
  const pi = { on: (...row) => handlers.set(...row), registerTool: tool => tools.set(tool.name, tool),
    registerCommand: (...row) => commands.set(...row),
    events: { on: (name, cb) => { events.set(name, cb); return () => events.delete(name); },
      emit: (name, data) => { emitted.push(name); events.get(name)?.(data); } },
    sendMessage: (msg, options) => reports.push({ msg, options }) };
  roles(pi);
  t.after(() => handlers.get('session_shutdown')());
  const record = (overrides = {}, rows = [], ended = false) => {
    const jobId = randomUUID(), folder = path.join(dir, jobId);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'job.json'), JSON.stringify({ id: jobId, parent, parentSessionId: id,
      created: Date.now(), pid: null, brief: 'Review sample output', ...overrides }));
    fs.writeFileSync(path.join(folder, 'events.jsonl'), rows.map(row => `${JSON.stringify(row)}\n`).join(''));
    if (ended) fs.writeFileSync(path.join(folder, 'exit.json'), '{"code":0}');
    return jobId;
  };
  const work = (sessionId = id) => {
    let data;
    events.get('goal-guard-roles.parent-work.v1')?.({ cwd, parent, sessionId, reply: value => { data = value; } });
    return data;
  };
  return { ctx, handlers, tools, commands, reports, widgets, record, work, dir, events, emitted, launches,
    setTrusted: value => { trusted = value; }, setIdle: value => { idle = value; }, setFile: value => { file = value; } };
}

async function until(predicate) {
  const expires = Date.now() + 5_000;
  while (!predicate() && Date.now() < expires) await delay(20);
  assert.ok(predicate(), 'fixture event not observed');
}

test('public roles answer only the bound parent; completion is delivered once and only when idle', async t => {
  const entries = [], h = harness(t, entries);
  assert.ok(h.commands.has('roles'));
  const active = h.record({ starting: true, shortTitle: path.join(h.ctx.cwd, 'fixture'), brief: 'Review sample output' });
  const ended = h.record({}, [
    { type: 'agent_start' },
    { type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Status: done\nFixture result' }] } },
    { type: 'agent_end', messages: ['unused bulk event'.repeat(10000)] },
  ], true);
  await h.handlers.get('session_start')({}, h.ctx);
  assert.deepEqual(h.work(), { live: [active], awaitingDelivery: [ended] });
  assert.equal(h.work(randomUUID()), undefined);
  await until(() => h.widgets.length > 0);
  assert.equal(h.reports.length, 0);
  assert.deepEqual(h.widgets.at(-1), ['Developer: 1 · Review sample output']);
  h.setIdle(true);
  await until(() => h.reports.length > 0);
  const { msg, options } = h.reports[0];
  assert.equal(msg.customType, 'goal-guard-roles.completion');
  assert.deepEqual(msg.details, { jobIds: [ended] });
  assert.match(msg.content, /Fixture result/);
  assert.doesNotMatch(msg.content, /unused bulk event/);
  assert.deepEqual(options, { triggerTurn: true, deliverAs: 'followUp' });
  entries.push({ type: 'custom_message', ...msg });
  h.handlers.get('session_shutdown')();
  assert.equal(h.work(), undefined);
  await h.handlers.get('session_start')({}, h.ctx);
  assert.deepEqual(h.work(), { live: [active], awaitingDelivery: [] });
  await delay(750);
  assert.equal(h.reports.length, 1);
});

test('dispatch refuses absent or fuzzy model, untrusted or managed parent, and occupied reservation', async t => {
  const h = harness(t);
  const exec = h.tools.get('roles_dispatch').execute;
  const assignment = { profile: 'project-author', topic: 'review-output', brief: 'Review sample output' };
  const call = signal => exec('fixture', assignment, signal, undefined, h.ctx);
  await assert.rejects(call(AbortSignal.abort()));
  await assert.rejects(call(), /GG_ROLES_MODEL/);
  process.env.GG_ROLES_MODEL = 'fixture/loc';
  await assert.rejects(call(), /GG_ROLES_MODEL/);
  assert.equal(fs.existsSync(h.dir), false);
  process.env.GG_ROLES_MODEL = 'fixture/local';
  h.setTrusted(false);
  await assert.rejects(call());
  assert.equal(fs.existsSync(h.dir), false);
  h.setTrusted(true);
  const job = h.record({ starting: true, topic: assignment.topic, profile: assignment.profile });
  const lease = path.join(h.dir, '.dispatch.lock');
  fs.mkdirSync(lease);
  await assert.rejects(call(), /\.dispatch\.lock/);
  assert.deepEqual(fs.readdirSync(h.dir).sort(), ['.dispatch.lock', job].sort());
  fs.rmdirSync(lease);
  await assert.rejects(call());
  assert.deepEqual(fs.readdirSync(h.dir), [job]);
  const journal = path.join(h.dir, job, 'session.jsonl');
  fs.writeFileSync(journal, '');
  assert.deepEqual(h.handlers.get('session_before_switch')({ targetSessionFile: journal }, h.ctx), { cancel: true });
  h.setFile(journal);
  await assert.rejects(call());
  assert.deepEqual(fs.readdirSync(h.dir), [job]);
  assert.deepEqual(h.launches, []);
});

test('mock dispatch preserves child restrictions and the Guard wait handshake', async t => {
  const h = harness(t);
  fs.mkdirSync(path.join(h.ctx.cwd, '.pi', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(h.ctx.cwd, '.pi', 'agents', 'developer.md'), 'Fixture role.');
  process.env.GG_ROLES_MODEL = 'fixture/local';
  const name = 'goal-guard.dispatch-wait.v1';
  h.events.set(name, request => { assert.equal(request.ctx, h.ctx); request.accept(); });
  const exec = h.tools.get('roles_dispatch').execute;
  const assignment = { profile: 'isolated', topic: 'review-output', brief: 'Review sample output' };
  for (const keepWorking of [false, true]) {
    const result = await exec('fixture', { ...assignment, keepWorking }, undefined, undefined, h.ctx);
    assert.equal(result.terminate, !keepWorking);
    assert.equal(result.details.reused, false);
    const [, args] = h.launches.at(-1);
    assert.equal(args[args.indexOf('--model') + 1], 'fixture/local');
    assert.equal(args[args.indexOf('--tools') + 1], 'read,bash,edit,write');
    for (const flag of ['--no-approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates']) {
      assert.ok(args.includes(flag), flag);
    }
    const folder = path.join(h.dir, result.details.jobId);
    await until(() => fs.existsSync(path.join(folder, 'exit.json')));
  }
  assert.deepEqual(h.emitted, [name]);
});
