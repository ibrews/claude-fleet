#!/usr/bin/env node
// fleet-bus-client.js — talk to fleet-bus-server.js from any machine.
//
// Usage:
//   node fleet-bus-client.js send --to beta --body "your build is stale" --session my-id
//   node fleet-bus-client.js send --to beta --to-session abc123 --body "..." --session my-id
//   node fleet-bus-client.js listen --session my-id [--title "what I'm doing"]
//   node fleet-bus-client.js sessions
//   node fleet-bus-client.js history [--machine beta]   (last 50 messages, for debugging)
//
// Roles — durable ownership for a recurring job (e.g. "build-orchestrator"),
// so a free-text session slug can't silently collide the way two unrelated
// sessions registering the same string did in the field (see
// docs/16-session-bus.md § Roles for the incident this fixes):
//   node fleet-bus-client.js claim-role build-orchestrator --session my-id
//   node fleet-bus-client.js send --to-role build-orchestrator --body "..." --session my-id
//   node fleet-bus-client.js retire-role build-orchestrator --to new-session-id --reason "..."
//   node fleet-bus-client.js whois build-orchestrator
//
// Config (env vars, same names used across claude-fleet):
//   FLEET_BUS_URL      Base URL of fleet-bus-server.js (default http://127.0.0.1:4100)
//   FLEET_BUS_TOKEN     Shared access token when configured on the server
//   FLEET_BUS_RECIPIENT_TOKEN  Private token for poll, listen, inbox and ack
//   FLEET_MACHINE_NAME  Your machine's name (default: hostname, lowercased) — same var
//                        used by the inbox scripts, see docs/07-hooks.md
//
// `listen` is the receive side and is meant to run under Claude Code's
// Monitor tool in COMMAND mode (not ws mode — see docs/16-session-bus.md for
// why). It blocks, long-polling the server, and prints one line per message
// so each becomes a Monitor notification. Idle listening costs zero tokens.

const http = require('http');
const https = require('https');
const os = require('os');
const { URL } = require('url');
const { makeEnvelope, verifyHandoff, verifySource } = require('./fleet-handoff');

const BASE = process.env.FLEET_BUS_URL || 'http://127.0.0.1:4100';
const TOKEN = process.env.FLEET_BUS_TOKEN || '';
const RECIPIENT_TOKEN = process.env.FLEET_BUS_RECIPIENT_TOKEN || '';

function myMachine() {
  return (process.env.FLEET_MACHINE_NAME || os.hostname().split('.')[0]).toLowerCase();
}

function request(method, path, { body, recipient } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE);
    const data = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (TOKEN) headers['X-Fleet-Token'] = TOKEN;
    if (recipient && RECIPIENT_TOKEN) headers['X-Fleet-Recipient-Token'] = RECIPIENT_TOKEN;
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(url, { method, headers, timeout: 65000 }, res => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(raw); } catch (e) { return reject(new Error(`bad response from ${BASE}: ${raw.slice(0, 200)}`)); }
        if (res.statusCode >= 400) {
          const error = new Error(parsed.error || `HTTP ${res.statusCode}`);
          error.statusCode = res.statusCode;
          return reject(error);
        }
        resolve(parsed);
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function parseFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { out[argv[i].slice(2)] = argv[i + 1]; i++; }
  }
  return out;
}

function frame(m) {
  const from = m.fromSession ? `${m.from}/${m.fromSession}` : m.from;
  return `[fleet-bus #${m.id} ${m.created}] from ${from}: ${m.body}`;
}

