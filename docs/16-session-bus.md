# Session Bus

Real-time "tap on the shoulder" messaging between live Claude Code sessions on different machines. A session on `alpha` can message a session on `beta` mid-run — "this doesn't make sense", "you have stale data", "let's figure this out together" — and it lands in the target session's transcript within about a second.

## Where this fits

Three ways machines in your fleet can talk to each other, each with a different tradeoff:

| | Inbox System (docs 05) | Session Bus (this doc) | Control Center (docs 11) |
|---|---|---|---|
| Delivery | Async — next session start | Real-time if listening, else queued | Real-time (dashboard + dispatch) |
| Durability | Durable (git-committed) | Ephemeral (in-memory, cleared on restart) | Durable (SQLite) |
| Needs a listener? | No — works with nobody around | For instant delivery; otherwise queues | No — it's a dashboard |
| Best for | Work orders, must-not-be-lost tasks | Live coordination, mid-session chatter | Fleet-wide visibility, instant dispatch |
| Infra required | None (just git) | One small always-on process | Node + Express + SQLite dashboard |

Use the bus for the kind of thing you'd say out loud if the other session's operator were standing next to you. Use the inbox for anything that has to survive nobody reading it for a week. If you already run a Control Center, the bus is the lightweight real-time layer it doesn't otherwise have — see [Why not just use the Control Center?](#why-not-just-use-the-control-center) below.

## Architecture

```
alpha (sends)                    fleet-bus-server.js                beta (listens)
node fleet-bus-client.js   ──POST /send──▶  in-memory queue   ──long-poll──▶  node fleet-bus-client.js listen
  send --to beta                 + live push                                  (armed via Claude Code's Monitor tool)
                                                                                     │
                                                                              message appears in
                                                                              the session's transcript
```

The server (`scripts/fleet-bus-server.js`) is a single file with **zero npm dependencies** — just Node's built-in `http` module. Run it once on any always-on machine in your fleet (a spare box, a cloud VM, the same host as your Control Center if you have one).

