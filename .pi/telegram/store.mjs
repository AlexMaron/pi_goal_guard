import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const ALIAS = /^[a-z][a-z0-9_-]{0,31}$/;
export const TTL_MS = 120_000;
export const OFFLINE_MS = 15_000;
const UPDATE_RETENTION_MS = 24 * 60 * 60 * 1000; // Telegram keeps updates for no longer than this.
const HELP = [
  '/devices — устройства и последний статус',
  '/status <alias> — запросить статус',
  '/stop <alias> — остановить',
  '/resume <alias> — продолжить',
  '/start <alias> <цель> — передать цель',
  '/plan <alias> <name> — запросить разрешённый на устройстве план',
  '/help — эта справка',
].join('\n');
const ACTIONS = new Set(['status', 'stop', 'resume', 'start', 'plan']);
const EVENT_TYPES = new Set(['stage_done', 'done', 'blocked', 'surrendered', 'error']);
const FORWARD_FIELDS = ['forward_origin', 'forward_from', 'forward_from_chat', 'forward_from_message_id',
  'forward_signature', 'forward_sender_name', 'forward_date', 'is_automatic_forward'];

export const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = (s, max) => typeof s === 'string' && s.length <= 2 * max && s.isWellFormed() && [...s].length <= max;
const id = (s) => text(s, 128) && s.trim().length > 0 && !s.includes('\0');
const array = (x, valid) => Array.isArray(x) && x.length <= 8 && x.every(valid);
export function validSync(x) {
  return isObject(x) && typeof x.device === 'string' && ALIAS.test(x.device) && id(x.sessionId)
    && text(x.status, 500) && typeof x.active === 'boolean'
    && array(x.events, (e) => isObject(e) && id(e.id) && EVENT_TYPES.has(e.type) && text(e.text, 1000))
    && array(x.acks, (a) => isObject(a) && id(a.id) && typeof a.ok === 'boolean' && text(a.text, 1000));
}

const display = (s) => s.replace(/[\x00-\x1F\x7F-\x9F\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]+/gu, ' ').trim();
function ownerMessage(update, ownerId) {
  if (!isObject(update) || Object.keys(update).some((k) => k !== 'update_id' && k !== 'message')) return null;
  const m = update.message;
  if (!isObject(m) || m.from?.id !== ownerId || m.from.is_bot === true || m.chat?.id !== ownerId
      || m.chat.type !== 'private' || Object.hasOwn(m, 'sender_chat') || Object.hasOwn(m, 'via_bot')
      || Object.hasOwn(m, 'sender_business_bot') || m.is_from_offline === true
      || FORWARD_FIELDS.some((field) => Object.hasOwn(m, field)) || typeof m.text !== 'string') return null;
  return m;
}

// SQLite's OS-backed lock is released on process death. Use a sidecar so the
// singleton can hold the lock throughout async polling without blocking writes.
export function lockDatabase(path) {
  const lock = new DatabaseSync(`${path}.poller`);
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
    return () => lock.close();
  } catch {
    lock.close();
    throw new Error('could not acquire the hub database lock');
  }
}

