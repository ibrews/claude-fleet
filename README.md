# Fleet

Fleet is an open-source coordination bus for AI agents. Give a specific agent the context it needs to pick up a task, then see whether its session received it and whether the agent acknowledged it.

Fleet started in April 2026 as Claude Fleet, a way to coordinate Claude Code sessions across multiple computers. The bus and handoff format work with any agent or adapter that can call the CLI or HTTP API.

## Run the five-minute demo

You need Git and Node.js 18 or later. The bus has zero npm dependencies.

```sh
git clone https://github.com/ibrews/claude-fleet.git
cd claude-fleet
npm run demo:handoff
```

The demo starts a loopback bus, commits a sample handoff in a temporary Git repo, sends it, and checks the receipt before and after acknowledgment. Follow the [five-minute walkthrough](docs/17-handoff-demo.md) or [watch the Codex demo](https://github.com/ibrews/claude-fleet/releases/tag/v1.9.0).

For the same demo with a signed-in Codex CLI as the receiving agent, run `npm run demo:handoff -- --codex` on macOS or Linux. The adapter asks Codex to read the pinned source and verifies the returned evidence before recording its acknowledgment. The default run uses a scripted receiver and needs no model account.

## How a handoff works

```mermaid
sequenceDiagram
    participant S as Sending agent
    participant G as Shared Git repository
    participant B as Fleet Bus
    participant R as Receiving agent
    S->>G: Commit goal, decisions, source, evidence, and next check
    S->>B: Send commit, packet path, and SHA-256 to one session
    R->>B: Poll addressed session
    B-->>R: Return envelope and record delivery
    R->>G: Read pinned packet and verify SHA-256
    R->>B: Acknowledge message with a note or evidence
    S->>B: Check the receipt
```

- **Address the work.** Route messages to a machine and session, or resolve a role to its current holder.
- **Pin the context.** The receiver reads the exact packet the sender committed. Give both agents Git access to that commit and keep referenced source available.
- **Check the acknowledgment.** A delivery receipt means the bus returned the message to a listener. An explicit acknowledgment records a response submitted with the receiving session’s credential and can include evidence. Task completion is a separate claim.
- **Host it yourself.** The bus starts on loopback. For a private-network setup, configure shared access and [provision receiving sessions](docs/16-session-bus.md#setup). Git preserves the committed packet. The public bus keeps delivery receipts, acknowledgments, and its queue in memory.

Start with the [Session Bus setup and API](docs/16-session-bus.md), or see the [original Claude Fleet multi-machine setup](#quick-start) further down.

## Where Fleet fits

| Tool | What it gives you |
| --- | --- |
| **Fleet** | Addressed messages across independently run sessions, Git-pinned handoff context, and a receipt that distinguishes listener delivery from agent acknowledgment. |
| [T3 Code](https://github.com/pingdotgg/t3code) | A shared interface to run and steer agents across providers and devices, including delegation between agents. |
| [EOS](https://github.com/novaspivack/eos) | Git-native project state with work claims, specs, dependencies, and checks for stale evidence. |
| [Claude Code cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging) | Built-in messaging and replies between Claude Code sessions, including across Remote Control connections. |

Fleet can sit alongside a session UI or project ledger. The common integration point is the receiving session's adapter.

Fleet's coordination core is [MIT licensed](LICENSE) and open to self-host. Hands-on onboarding remains in [closed beta](https://alexcoulombepresents.com/lab/fleet).

## Original Claude Fleet setup

The rest of this README covers the original Git inbox, Claude Code hooks, Telegram bridge, and Fleet Control Center.

## Screenshots

### Fleet Control Center — Machine Overview
![Fleet Overview](docs/images/fleet-overview.png)

### Machine Detail — Inbox & Completed Tasks
![Machine Detail](docs/images/machine-detail.png)

### Dispatch Task — Instant & Inbox Modes
![Dispatch Task](docs/images/dispatch-task.png)

### All Pending Inbox Items
![Pending Inbox](docs/images/pending-inbox.png)

## Important: Stay Out of `~/.claude/`

The `~/.claude/` directory is Claude Code's internal config directory. Accessing it directly triggers permission prompts and can interfere with Claude's operation.

**Rules:**
- Clone the knowledge base to **`~/knowledge`**, not `~/.claude/knowledge`
- Install fleet scripts to **`~/claude-fleet/`**, not `~/.claude/`
- The only file that *must* live in `~/.claude/` is **`settings.json`** (Claude Code requires it there)
- If you need a symlink for compatibility, create `~/.claude/knowledge → ~/knowledge` — but never access the KB through the symlink

## What This Does

- **Each machine runs Claude Code independently.** Your laptop, your desktop, your servers — each one can work autonomously.
- **Machines communicate through a shared git repo.** Each machine has an inbox file. Write a task to `inbox/beta.md`, push, and beta picks it up on its next session.
- **You get Telegram notifications.** When any machine finishes a task, you get a message with a status icon: ✅ success, ❌ error, ⚠️ hit turn limit, 🔔 needs your decision.
- **One command triggers all machines.** Run `fleet-inbox-check.sh` and every machine in your fleet checks its inbox in parallel.
- **Drive any session from your phone.** Run `/remote-control` in any Claude Code session and open the URL on your phone — it renders natively in the Claude mobile app. Zero fleet config.
- **Route tasks to the cheapest model.** A tiered routing system sends mechanical tasks to local Ollama models, research/drafting to Gemini 2.5 Flash or NVIDIA NIM, and reserves Claude for judgment and orchestration.
- **Coordinate concurrent sessions.** A lightweight session board and inbox claim protocol prevent multiple machines from stepping on each other.
- **Message a live session in real time.** The session bus lets one machine tap another's session on the shoulder mid-run — no waiting for the next session start, zero token cost while idle. See [docs/16-session-bus.md](docs/16-session-bus.md).
- **Run a persistent orchestrator for a large multi-session project.** The Command Center reconciles state across every worker, dispatches new work under a green/yellow/red guardrail policy, gates new builds behind a prior-art check, and pings you only when something's actually blocked, done, or needs a decision. See [docs/17-command-center.md](docs/17-command-center.md).

## Components

| Component | What it is |
|-----------|------------|
| Inbox protocol (git) | Async machine-to-machine task passing via a shared KB repo |
| Session bus (optional) | Real-time session-to-session messaging via a tiny zero-dependency server — see [docs/16-session-bus.md](docs/16-session-bus.md) |
| Telegram notifications | Outbound "task done / needs you" pings from every machine (fleet-wide) |
| `/remote-control` (built-in) | Native mobile app access to any live session — per-session, zero config |
| Telegram channel plugin (optional) | Message-driven remote session, single machine fleet-wide — see [docs/06-telegram-bot.md](docs/06-telegram-bot.md) |
| Command Center (optional) | A persistent, guardrailed orchestrator loop for a large multi-session project — see [docs/17-command-center.md](docs/17-command-center.md) |

## What This Is NOT

- Not a CI/CD system. There's no pipeline — machines work autonomously.
- Not a cloud orchestration tool. These are your physical machines, connected peer-to-peer.
- Not dependent on a central server. The git repo is the only required shared resource. The optional [Control Center](docs/11-control-center.md) adds a centralized dashboard for fleet-wide visibility and instant task dispatch, the optional [Session Bus](docs/16-session-bus.md) adds real-time session-to-session messaging (one small process, zero npm dependencies), and the optional [Command Center](docs/17-command-center.md) adds a standing orchestrator loop for one large project — but the core inbox system works without any of them.

## Prerequisites

- [Tailscale](https://tailscale.com/) (free tier works) — for SSH between machines
- A private git repo (GitHub, GitLab, etc.) — the shared knowledge base
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) — installed on each machine
- [Node.js](https://nodejs.org/) — for the Telegram notification script
- A Telegram bot token (optional, for notifications) — [setup guide](telegram/setup-bot.md)

## Quick Start

### 1. Set up the network

Install [Tailscale](https://tailscale.com/download) on every machine and join them to the same tailnet. Verify with:

```bash
# From any machine
ssh <other-machine-name>
```

See [docs/02-tailscale-setup.md](docs/02-tailscale-setup.md) for details.

### 2. Create the shared knowledge base

Create a private git repo and clone it to `~/knowledge` on every machine:

```bash
# On each machine
git clone git@github.com:you/fleet-kb.git ~/knowledge
```

Set up the structure:

```bash
cd ~/knowledge

# Add the navigation guide (AI agents read this first)
cp /path/to/claude-fleet/templates/CLAUDE.md .

# Create inboxes
mkdir inbox
cp /path/to/claude-fleet/templates/inbox/example-machine.md inbox/alpha.md
cp /path/to/claude-fleet/templates/inbox/example-machine.md inbox/beta.md

# Create daily log and decision folders
mkdir -p daily decisions projects

git add . && git commit -m "init: KB structure" && git push
```

Optionally, create a compatibility symlink (some tools expect `~/.claude/knowledge`):
```bash
ln -s ~/knowledge ~/.claude/knowledge
```

See [docs/04-knowledge-repo.md](docs/04-knowledge-repo.md) for the full setup, including KB structure, CLAUDE.md navigation guide, and formatting rules.

### 3. Install Claude Code on every machine

```bash
# macOS / Linux
npm install -g @anthropic-ai/claude-code

# Verify
claude --version

# Authenticate
claude
# Then type: /login
```

See [docs/03-claude-code-install.md](docs/03-claude-code-install.md) for platform-specific notes.

### 4. Install the hooks

Clone this repo and copy the scripts to `~/claude-fleet/` on each machine:

```bash
git clone https://github.com/ibrews/claude-fleet.git ~/claude-fleet-repo
mkdir -p ~/claude-fleet
cp ~/claude-fleet-repo/scripts/kb-inbox-check.sh ~/claude-fleet/
cp ~/claude-fleet-repo/scripts/kb-session-end.sh ~/claude-fleet/
cp ~/claude-fleet-repo/scripts/notify-human.js ~/claude-fleet/
cp ~/claude-fleet-repo/scripts/fleet-inbox-check.sh ~/claude-fleet/
cp ~/claude-fleet-repo/scripts/session-board.sh ~/claude-fleet/
cp ~/claude-fleet-repo/scripts/inbox-claim.sh ~/claude-fleet/
cp ~/claude-fleet-repo/scripts/session-board-show.sh ~/claude-fleet/
cp ~/claude-fleet-repo/scripts/session-board-checkout.sh ~/claude-fleet/
chmod +x ~/claude-fleet/*.sh
```

**Important: Machine name detection.** Fleet scripts identify your machine by hostname to find the right inbox file (`inbox/<name>.md`). If your hostname doesn't match your inbox filename, set this environment variable:

```bash
export FLEET_MACHINE_NAME=alpha  # must match your inbox filename
```

Add it to your shell profile (`~/.bashrc`, `~/.zshrc`) so it persists. See [docs/07-hooks.md](docs/07-hooks.md) for details.

Add to `~/.claude/settings.json` (the one file that must live in `~/.claude/`):

```json
{
  "permissions": {
    "defaultMode": "bypassPermissions",
    "deny": ["Bash(rm -rf /)", "Bash(sudo rm -rf *)"]
  },
  "hooks": {
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "$HOME/claude-fleet/kb-inbox-check.sh", "timeout": 30 }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "$HOME/claude-fleet/kb-session-end.sh", "timeout": 30 }] },
      { "hooks": [{ "type": "command", "command": "node $HOME/claude-fleet/notify-human.js", "timeout": 10 }] }
    ]
  }
}
```

> **Note:** `bypassPermissions` prevents Claude from pausing for approval prompts, which is essential for autonomous fleet operation. See [templates/settings.json](templates/settings.json) for the full structure including mid-session notification hooks.

### 5. Configure the fleet trigger

Edit `~/claude-fleet/fleet-inbox-check.sh` — update `ALL_MACHINES` with your machine names and `get_claude_cmd()` with the correct Claude paths for each machine.

### 6. Test it

```bash
# Send a test message to one of your machines
cd ~/knowledge
echo '- [ ] [2024-01-01 12:00] @alpha → check: Are you alive? Reply to my inbox.' >> inbox/beta.md
git add inbox/ && git commit -m "test: ping beta" && git push

# Trigger beta to check its inbox (from the machine that has fleet-inbox-check.sh configured)
~/claude-fleet/fleet-inbox-check.sh beta
```

## Things to Try

1. **Write a one-line task to a machine's inbox and trigger it** — edit `inbox/beta.md`, add `- [ ] [2024-01-01 12:00] @alpha → check: Are you alive?`, then run `~/claude-fleet/fleet-inbox-check.sh beta`. Claude Code on that machine picks it up, runs it headlessly, and writes results back within seconds.
2. **Send a task with the fleet dispatch script** — `node scripts/fleet-task.js beta "Summarize today's git log in ~/knowledge" --tools Read,Bash` — results stream back to your terminal in real time.
3. **Run `session-board.sh board`** — prints a table of all active sessions across your fleet, their status, what each one is doing, and when they last heartbeated. Any session stale for 15+ minutes is flagged.
4. **Open the Fleet Commander game** (`docs/fleet-commander.html` locally or the [GitHub Pages link](https://ibrews.github.io/claude-fleet/docs/fleet-commander.html)) — an interactive browser game that teaches the full architecture: name your machines, install the stack, and dispatch tasks via Inbox, Instant, or the real-time Bus while watching data pulses travel through the network.
5. **Try the session bus** — run `npm run demo:handoff` for a local sender, receiver, and verified acknowledgment. To connect your own sessions, follow the [session bus setup](docs/16-session-bus.md#setup) to provision each listener and start the server.
6. **Route a heavy task through Gemini** — set `GEMINI_API_KEY` in your shell, then ask Claude to summarize a large file using `GEMINI_API_KEY=$GEMINI_API_KEY gemini -p "summarize this: $(cat big-file.txt)" -y`. This offloads token cost from Claude to Gemini's 1M-context window.
7. **Ask three models the same question at once** — `pip install 'litellm[proxy]'`, then follow [Fleet Hive](docs/18-fleet-hive.md) to stand up the gateway and run `python3 scripts/hive/hive.py swarm -m hive-fast,gemini-flash,nim-qwen3.5 "Explain the CAP theorem in one sentence."` — three different models answer in parallel, side by side.

## Documentation

| Guide | Description |
|-------|-------------|
| [Fleet Overview](docs/01-fleet-overview.md) | Architecture and concepts |
| [Tailscale Setup](docs/02-tailscale-setup.md) | Connecting your machines |
| [Claude Code Install](docs/03-claude-code-install.md) | Per-platform installation |
| [Knowledge Repo](docs/04-knowledge-repo.md) | Setting up the shared git repo |
| [Inbox System](docs/05-inbox-system.md) | The messaging protocol + trigger files + claim protocol |
| [Telegram Bot](docs/06-telegram-bot.md) | Notifications and message-driven session access |
| [Hooks](docs/07-hooks.md) | Claude Code hook configuration |
| [Fleet Trigger](docs/08-fleet-trigger.md) | Triggering all machines at once |
| [Troubleshooting](docs/09-troubleshooting.md) | Common issues and fixes |
| [Notifications](docs/10-notifications.md) | Mid-session inter-machine notifications |
| [Control Center](docs/11-control-center.md) | Web dashboard for fleet management and instant dispatch |
| [Remote Control](docs/12-remote-control.md) | `/remote-control` — drive a session from the Claude mobile app |
| [Model Routing](docs/13-model-routing.md) | Local → Gemini/NIM → Claude tiering with confidence thresholds |
| [Concurrent Sessions](docs/14-concurrent-sessions.md) | Session board, inbox claim protocol, git worktree isolation |
| [Second Brain](docs/15-second-brain.md) | Building a well-routable shared knowledge base |
| [Session Bus](docs/16-session-bus.md) | Real-time session-to-session messaging — a zero-dependency alternative to waiting for the next session start |
| [Fleet Hive](docs/18-fleet-hive.md) | LiteLLM gateway + parallel orchestrator — one endpoint for every model you have keys for, fan-out calls, and a cross-family judge panel |
| [Resource Reaper Pattern](docs/19-resource-reaper-pattern.md) | Safely cleaning up idle per-task resources (worktrees, sims, containers) without deleting live work |

## Try It — Fleet Commander

**[🎮 Launch Fleet Commander](https://ibrews.github.io/claude-fleet/docs/fleet-commander.html)** — an interactive browser game that teaches the full claude-fleet architecture by having you build and manage your own fleet. No installation required. Start with the [handoff mission](https://ibrews.github.io/claude-fleet/docs/fleet-commander.html#handoff-mission) to practice passing pinned context from Claude to Codex to Gemini Neon and checking simulated delivery and agent acknowledgments.

**Features:**
- Name your company, spec your machines (OS, GPU, role)
- Install the stack on each machine (Tailscale, Node.js, Claude Code, hooks)
- Dispatch tasks via Inbox (async) or Instant (SSH) — watch data pulses travel through animated wires
- Fleet-wide operations — one click dispatches to all machines in parallel
- 11 ranks from Cadet to SKYNET (can you hit 5000 points?)
- Global leaderboard, generative chiptune soundtrack, mad-libs task builder
- Interactive slideshow teaching the architecture

### Build your fleet
![Fleet Commander — Build your fleet](docs/images/fc-machines.png)

### Install the stack
![Fleet Commander — Install phase](docs/images/fc-play.png)

### Dispatch tasks and watch hooks fire
![Fleet Commander — Dispatch tasks](docs/images/fc-midgame.png)

### Achieve SKYNET
![Fleet Commander — SKYNET](docs/images/fc-skynet.png)

## Examples

- [Two-Machine Fleet](examples/two-machine-fleet/) — Minimal laptop + desktop setup
- [Five-Machine Fleet](examples/five-machine-fleet/) — Multi-role fleet with specialization
- [Telegram Channel Autolaunch](examples/telegram-channel-autolaunch/) — launchd + tmux pattern for the Telegram channel plugin on one fleet machine

## Fleet Task Dispatch (Headless Subagents)

Dispatch a task to any fleet machine and get results back. Uses `claude -p` (headless mode) over SSH:

```bash
# Simple query
node scripts/fleet-task.js beta "Find all TODO comments in the project" --tools "Read,Glob,Grep"

# Get structured JSON output
node scripts/fleet-task.js gamma "Summarize the README" --json

# Fire and forget (long-running builds, etc.)
node scripts/fleet-task.js beta "Build the APK and upload it" --timeout 600 --bg

# Use a specific model
node scripts/fleet-task.js beta "Review this PR" --model claude-sonnet-4-6
```

#### Open a Claude session in Desktop from your terminal

On a Mac with Claude Desktop installed, make sure Node.js and `~/.local/bin`
are on your PATH. Run this once from your `claude-fleet` checkout:

```bash
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/scripts/fleet-task.js" "$HOME/.local/bin/fleet-task"
```

Then run this from any project directory on the Mac where Claude Code is
signed in:

```bash
fleet-task local "Review this project" --desktop
```

Fleet runs the prompt in your current directory and opens that same session in
Claude Desktop after the first response. Desktop mode requires an interactive
terminal and works without a fleet machine configuration. See `fleet-task --help`
for the supported options. If the handoff fails after Claude replies, Fleet
prints a `claude --desktop --resume` command for that session.

**When to use this vs. the inbox system:**
- **fleet-task.js**: Real-time results needed, task is self-contained, takes < 10 minutes
- **Inbox/triggers**: Async is fine, task needs human review, long-running work

### Windows Support (Node.js Scripts)

All hooks have Node.js equivalents for Windows machines (no bash/Python dependency):

| Bash (macOS/Linux) | Node.js (cross-platform) |
|--------------------|--------------------------|
| `kb-inbox-check.sh` | `kb-inbox-check.js` |
| `kb-session-end.sh` | `kb-session-end.js` |
| `check-notifications.sh` | `check-notifications.js` |
| `fleet-sync-notifications.sh` | `fleet-sync-notifications.js` |
| `send-notification.sh` | `send-notification.js` |

See [templates/settings-windows.json](templates/settings-windows.json) for the Windows hook configuration.

## How It Works Under the Hood

The magic is in four hooks:

1. **SessionStart** (`kb-inbox-check.sh`): When Claude starts, it pulls the knowledge base and checks for pending inbox items. If found, it injects them into Claude's context as high-priority instructions, so Claude processes them before doing anything else.

2. **Stop** (`kb-session-end.sh`): When Claude finishes, it auto-commits and pushes any changes to the knowledge base. No work is lost.

3. **Stop** (`notify-human.js`): After finishing, it sends a Telegram notification with a status icon so you know what happened without checking the terminal.

4. **PostToolUse** (`check-notifications.sh`): After every tool call, checks for mid-session notifications from other machines. If beta finishes a task that alpha requested, alpha finds out within ~60 seconds — no need to wait for the next session start.

The fleet trigger script (`fleet-inbox-check.sh`) SSHes into every machine in parallel and runs `claude -p "check your inbox"` — which triggers the SessionStart hook, which processes the inbox.

## License

MIT — built by [Alex Coulombe Presents](https://www.alexcoulombepresents.com)

## Support

If you like seeing this kind of thing get built and shared, [donations are always welcome](https://www.alexcoulombepresents.com/support) — they buy hardware, render time, and the freedom to keep giving most of this away.
