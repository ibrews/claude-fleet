#!/usr/bin/env node
// fleet-bus-server.js — Real-time session bus for claude-fleet.
//
// A tiny always-on HTTP server (zero dependencies — Node's built-in `http`
// only) that lets a Claude Code session on one machine message a session on
// another machine in real time. Complements the async git-inbox system
// (docs/05-inbox-system.md): the inbox is durable and works with nobody
// listening; the bus is ephemeral and instant when somebody is.
//
// Run it on any always-on machine (a spare box, a cloud VM, the same host
// as the Control Center):
//   node fleet-bus-server.js [--port 4100]
//
// Endpoints:
//   POST /send    {to, from, to_session?, from_session?, body}  -> queue+push
//   GET  /poll    ?machine=&session=&waitSeconds=   -> long-poll receive
//   GET  /sessions -> who is currently listening, fleet-wide
//   GET  /health
//   POST /role/claim  {role, machine, session}                  -> register holder
//   GET  /role/whois  ?role=                                    -> holder + liveness + history
//   POST /role/retire {role, to_machine?, to_session, reason, window_hours?} -> handoff + redirect
//
// Delivery model: if a listener is already long-polling for the target
// machine/session, the message resolves that poll immediately (delivered).
// Otherwise it sits in the in-memory queue until the target's next poll
// (queued). Restarting the server clears the queue — this is intentionally
// ephemeral, not a replacement for the durable git inbox.
//
// The bus binds to loopback by default. Remote binds require a shared token.
// Poll, inbox, and acknowledgments also require a provisioned session token.

// Roles — durable ownership for a recurring job (e.g. "build-orchestrator"),
// so a free-text session slug can't silently collide the way two sessions
// registering the same string did in the field (see docs/16-session-bus.md
// § Roles for the incident this fixes):
//   POST /role/claim   {role, machine, session}            -> register holder
//   GET  /role/whois   ?role=                              -> holder + liveness + history
//   POST /role/retire  {role, to_machine, to_session, reason, window_hours?}
// The current holder of a role is simply the most recent 'claim' event for
// it — an append-only in-memory log, same last-write-wins shape as the rest
// of this file (no separate "current state" table to keep in sync). Liveness
// is driven by `lastSeen`, a plain Map updated on every /poll hit — traffic
// the bus already receives from `listen`'s long-poll loop — so it works
// without any new client-side heartbeat.
//
// See docs/16-session-bus.md for the full architecture + the Claude Code
// Monitor-hook recipe that lets a live session receive these messages.

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { parseEnvelope } = require('./fleet-handoff');

const PORT = parseInt(process.env.PORT || process.argv.find(a => a.startsWith('--port='))?.split('=')[1] || '4100', 10);
const TOKEN = process.env.FLEET_BUS_TOKEN || '';
const HOST = process.env.FLEET_BUS_HOST || '127.0.0.1';
if (HOST !== '127.0.0.1' && HOST !== '::1' && !TOKEN.trim()) {
  throw new Error('FLEET_BUS_TOKEN is required for a non-loopback bind');
}

function sessionKey(machine, session) {
  return JSON.stringify([machine, session]);
}

function loadRecipientTokens(filename) {
  const tokens = new Map();
  if (!filename) return tokens;
  try {
    const entries = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (!Array.isArray(entries)) throw new Error();
    const used = new Set([TOKEN]);
    for (const { machine, session, token } of entries) {
      if (typeof machine !== 'string' || !machine.trim() || typeof session !== 'string'
        || !session.trim() || session !== session.trim() || typeof token !== 'string'
        || !/^[a-f0-9]{64}$/.test(token) || used.has(token)) throw new Error();
      const key = sessionKey(machine.trim().toLowerCase(), session);
      if (tokens.has(key)) throw new Error();
      tokens.set(key, token);
      used.add(token);
    }
  } catch {
    throw new Error('Invalid FLEET_BUS_RECIPIENTS_FILE: use unique machine/session pairs and distinct 64-character lowercase hex tokens');
  }
  return tokens;
}

const recipientTokens = loadRecipientTokens(process.env.FLEET_BUS_RECIPIENTS_FILE);
const MAX_BODY = 4000;
const MAX_WAIT_SECONDS = 60;