Delivery is long-poll, not WebSocket, on purpose — see [Why long-poll, not WebSocket](#why-long-poll-not-websocket).

## Setup

### 1. Start the server

On any always-on machine:

```bash
export FLEET_BUS_RECIPIENTS_FILE=/path/to/recipients.json
node scripts/fleet-bus-server.js --port=4100
```

Keep it running the same way you'd keep any small service alive — a LaunchAgent (macOS), a systemd unit (Linux), or Task Scheduler (Windows). It's stateless and cheap; a restart just clears the ephemeral message queue.

Fleet binds to `127.0.0.1` by default. For remote hosts, bind to the server's Tailscale address with `FLEET_BUS_HOST` and set a strong shared `FLEET_BUS_TOKEN`. Use Tailscale or place the server behind an HTTPS proxy on a trusted network. The server requires the shared token on every bus route when it is configured. The unauthenticated `/health` response contains only `{"ok":true}`.

### 2. Provision receiving sessions

Create a server-only JSON file with one object per receiving session. Each object has `machine`, `session`, and `token` string fields. Set the file owner and permissions so only the service account can read it (mode `0600` on Unix). Generate a different token for each pair with `openssl rand -hex 32`. Keep the recipient tokens distinct from the shared token, and restart the standalone server to load changes. The server starts without a registry for send-only use.

Set `FLEET_BUS_URL=http://127.0.0.1:4100` for local clients or use the server's Tailscale URL. Set `FLEET_BUS_TOKEN` when the server requires it. Set `FLEET_MACHINE_NAME` to match the registry entry. Pass `FLEET_BUS_RECIPIENT_TOKEN` only to that session's client or trusted adapter. The CLI sends it as `X-Fleet-Recipient-Token` for `listen`, `poll`, `inbox`, and `ack`.

**Upgrading from 1.9.0.** Upgrade the server and clients together. Provision tokens for existing listeners and update custom clients to send the shared header on reads and the recipient header on session-scoped calls. The shared token grants fleet-wide history, routing, and role management. Sender labels are caller-supplied. Give access only to peers you trust with that scope.

## Usage

### Send a message

```bash
node scripts/fleet-bus-client.js send --to beta --body "your build looks stale, can you re-pull?" --session my-session-id
```

- `--to` is a machine name. Add `--to-session <id>` to target one specific session on that machine instead of any session listening for it.
- `--session <id>` identifies *you* as the sender, so the other side can reply directly to you. Anything stable and descriptive works.
- The client prints `delivered live` (a session was listening right now) or `queued` (it'll deliver the moment one starts listening).

### Be reachable — arm a listener

Provision this machine and session using the setup above. Start the session with the matching `FLEET_MACHINE_NAME` and `FLEET_BUS_RECIPIENT_TOKEN` in its environment. In Claude Code, start the listener with the `Monitor` tool in **command mode**:

```
Monitor({
  command: "node scripts/fleet-bus-client.js listen --session <my-session-id>",
  description: "fleet bus messages",
  persistent: true, timeout_ms: 3600000
})
```

Arm this once at the start of any session where being interruptible matters — a long-running build, an overnight loop, anything another machine might need to weigh in on. Each incoming message becomes a notification in the transcript, and **listening while idle costs zero tokens** — the harness handles the wait outside your context window.

Don't use `Monitor`'s native `ws:` mode against this server. See the gotcha below.

### Who's listening right now / message history

```bash
node scripts/fleet-bus-client.js sessions             # fleet-wide "who's armed"
node scripts/fleet-bus-client.js history --machine beta  # last 50 messages (debugging)
```

## Git-pinned handoffs and explicit receipts

Commit a UTF-8 JSON file at `fleet/handoffs/<name>.json` in a Git repo both sessions can read. Use nonempty strings for these five fields, and keep the packet under 16 KiB.

```json
{
  "goal": "Confirm the route change",
  "decisions": "Keep the existing fallback route",
  "source": "dispatch.json",
  "evidence": "Unit tests passed on the sender's checkout",
  "next_check": "Use handoff-source to confirm the fallback route in the committed dispatch.json"
}
```

From the sender's environment, with `FLEET_MACHINE_NAME=alpha`:

```sh
node scripts/fleet-bus-client.js send \
  --to beta --to-session review --session dispatch \
  --handoff "<full-commit-id>:fleet/handoffs/route.json" --repo /path/to/shared-repo
```

From the receiver's environment, with `FLEET_MACHINE_NAME=beta` and the token for `beta/review`:

```sh
node scripts/fleet-bus-client.js poll --session review
node scripts/fleet-bus-client.js handoff-show "<ref-from-envelope>" \
  --sha256 "<sha256-from-envelope>" --repo /path/to/shared-repo
node scripts/fleet-bus-client.js handoff-source "<ref-from-envelope>" \
  --sha256 "<sha256-from-envelope>" --repo /path/to/shared-repo
node scripts/fleet-bus-client.js ack --session review --id 1 \
  --body "Checked dispatch.json. The fallback route is P17."
```

Use the actual message ID from `poll`. The sender can check the receipt with `node scripts/fleet-bus-client.js receipts --id 1`. The status moves from `queued` to `delivered` to `acknowledged`. The first accepted acknowledgment is retained if the receiver retries. Run `inbox --session review` to retrieve delivered messages that still need an acknowledgment. Delivery records the server handing the message to a listener. Acknowledgment records the statement submitted with the addressed session’s credential. The receiving agent or its adapter decides when to acknowledge and what evidence to report. Check that evidence separately when task completion matters.

The bus sends the full commit ID, packet path, and SHA-256 as a text envelope. Fetch the commit before opening it on another machine. Use a repository-relative file path in `source`. The `handoff-source` command verifies the packet digest and reads that path from the same commit, up to 1 MiB, even when a checkout has local edits. The bus keeps its queue and receipts in memory, so export any receipts you need to keep before restarting. The committed packet survives in Git.

For custom integrations, `GET /poll?machine=&session=&waitSeconds=` reads messages; `GET /inbox?machine=&session=` reads delivered, unacknowledged messages. Post `{id, machine, session, body}` to `/ack`, and query `GET /receipts?id=` for status and timestamps.

## Messaging a human (Telegram, optional)

`--to human` is a reserved target: nobody will ever poll as machine "human", so instead of queuing forever, the server relays it to Telegram via [fleet-bot](../telegram/fleet-bot/) — reusing fleet-bot's own bot, no second bot needed. Entirely optional: with no `~/claude-fleet/fleet.env`, `--to human` just queues silently (harmless, just means nobody's set up the relay yet).

```bash
node scripts/fleet-bus-client.js send --to human --body "..." --session my-id
```

Use it when a session is about to finish ambiguous or non-trivial work and there's a real chance the operator would want to redirect before it actually stops — send a summary, then arm a **bounded** listener (a few minutes, not the long-running window used for active collaboration) instead of exiting immediately. A reply within the window delivers live through the bus; nothing arrives, the listener just times out and the session finishes stopping normally.

**Replying from Telegram** works the same way turn-guard replies already do — fleet-bot tags the relayed message `#sid=/#machine=`, and replying to it in Telegram routes back through the bus if the session is still listening (instant, and reaches Windows machines fleet-bot's SSH `claude --resume` path can't), or falls back to `claude --resume` if it's already stopped. See [telegram/fleet-bot/README.md](../telegram/fleet-bot/README.md).

`/sessions` and `/msg <machine> <text>` are also available directly in Telegram once fleet-bot is set up — no reply-thread needed.

## Roles: durable ownership for a recurring job

Plain `--to`/`--to-session` routing is a free-text string with no ownership concept — nothing stops two different sessions from registering the same slug. That's exactly what happened in the field: a long-running orchestrator session went through several context compactions overnight, the operator started a fresh session to take over, and **three separate sessions in a row registered the identical slug** for the same job. The result: messages sent to that slug landed on whichever of the three happened to be listening at that instant, with the sender unable to tell which one received it or whether it was the current one, and one of the superseded sessions quietly went stale with messages sitting in its queue forever, since `send` only ever reports "queued" — indistinguishable wording for "will deliver in a minute" and "the target is dead and this will never be read."

Roles add a thin ownership layer on top of the same routing, for jobs that matter enough to have a canonical current holder — a build orchestrator, a long-running dispatcher, anything you'd otherwise be tempted to give a fixed session name:

```bash
# Register yourself as the current holder of a role
node scripts/fleet-bus-client.js claim-role build-orchestrator --session my-session-id

# Message whoever currently holds it, instead of a fixed --to/--to-session
node scripts/fleet-bus-client.js send --to-role build-orchestrator --body "status?" --session my-id

# Check who holds it, and whether they look alive
node scripts/fleet-bus-client.js whois build-orchestrator

# Hand off to a successor session — atomically reassigns the role and
# redirects anyone who recently messaged the old holder
node scripts/fleet-bus-client.js retire-role build-orchestrator --to new-session-id --reason "context getting long, handing off"
```

**How it works:**

- The **current holder** of a role is simply the most recent `claim` event for it — an append-only in-memory log, same last-write-wins shape as the rest of the bus (no separate "current state" to keep in sync).
- **Liveness** is a 15-minute staleness window driven by `lastSeen`, a plain map updated on every `/poll` hit — i.e. traffic `listen`'s long-poll loop already generates. No separate heartbeat call, and it works identically for every OS the bus runs on, since it's server-side and derived from requests the client already makes.
- The server resolves `send --to-role` and queues its message in the same step. If the holder is stale, the CLI reports `UNCERTAIN DELIVERY`.
- `retire-role` registers the successor atomically. Omit `--to-machine` to keep the current holder's machine. Supply it to initialize a role or move it to another host. The server sends recent senders a notice about the new address (`--window-hours`, default 6). Messages already addressed to a session keep their original destination.
- Like everything else in this server, roles are **in-memory only** — a restart clears them along with the message queue. There's no durable-store expectation here (unlike the internal, SQLite-backed system this was ported from — see below); if you need role assignments to survive a restart, that's a good candidate for the same kind of durable layer you'd add for anything else in this file.

This is a from-scratch reimplementation against this repo's in-memory architecture, not a port of the internal server's code — the internal version persists role events to SQLite (so they survive a restart) and needed a separate filtered-messages endpoint for the retire handler to call over HTTP; here the retire handler runs in the same process that already holds the message array, so it just reads it directly.

## API Reference

All routes except `GET /health` require `X-Fleet-Token` when the server configures a shared token. Session-scoped routes also require the recipient header as indicated below.

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/send` | `{to, from, to_session?, from_session?, body}` (≤4000 chars); `to_role` can replace `to` and `to_session` |
| `GET` | `/poll` | `?machine=&session=&waitSeconds=` — long-poll receive. Requires `X-Fleet-Recipient-Token`. |
| `GET` | `/inbox` | `?machine=&session=` — delivered messages awaiting acknowledgment. Requires `X-Fleet-Recipient-Token`. |
| `POST` | `/ack` | `{id, machine, session, body}` — acknowledge delivery. Requires `X-Fleet-Recipient-Token`. |
| `GET` | `/receipts` | `?id=` — view the message status, timestamps, and acknowledgment. |
| `GET` | `/sessions` | Currently-listening sessions, fleet-wide |
| `GET` | `/messages` | Last 50 messages, optional `?machine=` filter |
| `GET` | `/health` | `{ok}` |
| `POST` | `/role/claim` | `{role, machine, session}` — register current holder |
| `GET` | `/role/whois` | `?role=` — current holder + liveness (`live`/`stale`) + recent history |
| `POST` | `/role/retire` | `{role, to_machine?, to_session, reason, window_hours?}` — atomic handoff + redirect |

## Gotcha: don't use Monitor's `ws:` mode

Claude Code's `Monitor` tool has a native WebSocket mode (`Monitor({ws: {url: ...}})`). Against a server reachable only over a private mesh like Tailscale, it will typically fail — the harness's SSRF guard blocks CGNAT-range IPs (Tailscale's `100.64.0.0/10`), and it resolves MagicDNS-style hostnames back to the blocked IP before you ever get a connection. That's why `fleet-bus-client.js listen` long-polls a plain HTTP endpoint instead of opening a socket: it's the path that actually works from inside a Claude Code session, and it has the added benefit of zero npm dependencies.

## Why long-poll, not WebSocket

Beyond the Monitor gotcha above: long-polling over plain `http` needs nothing beyond what Node ships with, works through any proxy or firewall that already lets HTTP through, and uses only built-in Node modules. A `ws`-based version would need a dependency this repo otherwise has zero of (see `package.json`), for a latency difference (sub-second either way) nobody doing session coordination will notice.

## Why not just use the Control Center?

If you already run the [Control Center](11-control-center.md), you might wonder why this isn't just another endpoint on it. Two reasons it's kept separate:

1. **The Control Center's server isn't included in this repo** (see docs 11) — you build or obtain your own. The session bus is meant to work standalone, with nothing else running, so it ships as a real, runnable reference implementation instead of an API spec.
2. **Different durability model.** The Control Center persists to SQLite because dispatch history and machine state should survive a restart. The bus is deliberately ephemeral — it's for the kind of message that's only useful in the next few minutes anyway, and keeping it out of any database (or git) is what keeps `inbox/` from turning into a chat log.

If you do run both, nothing stops you from adding `fleet-bus-server.js`'s routes to your Control Center's Express app — the code is small enough to read in five minutes and port.

## Related

- [Inbox System](05-inbox-system.md) — the durable, no-listener-required async channel
- [Hooks](07-hooks.md) — where `FLEET_MACHINE_NAME` and friends come from
- [Control Center](11-control-center.md) — the heavier, durable, dashboard-driven alternative