async function cmdSend(flags) {
  if (Boolean(flags.body) === Boolean(flags.handoff) || (!flags.to && !flags['to-role'])) {
    console.error('Usage: fleet-bus-client.js send --to <machine> --body "<text>" [--to-session <id>] [--session <my-id>]');
    console.error('   or: fleet-bus-client.js send --to-role <role> --body "<text>" [--session <my-id>]');
    console.error('For a Git-pinned handoff, use --handoff <commit>:fleet/handoffs/<name>.json [--repo <path>] instead of --body.');
    process.exit(1);
  }

  const role = flags['to-role'];
  if (role && (flags.to || flags['to-session'])) throw new Error('use --to-role or --to/--to-session');
  if (flags.handoff && (!flags.session?.trim() || (!role && !flags['to-session']?.trim()))) {
    throw new Error('handoff requires --session and an exact recipient session or role');
  }
  const out = await request('POST', '/send', {
    body: {
      to: flags.to, to_role: role, from: myMachine(),
      to_session: flags['to-session'], from_session: flags.session,
      body: flags.handoff ? makeEnvelope(flags.handoff, flags.repo) : flags.body,
    },
  });
  if (out.holder && out.liveness?.status !== 'live') {
    console.error(`[fleet-bus] UNCERTAIN DELIVERY: role '${role}' last checked in as ${out.holder.machine}/${out.holder.session} at ${out.liveness?.last_seen_at || 'unknown time'}.`);
  }
  console.log(`#${out.id} ${out.delivered_live ? 'delivered live' : 'queued (no live listener — delivers on next listen)'}`);
}

async function cmdClaimRole(role, flags) {
  if (!role || !flags.session) {
    console.error('Usage: fleet-bus-client.js claim-role <role> --session <my-id>');
    process.exit(1);
  }
  const machine = myMachine();
  const out = await request('POST', '/role/claim', { body: { role, machine, session: flags.session } });
  console.log(`claimed '${role}' for ${machine}/${flags.session} at ${out.holder.at}`);
}

async function cmdWhois(role) {
  if (!role) {
    console.error('Usage: fleet-bus-client.js whois <role>');
    process.exit(1);
  }
  const out = await request('GET', `/role/whois?role=${encodeURIComponent(role)}`);
  if (!out.holder) return console.log(`'${role}': never claimed`);
  const live = out.liveness || {};
  const seen = live.last_seen_at || 'never';
  console.log(`'${role}' held by ${out.holder.machine || '?'}/${out.holder.session} (claimed ${out.holder.at})`);
  console.log(`  liveness: ${(live.status || 'unknown').toUpperCase()}  (last seen ${seen}`
    + (live.seconds_since != null ? `, ${live.seconds_since}s ago` : '') + ')');
  if (out.history && out.history.length) {
    console.log('  history:');
    for (const h of out.history) {
      const tag = h.event === 'retire' ? `RETIRED (${h.reason})` : 'claimed';
      console.log(`    ${h.at}  ${tag}  ${h.machine || '?'}/${h.session}`);
    }
  }
}

async function cmdRetireRole(role, flags) {
  if (!role || !flags.to || !flags.reason) {
    console.error('Usage: fleet-bus-client.js retire-role <role> --to <new-session-id> --reason "<why>" [--to-machine <machine>] [--window-hours <n>]');
    process.exit(1);
  }
  const out = await request('POST', '/role/retire', {
    body: {
      role, to_session: flags.to, to_machine: flags['to-machine'],
      reason: flags.reason, window_hours: flags['window-hours'] ? parseFloat(flags['window-hours']) : undefined,
    },
  });
  const prev = out.previous_holder;
  const newHolder = out.new_holder || {};
  const prevStr = prev ? `${prev.machine || '?'}/${prev.session}` : '(no prior holder)';
  console.log(`retired '${role}': ${prevStr} -> ${newHolder.machine || flags['to-machine'] || '?'}/${newHolder.session}  reason: ${flags.reason}`);
  const redirected = out.redirected || [];
  console.log(`  redirected ${redirected.length} recent sender(s): ${redirected.length ? redirected.join(', ') : '(none found)'}`);
}