// ── Optional: relay `--to human` to Telegram via fleet-bot's own bot ──────
// Nobody will ever poll as machine "human", so instead of queuing forever,
// treat it as a reserved target: if fleet-bot's credentials file exists
// (~/claude-fleet/fleet.env — see telegram/fleet-bot/README.md), relay the
// message there. Entirely optional — with no fleet.env, `--to human` just
// queues like any other machine (nobody will ever come collect it; that's a
// signal you haven't set up fleet-bot, not a crash).
function loadTelegramCreds() {
  const envPath = path.join(os.homedir(), 'claude-fleet', 'fleet.env');
  const creds = {};
  try {
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m) creds[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch (e) { /* no fleet-bot set up — human relay just queues, see above */ }
  return creds;
}
const TELEGRAM = loadTelegramCreds();

function sendTelegram(text) {
  return new Promise((resolve, reject) => {
    if (!TELEGRAM.TELEGRAM_BOT_TOKEN || !TELEGRAM.TELEGRAM_CHAT_ID) {
      return reject(new Error('~/claude-fleet/fleet.env missing or incomplete — see telegram/fleet-bot/README.md'));
    }
    const payload = JSON.stringify({ chat_id: TELEGRAM.TELEGRAM_CHAT_ID, text, parse_mode: 'HTML' });
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${TELEGRAM.TELEGRAM_BOT_TOKEN}/sendMessage`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      timeout: 10000,
    }, (res) => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(raw); } catch (e) { return reject(new Error(`bad Telegram response: ${raw.slice(0, 200)}`)); }
        if (!parsed.ok) return reject(new Error(parsed.description || 'Telegram sendMessage failed'));
        resolve(parsed.result);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Telegram request timed out')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// In-memory only — see header comment. { id, created, from, fromSession, to, toSession, body, delivered }
let nextId = 1;
const messages = [];
const receipts = new Map();
// pollers waiting on a poll: [{ machine, session, res, timer }]
let pollers = [];

// ── Roles: durable ownership on top of the raw machine/session routing ────
// Append-only log, one entry per claim/retire. In-memory only, like
// everything else in this file — a restart clears roles the same way it
// clears the message queue (there's no durable-store expectation here; see
// docs/16-session-bus.md § Roles for why the internal/SQLite-backed version
// this was ported from doesn't apply to the public in-memory server).
const roleEvents = []; // { role, event: 'claim'|'retire', machine, session, at, reason? }
// `${machine}/${session}` -> last-seen epoch ms. Updated on every /poll hit
// (both an immediate backlog return and a fresh long-poll registration), so
// liveness is derived from traffic the bus already receives — no separate
// client heartbeat needed, and it's OS-agnostic.
const lastSeen = new Map();
const STALE_MS = 15 * 60 * 1000; // 15 minutes — see design doc for why

function touchLastSeen(machine, session) {
  if (!machine || !session) return;
  lastSeen.set(sessionKey(machine, session), Date.now());
}

function currentHolder(role) {
  for (let i = roleEvents.length - 1; i >= 0; i--) {
    const e = roleEvents[i];
    if (e.role === role && e.event === 'claim') return e;
  }
  return null;
}

function roleHistory(role, limit = 6) {
  return roleEvents.filter(e => e.role === role).slice(-limit);
}

function liveness(machine, session) {
  const seenAt = lastSeen.get(sessionKey(machine, session));
  if (!seenAt) return { status: 'stale', last_seen_at: null, seconds_since: null };
  const secondsSince = Math.round((Date.now() - seenAt) / 1000);
  return {
    status: secondsSince * 1000 <= STALE_MS ? 'live' : 'stale',
    last_seen_at: new Date(seenAt).toISOString(),
    seconds_since: secondsSince,
  };
}

function timingSafeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function tokenOk(req) {
  if (!TOKEN) return true;
  return timingSafeEqual(req.headers['x-fleet-token'] || '', TOKEN);
}

function recipientOk(req, machine, session) {
  const expected = recipientTokens.get(sessionKey(machine, session));
  return Boolean(expected && timingSafeEqual(req.headers['x-fleet-recipient-token'] || '', expected));
}

function recipientDenied(res) {
  return json(res, 403, { error: 'a valid recipient token is required for the addressed session' });
}

function readJsonBody(req, cb) {
  let raw = '';
  let tooLarge = false;
  req.on('data', chunk => {
    raw += chunk;
    if (raw.length > 65536) { tooLarge = true; req.destroy(); }
  });
  req.on('end', () => {
    if (tooLarge) return cb(new Error('body too large'));
    let body;
    try { body = raw ? JSON.parse(raw) : {}; }
    catch { return cb(new Error('invalid JSON')); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return cb(new Error('expected a JSON object'));
    cb(null, body);
  });
}

function matches(poller, msg) {
  if (poller.machine !== msg.to) return false;
  if (msg.toSession && msg.toSession !== poller.session) return false;
  return true;
}

function resolvePoller(p, msgs) {
  clearTimeout(p.timer);
  pollers = pollers.filter(x => x !== p);
  try {
    p.res.writeHead(200, { 'Content-Type': 'application/json' });
    p.res.end(JSON.stringify(msgs));
  } catch (e) { /* client already gone */ }
}

function recordDelivery(msg) {
  msg.delivered = true;
  // Explicit acknowledgment is available for messages addressed to one session.
  if (msg.toSession && !receipts.has(msg.id)) {
    receipts.set(msg.id, { delivered_at: new Date().toISOString(), acknowledged_at: null, ack_body: null });
  }
}

function deliver(msg) {
  const matching = pollers.filter(p => matches(p, msg) && !p.res.destroyed);
  for (const p of msg.toSession ? matching.slice(0, 1) : matching) {
    resolvePoller(p, [msg]);
    recordDelivery(msg);
  }
  return msg.delivered;
}

function backlogFor(machine, session) {
  const undelivered = messages.filter(m => !m.delivered && matches({ machine, session }, m));
  undelivered.forEach(recordDelivery);
  return undelivered;
}

function receiptFor(msg) {
  const receipt = receipts.get(msg.id);
  const status = receipt?.acknowledged_at ? 'acknowledged' : msg.delivered ? 'delivered' : 'queued';
  return {
    id: msg.id, machine: msg.to, session: msg.toSession, status,
    delivered_at: receipt?.delivered_at ?? null,
    acknowledged_at: receipt?.acknowledged_at ?? null,
    ack_body: receipt?.ack_body ?? null,
  };
}

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return json(res, 400, { error: 'invalid request URL' });
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    return json(res, 200, { ok: true });
  }

  if (!tokenOk(req)) return json(res, 401, { error: 'missing or invalid X-Fleet-Token' });

  if (req.method === 'GET' && url.pathname === '/sessions') {
    return json(res, 200, pollers.map(p => ({ machine: p.machine, session: p.session, since: p.since })));
  }

  if (req.method === 'GET' && url.pathname === '/messages') {
    const machine = (url.searchParams.get('machine') || '').toLowerCase().trim();
    const rows = machine ? messages.filter(m => m.to === machine) : messages;
    return json(res, 200, rows.slice(-50));
  }

  if (req.method === 'GET' && url.pathname === '/receipts') {
    const msg = messages.find(m => m.id === Number(url.searchParams.get('id')));
    if (!msg) return json(res, 404, { error: 'message not found' });
    if (!msg.toSession || msg.to === 'human') {
      return json(res, 409, { error: 'receipts require a message addressed to one agent session' });
    }
    return json(res, 200, receiptFor(msg));
  }

  if (req.method === 'GET' && url.pathname === '/inbox') {
    const machine = (url.searchParams.get('machine') || '').trim().toLowerCase();
    const session = url.searchParams.get('session');
    if (!machine || !session) return json(res, 400, { error: 'machine and session are required' });
    if (!recipientOk(req, machine, session)) return recipientDenied(res);
    return json(res, 200, messages.filter(m => m.to === machine && m.toSession === session
      && receipts.has(m.id) && !receipts.get(m.id).acknowledged_at));
  }

  if (req.method === 'POST' && url.pathname === '/ack') {
    return readJsonBody(req, (err, body) => {
      if (err || !body || !Number.isSafeInteger(body.id) || typeof body.machine !== 'string'
        || typeof body.session !== 'string' || typeof body.body !== 'string' || !body.body.trim()) {
        return json(res, 400, { error: 'id, machine, session and acknowledgment text are required' });
      }
      if (body.body.length > MAX_BODY) return json(res, 413, { error: 'acknowledgment text too long' });
      const machine = body.machine.trim().toLowerCase();
      if (!recipientOk(req, machine, body.session)) return recipientDenied(res);
      const msg = messages.find(m => m.id === body.id);
      if (!msg) return json(res, 404, { error: 'message not found' });
      if (!msg.toSession || msg.to !== machine || msg.toSession !== body.session) {
        return json(res, 403, { error: 'acknowledgment must come from the addressed session' });
      }
      const receipt = receipts.get(msg.id);
      if (!receipt) return json(res, 409, { error: 'message has not been delivered' });
      if (!receipt.acknowledged_at) {
        receipt.acknowledged_at = new Date().toISOString();
        receipt.ack_body = body.body.trim();
      }
      return json(res, 200, receiptFor(msg));
    });
  }

  if (req.method === 'GET' && url.pathname === '/poll') {
    const machine = (url.searchParams.get('machine') || '').toLowerCase().trim();
    const session = url.searchParams.get('session');
    if (!machine || !session) return json(res, 400, { error: 'machine and session are required' });
    if (!recipientOk(req, machine, session)) return recipientDenied(res);
    const waitSeconds = Math.min(Math.max(parseInt(url.searchParams.get('waitSeconds'), 10) || 25, 1), MAX_WAIT_SECONDS);

    // Every poll — whether it resolves immediately or parks — is proof this
    // machine/session pair is alive. This is the only liveness signal roles
    // use (see touchLastSeen definition above); no separate heartbeat call.
    touchLastSeen(machine, session);

    const backlog = backlogFor(machine, session);
    if (backlog.length) return json(res, 200, backlog);

    const p = { machine, session, res, since: new Date().toISOString(), timer: null };
    pollers.push(p);
    p.timer = setTimeout(() => resolvePoller(p, []), waitSeconds * 1000);
    res.on('close', () => { clearTimeout(p.timer); pollers = pollers.filter(x => x !== p); });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/role/claim') {
    return readJsonBody(req, (err, body) => {
      if (err) return json(res, 400, { error: err.message });
      const role = String(body.role || '').trim();
      const machine = String(body.machine || '').toLowerCase().trim();
      const session = String(body.session || '').trim();
      if (!role || !machine || !session) return json(res, 400, { error: 'role, machine, session are required' });
      const entry = { role, event: 'claim', machine, session, at: new Date().toISOString() };
      roleEvents.push(entry);
      return json(res, 200, { role, holder: entry });
    });
  }

  if (req.method === 'GET' && url.pathname === '/role/whois') {
    const role = (url.searchParams.get('role') || '').trim();
    if (!role) return json(res, 400, { error: 'role query param required' });
    const holder = currentHolder(role);
    if (!holder) return json(res, 200, { role, holder: null, liveness: null, history: [] });
    return json(res, 200, {
      role,
      holder,
      liveness: liveness(holder.machine, holder.session),
      history: roleHistory(role),
    });
  }

  if (req.method === 'POST' && url.pathname === '/role/retire') {
    return readJsonBody(req, (err, body) => {
      if (err) return json(res, 400, { error: err.message });
      const role = String(body.role || '').trim();
      const prev = currentHolder(role);
      const toMachine = String(body.to_machine || '').toLowerCase().trim() || prev?.machine;
      const toSession = String(body.to_session || '').trim();
      const reason = String(body.reason || '').trim();
      if (!role || !toSession || !reason) return json(res, 400, { error: 'role, to_session, reason are required (to_machine optional)' });
      if (!toMachine) return json(res, 400, { error: 'to_machine is required when a role has no prior holder' });
      const windowHours = Math.max(parseFloat(body.window_hours) || 6, 0.1);

      // Atomic: log the retire (if there was a previous holder) then the new
      // claim in the same tick, so a concurrent whois can never observe the
      // role with no current holder mid-handoff.
      if (prev) roleEvents.push({ role, event: 'retire', machine: prev.machine, session: prev.session, at: new Date().toISOString(), reason });
      const newHolder = { role, event: 'claim', machine: toMachine, session: toSession, at: new Date().toISOString() };
      roleEvents.push(newHolder);

      // Redirect notice: anyone who messaged the OLD holder recently was
      // presumably trying to reach this role, not that specific session id.
      // Scan the in-memory message log directly — no separate filtered
      // endpoint is needed here (unlike the internal SQLite-backed version
      // this was ported from) because the retire handler runs in the same
      // process that already holds `messages`.
      const redirected = [];
      if (prev) {
        const cutoff = Date.now() - windowHours * 3600 * 1000;
        const seen = new Set();
        for (const m of messages) {
          if (m.to !== prev.machine) continue;
          if (m.toSession && m.toSession !== prev.session) continue;
          if (new Date(m.created).getTime() < cutoff) continue;
          if (!m.from || !m.fromSession) continue;
          const key = sessionKey(m.from, m.fromSession);
          if (seen.has(key)) continue;
          seen.add(key);
          const redirectMsg = {
            id: nextId++,
            created: new Date().toISOString(),
            to: m.from,
            from: toMachine,
            toSession: m.fromSession,
            fromSession: toSession,
            body: `orchestration handoff: role '${role}' handed off from ${(prev.machine || '?')}/${prev.session} `
                + `to ${toMachine}/${toSession} — reason: ${reason}. Address future messages there `
                + `(--to-role ${role} or --to-session ${toSession}).`,
            delivered: false,
          };
          messages.push(redirectMsg);
          deliver(redirectMsg);
          redirected.push(`${m.from}/${m.fromSession}`);
        }
      }

      return json(res, 200, { role, previous_holder: prev, new_holder: newHolder, redirected, reason });
    });
  }

  if (req.method === 'POST' && url.pathname === '/send') {
    return readJsonBody(req, async (err, body) => {
      if (err || !body || typeof body !== 'object') {
        return json(res, 400, { error: err?.message || 'send requires a JSON object' });
      }
      const role = String(body.to_role || '').trim();
      if (role && (body.to || body.to_session)) {
        return json(res, 400, { error: 'address a role or a machine/session' });
      }
      // Resolve the role in the same turn as enqueueing, including during retirement.
      const holder = role ? currentHolder(role) : null;
      if (role && !holder) return json(res, 404, { error: 'role has never been claimed' });
      const to = holder?.machine || String(body.to || '').toLowerCase().trim();
      const toSession = holder?.session || (body.to_session ? String(body.to_session) : null);
      const from = String(body.from || '').toLowerCase().trim();
      const text = String(body.body || '').trim();
      if (!to || !from || !text) return json(res, 400, { error: 'to, from, body are required' });
      if (text.length > MAX_BODY) return json(res, 413, { error: `body over ${MAX_BODY} chars` });
      try {
        if (parseEnvelope(text) && (to === 'human' || !toSession?.trim() || (!holder && typeof body.to_session !== 'string') || typeof body.from_session !== 'string' || !body.from_session.trim())) {
          return json(res, 400, { error: 'handoff requires exact sender and recipient sessions' });
        }
      } catch (e) {
        return json(res, 400, { error: e.message });
      }

      const msg = {
        id: nextId++,
        created: new Date().toISOString(),
        to, from,
        toSession,
        fromSession: body.from_session ? String(body.from_session) : null,
        body: text,
        delivered: false,
      };
      messages.push(msg);

      // `--to human` never has a poller — relay to Telegram instead (see
      // loadTelegramCreds above). Tagged #sid=/#machine= so a reply in
      // Telegram can route back via fleet-bot's existing reply-router
      // (telegram/fleet-bot/bot.mjs already understands this tag format).
      if (to === 'human') {
        const tag = msg.fromSession ? `\n\n#sid=${escHtml(msg.fromSession)} #machine=${escHtml(msg.from)}` : '';
        try {
          await sendTelegram(`🔔 <b>${escHtml(msg.from)}</b>: ${escHtml(msg.body)}${tag}`);
          msg.delivered = true;
          return json(res, 200, { id: msg.id, delivered_live: true, queued: false, via: 'telegram' });
        } catch (e) {
          return json(res, 502, { id: msg.id, delivered_live: false, queued: true, error: `telegram relay failed: ${e.message}` });
        }
      }

      const delivered = deliver(msg);
      const route = holder ? { holder, liveness: liveness(to, toSession) } : {};
      return json(res, 200, { id: msg.id, delivered_live: delivered, queued: !delivered, ...route });
    });
  }

  json(res, 404, {
    error: 'not found',
    endpoints: ['POST /send', 'GET /poll', 'GET /sessions', 'GET /messages', 'GET /health',
                'GET /inbox', 'POST /ack', 'GET /receipts',
                'POST /role/claim', 'GET /role/whois', 'POST /role/retire'],
  });
});

server.listen(PORT, HOST, () => {
  if (!recipientTokens.size) console.warn('[fleet-bus] no recipients configured; poll, inbox and ack are disabled');
  console.log(`[fleet-bus] listening on :${server.address().port} (${HOST})`);
});
