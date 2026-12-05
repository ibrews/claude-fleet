#!/usr/bin/env node
// fleet-task.js — Dispatch a headless Claude Code task to a fleet machine via SSH.
//
// Usage:
//   node fleet-task.js <machine> "<prompt>" [options]
//
// Options:
//   --tools "Read,Bash,Glob"   Comma-separated allowed tools (default: all)
//   --json                     Output as JSON (default: text)
//   --model <model>            Override model (e.g., claude-sonnet-4-6)
//   --bare                     Skip hooks/skills for faster startup
//   --timeout <seconds>        SSH timeout (default: 300)
//   --bg                       Fire and forget (don't wait for result)
//   --desktop                  Run locally, then open the session in Claude Desktop
//
// Machine configuration:
//   Reads from ~/.claude-fleet/machines.json if it exists, otherwise uses
//   FLEET_MACHINES env var (JSON string), e.g.:
//     export FLEET_MACHINES='{"mybox":{"host":"mybox","ip":"10.0.0.1","os":"linux"}}'
//
// machines.json format:
//   {
//     "machine-name": { "host": "ssh-alias", "ip": "10.0.0.1", "os": "linux|macos|windows" },
//     ...
//   }
//
// Examples:
//   node fleet-task.js mybox "Find all TODO comments in the project"
//   node fleet-task.js server "Summarize this file" --tools "Read,Glob" --json
//   node fleet-task.js local "Summarize this project" --desktop

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

// Load fleet machines from config file or env var
function loadMachines() {
  // Try ~/.claude-fleet/machines.json first
  const configPath = path.join(process.env.USERPROFILE || process.env.HOME, '.claude-fleet', 'machines.json');
  if (fs.existsSync(configPath)) {
    try {
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      console.error(`[fleet-task] Error reading ${configPath}: ${e.message}`);
      process.exit(1);
    }
  }

  // Try FLEET_MACHINES env var
  if (process.env.FLEET_MACHINES) {
    try {
      return JSON.parse(process.env.FLEET_MACHINES);
    } catch (e) {
      console.error(`[fleet-task] Error parsing FLEET_MACHINES env var: ${e.message}`);
      process.exit(1);
    }
  }

  console.error('[fleet-task] No machines configured.');
  console.error('  Create ~/.claude-fleet/machines.json with your fleet machines, e.g.:');
  console.error('  {');
  console.error('    "mybox": { "host": "mybox", "ip": "10.0.0.1", "os": "linux" }');
  console.error('  }');
  console.error('  Or set FLEET_MACHINES env var to a JSON string with the same format.');
  process.exit(1);
}

function usage(output = process.stderr) {
  output.write('Usage: fleet-task <machine> "<prompt>" [--tools T] [--json] [--model M] [--bare] [--timeout S] [--bg]\n');
  output.write('       fleet-task local "<prompt>" --desktop [--tools T] [--json] [--model M] [--bare] [--timeout S]\n\n');
  output.write('Desktop mode runs in the current directory and opens the session after Claude replies.\n');
  output.write('Run it from an interactive terminal on the Mac where Claude Code is signed in.\n');
}

function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.length < 2) {
    usage();
    process.exit(1);
  }

  // Find the prompt (first non-flag arg after machine)
  let prompt = '';
  let i = 1;
  if (!args[1].startsWith('--')) {
    prompt = args[1];
    i = 2;
  }

  const opts = {
    machineName: args[0].toLowerCase(),
    prompt,
    tools: '',
    json: false,
    model: '',
    bare: false,
    timeout: 300,
    bg: false,
    desktop: false,
  };

  for (; i < args.length; i++) {
    switch (args[i]) {
      case '--tools': opts.tools = args[++i]; break;
      case '--json': opts.json = true; break;
      case '--model': opts.model = args[++i]; break;
      case '--bare': opts.bare = true; break;
      case '--timeout': opts.timeout = parseInt(args[++i], 10); break;
      case '--bg': opts.bg = true; break;
      case '--desktop': opts.desktop = true; break;
      default:
        if (!opts.prompt) opts.prompt = args[i];
        break;
    }
  }

  if (!opts.prompt) {
    usage();
    process.exit(1);
  }
  return opts;
}