async function cmdListen(flags) {
  if (!flags.session) {
    console.error('Usage: fleet-bus-client.js listen --session <my-id> [--title "..."]');
    process.exit(1);
  }
  const machine = myMachine();
  for (;;) {
    try {
      const msgs = await request('GET', `/poll?machine=${encodeURIComponent(machine)}&session=${encodeURIComponent(flags.session)}&waitSeconds=25`, { recipient: true });
      for (const m of msgs) console.log(frame(m));
    } catch (e) {
      if (e.statusCode === 401 || e.statusCode === 403) {
        throw new Error(`can't listen as ${machine}/${flags.session}: ${e.message}. Check FLEET_BUS_TOKEN and FLEET_BUS_RECIPIENT_TOKEN.`);
      }
      console.error(`[fleet-bus] poll error (${e.message}), retrying in 5s`);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

async function cmdSessions() {
  const rows = await request('GET', '/sessions');
  if (!rows.length) return console.log('(no sessions listening)');
  rows.forEach(r => console.log(`${r.machine}/${r.session}  since ${r.since}`));
}

async function cmdHistory(flags) {
  const q = flags.machine ? `?machine=${encodeURIComponent(flags.machine)}` : '';
  const rows = await request('GET', `/messages${q}`);
  if (!rows.length) return console.log('(no messages yet)');
  rows.forEach(m => console.log(`${m.delivered ? 'delivered' : 'queued  '}  ${frame(m)} -> ${m.to}${m.toSession ? '/' + m.toSession : ''}`));
}

async function coordinationCommand(cmd, ref, flags) {
  if (cmd === 'handoff-show' || cmd === 'handoff-source') {
    const read = cmd === 'handoff-show' ? verifyHandoff : verifySource;
    process.stdout.write(read(ref, flags.repo, flags.sha256));
    return;
  }

  let result;
  if (cmd === 'poll' || cmd === 'inbox') {
    if (!flags.session) throw new Error('--session is required');
    const query = new URLSearchParams({
      machine: myMachine(), session: flags.session, waitSeconds: flags.wait || '1',
    });
    result = await request('GET', `/${cmd}?${query}`, { recipient: true });
  } else if (cmd === 'ack') {
    result = await request('POST', '/ack', {
      recipient: true,
      body: { id: Number(flags.id), machine: myMachine(), session: flags.session, body: flags.body },
    });
  } else {
    result = await request('GET', '/receipts?id=' + encodeURIComponent(flags.id));
  }
  console.log(JSON.stringify(result, null, 2));
}

const POSITIONAL_COMMANDS = new Set(['claim-role', 'whois', 'retire-role', 'handoff-show', 'handoff-source']);
const COORDINATION_COMMANDS = new Set(['poll', 'inbox', 'ack', 'receipts', 'handoff-show', 'handoff-source']);

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);

  let role;
  let flagArgs = rest;
  if (POSITIONAL_COMMANDS.has(cmd) && rest[0] && !rest[0].startsWith('--')) {
    role = rest[0];
    flagArgs = rest.slice(1);
  }
  const flags = parseFlags(flagArgs);

  try {
    if (cmd === 'send') await cmdSend(flags);
    else if (cmd === 'listen') await cmdListen(flags);
    else if (cmd === 'sessions') await cmdSessions();
    else if (cmd === 'history') await cmdHistory(flags);
    else if (cmd === 'claim-role') await cmdClaimRole(role, flags);
    else if (cmd === 'whois') await cmdWhois(role);
    else if (cmd === 'retire-role') await cmdRetireRole(role, flags);
    else if (COORDINATION_COMMANDS.has(cmd)) await coordinationCommand(cmd, role, flags);
    else {
      console.error('Usage: fleet-bus-client.js <send|listen|sessions|history|claim-role|whois|retire-role|poll|inbox|ack|receipts|handoff-show|handoff-source> [flags]');
      process.exit(1);
    }
  } catch (e) {
    console.error(`[fleet-bus] ${e.message}`);
    process.exit(1);
  }
}

main();