export function openStore(path, ownerId, botId, aliases, clock) {
  const db = new DatabaseSync(path);
  const statements = new Map();
  function stmt(sql) {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql);
  }
  const get = (sql, ...args) => stmt(sql).get(...args);
  const all = (sql, ...args) => stmt(sql).all(...args);
  const run = (sql, ...args) => stmt(sql).run(...args);
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    const version = get('PRAGMA user_version').user_version;
    if (version === 0) transaction(() => {
      db.exec(`
        CREATE TABLE telegram_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), owner_id INTEGER NOT NULL,
          bot_id TEXT NOT NULL, next_offset INTEGER NOT NULL, updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE telegram_updates (update_id INTEGER PRIMARY KEY, received_at INTEGER NOT NULL) STRICT;
        CREATE TABLE devices (
          alias TEXT PRIMARY KEY, session_id TEXT NOT NULL, seen_at INTEGER NOT NULL,
          status TEXT NOT NULL, active INTEGER NOT NULL, offline_notified INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE sessions (
          alias TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY (alias, session_id)
        ) STRICT;
        CREATE TABLE commands (
          seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, alias TEXT NOT NULL, session_id TEXT NOT NULL,
          action TEXT NOT NULL, arg TEXT NOT NULL, expires_at INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending', delivered_at INTEGER
        ) STRICT;
        CREATE INDEX pending_commands ON commands(alias, session_id, seq) WHERE state='pending';
        CREATE INDEX expiring_commands ON commands(expires_at) WHERE state='pending';
        CREATE TABLE acks (
          command_id TEXT PRIMARY KEY, received_at INTEGER NOT NULL, ok INTEGER NOT NULL, text TEXT NOT NULL
        ) STRICT;
        CREATE TABLE events (
          alias TEXT NOT NULL, session_id TEXT NOT NULL, event_id TEXT NOT NULL, received_at INTEGER NOT NULL,
          type TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (alias, session_id, event_id)
        ) STRICT;
        CREATE TABLE outbox (
          seq INTEGER PRIMARY KEY, text TEXT NOT NULL, due_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER
        ) STRICT;
        CREATE INDEX unsent_notifications ON outbox(seq) WHERE sent_at IS NULL;
        PRAGMA user_version=1;
      `);
      run('INSERT INTO telegram_state VALUES (1, ?, ?, 0, 0)', ownerId, botId);
    });
    if (version !== 0 && version !== 1) throw new Error('unknown hub schema');
    if (!get('SELECT 1 FROM telegram_state WHERE singleton=1 AND owner_id=? AND bot_id=?', ownerId, botId)) {
      throw new Error('hub database belongs to another owner or bot');
    }
  } catch (error) {
    db.close();
    throw error;
  }

  function notify(body, now) {
    // Telegram counts UTF-16 units in several limits; stay below 4096 and do not split a surrogate pair.
    while (body.length > 0) {
      let end = Math.min(4000, body.length);
      if (end < body.length && /[\uD800-\uDBFF]/u.test(body[end - 1])) end--;
      run('INSERT INTO outbox(text, due_at) VALUES(?, ?)', body.slice(0, end), now);
      body = body.slice(end);
    }
  }
  const online = (d, now) => d && d.seen_at <= now && now - d.seen_at < OFFLINE_MS;
  const device = (alias) => get('SELECT * FROM devices WHERE alias=?', alias);

  function closeCommands(rows, state, reason, now) {
    for (const c of rows) {
      run('UPDATE commands SET state=? WHERE seq=?', state, c.seq);
      notify(`${c.alias} /${c.action} [${c.id}]: ${reason}; ${c.delivered_at === null
        ? 'не отправлено' : 'выполнение не подтверждено'}.`, now);
    }
  }
  function sweep(now) {
    closeCommands(all("SELECT * FROM commands WHERE state='pending' AND expires_at<=? ORDER BY seq", now),
      'expired', 'истёк срок команды', now);
    for (const d of all('SELECT * FROM devices WHERE seen_at<=? OR seen_at>?', now - OFFLINE_MS, now)) {
      if (!aliases.has(d.alias)) continue;
      closeCommands(all("SELECT * FROM commands WHERE alias=? AND session_id=? AND state='pending' ORDER BY seq",
        d.alias, d.session_id), 'offline', 'пропала связь', now);
      if (d.active && !d.offline_notified) {
        run('UPDATE devices SET offline_notified=1 WHERE alias=?', d.alias);
        notify(`${d.alias}: offline — потеря heartbeat во время активной работы.`, now);
      }
    }
  }
  // If a device is removed from the configuration, never deliver its pending work later.
  try {
    transaction(() => {
      closeCommands(all("SELECT * FROM commands WHERE state='pending' ORDER BY seq").filter((c) => !aliases.has(c.alias)),
        'offline', 'устройство удалено из конфигурации', clock());
    });
  } catch (error) {
    db.close();
    throw error;
  }

  function sync(x, now) {
    return transaction(() => {
      const prev = device(x.device);
      const same = prev?.session_id === x.sessionId;
      const occupied = prev && now - prev.seen_at < OFFLINE_MS;
      if (!same && (occupied || get('SELECT 1 FROM sessions WHERE alias=? AND session_id=?', x.device, x.sessionId))) {
        return null;
      }
      sweep(now); // Observe a missed offline/recovery edge even if the sweep timer was delayed.
      if (device(x.device)?.offline_notified) notify(`${x.device}: связь восстановлена.`, now);
      if (!same) run('INSERT INTO sessions VALUES (?, ?)', x.device, x.sessionId);
      run(`INSERT INTO devices VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(alias) DO UPDATE SET
        session_id=excluded.session_id, seen_at=excluded.seen_at, status=excluded.status,
        active=excluded.active, offline_notified=0`, x.device, x.sessionId, now, x.status, Number(x.active));
      for (const a of x.acks) {
        const c = get('SELECT * FROM commands WHERE id=? AND alias=? AND session_id=? AND delivered_at IS NOT NULL',
          a.id, x.device, x.sessionId);
        if (!c || !run('INSERT OR IGNORE INTO acks VALUES (?, ?, ?, ?)', c.id, now, Number(a.ok), a.text).changes) continue;
        if (c.state === 'pending') run("UPDATE commands SET state='acked' WHERE id=?", c.id);
        const detail = display(a.text);
        notify(`${x.device} /${c.action} [${c.id}]: ${c.state === 'pending' ? 'ACK' : 'поздний ACK'} — ${a.ok
          ? 'успех' : 'отказ'}${detail ? `: ${detail}` : ''}.`, now);
      }
      for (const e of x.events) {
        if (!run('INSERT OR IGNORE INTO events VALUES (?, ?, ?, ?, ?, ?)', x.device, x.sessionId, e.id, now, e.type, e.text).changes) continue;
        const detail = display(e.text);
        notify(`${x.device}: ${e.type}${detail ? ` — ${detail}` : ''}.`, now);
      }
      const command = get(`SELECT id, session_id AS sessionId, action, arg, expires_at AS expiresAt
        FROM commands WHERE alias=? AND session_id=? AND state='pending' ORDER BY seq LIMIT 1`, x.device, x.sessionId);
      if (!command) return [];
      run('UPDATE commands SET delivered_at=coalesce(delivered_at, ?) WHERE id=?', now, command.id);
      return [command];
    });
  }

  function handle(update, now) {
    const m = ownerMessage(update, ownerId);
    if (!m) return;
    const input = m.text.trim();
    if (!input.startsWith('/')) return;
    const match = /^\/([a-z]+)(?:\s+([\s\S]*))?$/u.exec(input);
    const [ , action, rest = '' ] = match ?? [];
    if (action === 'help' || (action === 'start' && !rest)) return notify(HELP, now);
    if (action === 'devices' && !rest) {
      return notify([...aliases].sort().map((alias) => {
        const d = device(alias);
        const status = d && display(d.status);
        return `${alias}: ${online(d, now) ? 'online' : 'offline'}${status ? ` — ${status}` : ''}`;
      }).join('\n'), now);
    }
    if (!ACTIONS.has(action)) return notify('Команда не распознана. /help', now);
    const [, alias, arg = ''] = /^([a-z][a-z0-9_-]{0,31})(?:\s+([\s\S]*))?$/u.exec(rest) ?? [];
    const validArg = action === 'start' ? arg.length > 0 && arg.length <= 3000 && arg.isWellFormed() && !arg.includes('\0')
      : action === 'plan' ? /^[a-zA-Z0-9_-]{1,80}$/.test(arg) : arg === '';
    if (!alias || !validArg) return notify('Некорректные аргументы. /help', now);
    if (!aliases.has(alias)) return notify('Неизвестное устройство. /devices', now);
    const d = device(alias);
    if (!online(d, now)) return notify(`${alias}: offline, команда не принята.`, now);
    // Do not turn messages held by Telegram during an outage into fresh remote actions.
    const expires = Number.isSafeInteger(m.date) && m.date > 0
      ? Math.min(now + TTL_MS, m.date * 1000 + TTL_MS) : 0;
    if (expires <= now) return notify(`${alias}: команда устарела и не принята.`, now);
    const commandId = randomUUID();
    run('INSERT INTO commands(id, alias, session_id, action, arg, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      commandId, alias, d.session_id, action, arg, expires);
    notify(`${alias} /${action} [${commandId}]: принято в очередь, выполнение не подтверждено.`, now);
  }

  return {
    sync,
    sweep: (now) => transaction(() => sweep(now)),
    offset(now) {
      const row = get('SELECT next_offset, updated_at FROM telegram_state WHERE singleton=1');
      // An old high-water mark is not safe after Telegram resets its ID sequence after inactivity.
      const age = now - row.updated_at;
      return age >= 0 && age < UPDATE_RETENTION_MS ? row.next_offset : 0;
    },
    updates(batch, offset, now) {
      if (!batch.length) return;
      transaction(() => {
        sweep(now);
        let next = offset;
        for (const update of batch) {
          next = Math.max(next, update.update_id + 1);
          if (update.update_id < offset) continue;
          if (run('INSERT OR IGNORE INTO telegram_updates VALUES (?, ?)', update.update_id, now).changes) handle(update, now);
        }
        run('UPDATE telegram_state SET next_offset=?, updated_at=? WHERE singleton=1', next, now);
      });
    },
    outboxHead: () => get('SELECT seq, text, due_at, attempts FROM outbox WHERE sent_at IS NULL ORDER BY seq LIMIT 1'),
    sent: (seq, now) => run('UPDATE outbox SET sent_at=? WHERE seq=?', now, seq),
    retry: (seq, dueAt) => run('UPDATE outbox SET attempts=attempts+1, due_at=? WHERE seq=?', dueAt, seq),
    close: () => db.close(),
  };
}