function buildClaudeCmd(opts) {
  const isWindows = opts.machine.os === 'windows';

  let cmd;
  if (isWindows) {
    // Windows SSH needs double quotes; escape inner doubles
    const escaped = opts.prompt.replace(/"/g, '\\"');
    cmd = `claude -p "${escaped}"`;
  } else {
    // macOS/Linux: single quotes, escape inner singles
    const escaped = opts.prompt.replace(/'/g, "'\\''");
    cmd = `claude -p '${escaped}'`;
  }

  // Cap context per call on every dispatched headless run (2026-09-02, Agentic OS Phase 1).
  // Without it, Sonnet 5 / Fable sessions auto-compact at ~967k of their 1M window, so a long
  // fleet task pays for a 500k+ context on every tool call. See the KB technique doc
  // claude-code-autocompact-window-and-context-per-call.md.
  cmd += ' --autocompact 150k';

  if (opts.json) cmd += ' --output-format json';
  if (opts.tools) {
    // Validate tools against whitelist: only alphanumeric, commas, spaces, hyphens, underscores
    if (!/^[a-zA-Z0-9,\s_-]+$/.test(opts.tools)) {
      console.error(`[fleet-task] Invalid --tools value: contains disallowed characters.`);
      console.error(`[fleet-task] Only alphanumeric characters, commas, spaces, hyphens, and underscores are allowed.`);
      process.exit(1);
    }
    // Reject shell metacharacters explicitly as a defense-in-depth check
    if (/[;|&`$(){}!<>?*\[\]\\]/.test(opts.tools)) {
      console.error(`[fleet-task] Rejected --tools value: shell metacharacters detected.`);
      process.exit(1);
    }
    cmd += ` --allowedTools "${opts.tools}"`;
  }
  if (opts.model) cmd += ` --model "${opts.model}"`;
  if (opts.bare) cmd += ' --bare';

  return cmd;
}

function runDesktop(opts) {
  if (opts.machineName !== 'local' || opts.bg) {
    console.error('[fleet-task] Use --desktop with the local target and without --bg.');
    process.exitCode = 1;
    return;
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    console.error('[fleet-task] Run --desktop from an interactive terminal on the Mac with Claude Desktop.');
    process.exitCode = 1;
    return;
  }

  const args = ['-p', '--autocompact', '150k', '--output-format', 'json'];
  if (opts.tools) args.push('--allowedTools', opts.tools);
  if (opts.model) args.push('--model', opts.model);
  if (opts.bare) args.push('--bare');
  args.push('--', opts.prompt);

  const launch = spawn('claude', args, {
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: opts.timeout * 1000,
  });
  let stdout = '';
  launch.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  launch.on('error', (err) => {
    console.error(`[fleet-task] Could not launch Claude: ${err.message}`);
  });
  launch.on('close', (code, signal) => {
    if (code !== 0) {
      if (stdout) (opts.json ? process.stdout : process.stderr).write(stdout);
      console.error(`[fleet-task] Claude prompt failed (${signal || code || 'no exit status'}).`);
      process.exitCode = code || 1;
      return;
    }

    let result;
    try {
      result = JSON.parse(stdout);
    } catch {
      console.error('[fleet-task] Claude did not return a JSON result for Desktop handoff.');
      process.exitCode = 1;
      return;
    }
    if (opts.json) process.stdout.write(stdout);
    if (result?.is_error || typeof result?.session_id !== 'string' || !result.session_id) {
      console.error('[fleet-task] Claude did not return a resumable session.');
      process.exitCode = 1;
      return;
    }
    if (!opts.json && result.result) console.log(result.result);

    // Claude needs a TTY, including when Fleet stdout is redirected for --json.
    const desktop = spawn('claude', ['--desktop', '--resume', result.session_id], {
      stdio: ['inherit', 2, 'inherit'],
    });
    desktop.on('error', (err) => {
      console.error(`[fleet-task] Could not start Desktop handoff: ${err.message}`);
    });
    desktop.on('close', (desktopCode) => {
      if (desktopCode === 0) return;
      console.error(`[fleet-task] Session saved. Retry with: claude --desktop --resume ${result.session_id}`);
      process.exitCode = desktopCode || 1;
    });
  });
}

function main() {
  if (process.argv.length === 3 && ['-h', '--help'].includes(process.argv[2])) {
    usage(process.stdout);
    return;
  }
  const opts = parseArgs(process.argv);
  if (opts.desktop) return runDesktop(opts);

  const machines = loadMachines();
  if (!Object.prototype.hasOwnProperty.call(machines, opts.machineName)) {
    console.error(`Unknown machine: ${opts.machineName}\nAvailable: ${Object.keys(machines).join(', ')}`);
    process.exitCode = 1;
    return;
  }
  opts.machine = machines[opts.machineName];
  const claudeCmd = buildClaudeCmd(opts);
  const sshHost = opts.machine.host;

  console.error(`[fleet-task] Dispatching to ${opts.machineName} (${sshHost})...`);
  console.error(`[fleet-task] Command: ${claudeCmd}`);

  const sshArgs = [
    '-o', 'ConnectTimeout=10',
    '-o', `ServerAliveInterval=30`,
    sshHost,
    claudeCmd,
  ];

  if (opts.bg) {
    // Fire and forget — nohup + background on remote
    const bgCmd = `nohup ${claudeCmd} > /tmp/fleet-task-${Date.now()}.log 2>&1 &`;
    const proc = spawn('ssh', ['-o', 'ConnectTimeout=10', sshHost, bgCmd], {
      stdio: 'inherit',
    });
    proc.on('close', (code) => {
      console.error(`[fleet-task] Task dispatched to ${opts.machineName} (background)`);
      process.exit(0);
    });
    return;
  }

  const proc = spawn('ssh', sshArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeout * 1000,
  });

  let stdout = '';
  let stderr = '';

  proc.stdout.on('data', (chunk) => {
    const text = chunk.toString();
    stdout += text;
    process.stdout.write(text);
  });

  proc.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    stderr += text;
    process.stderr.write(text);
  });

  proc.on('close', (code) => {
    if (code !== 0) {
      console.error(`\n[fleet-task] ${opts.machineName} exited with code ${code}`);
      if (stderr.includes('command not found') || stderr.includes('not recognized')) {
        console.error(`[fleet-task] Claude CLI not found on ${opts.machineName}. Install with: npm install -g @anthropic-ai/claude-code`);
      }
    }
    process.exit(code || 0);
  });

  proc.on('error', (err) => {
    console.error(`[fleet-task] SSH error: ${err.message}`);
    process.exit(1);
  });
}

main();
