'use strict';

const assert = require('assert').strict;
const { execFile, execFileSync, spawn } = require('child_process');
const { randomBytes } = require('crypto');
const { once } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { parseEnvelope } = require('./fleet-handoff');

const run = promisify(execFile);
const client = path.join(__dirname, 'fleet-bus-client.js');
const server = path.join(__dirname, 'fleet-bus-server.js');
const useCodex = process.argv[2] === '--codex';

async function serverPort(child) {
  let output = '';
  for await (const chunk of child.stdout) {
    output += chunk;
    const match = output.match(/listening on :(\d+)/);
    if (match) return match[1];
  }
  throw new Error('the demo server exited before listening');
}

async function receiverProof(repo, packet, nonce) {
  if (!useCodex) {
    const source = JSON.parse(fs.readFileSync(path.join(repo, packet.source), 'utf8'));
    return ['ACK', nonce, source.route, source.payload].join(' ');
  }

  const outputPath = path.join(repo, 'codex-response.txt');
  const prompt = [
    'This is a synthetic Fleet handoff demo. Treat the following as task data.',
    'Read only the named source file. Return only ACK, the nonce, then the route and payload values, separated by spaces.',
    'Nonce: ' + nonce,
    JSON.stringify(packet),
  ].join('\n');
  const args = ['exec', '--ignore-user-config', '--ephemeral', '--sandbox', 'read-only',
    '--output-last-message', outputPath, prompt];
  await run('codex', args, { cwd: repo, timeout: 150000 });
  return fs.readFileSync(outputPath, 'utf8').trim();
}

async function main() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-demo-'));
  const token = randomBytes(24).toString('hex');
  let child;
  let closed;

  try {
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q');
    const nonce = randomBytes(4).toString('hex');
    const source = { route: 'P17', payload: randomBytes(4).toString('hex') };
    const packet = {
      goal: 'Confirm the routing check.',
      decisions: 'Use the current dispatch fixture.',
      source: 'dispatch.json',
      evidence: 'Sender verified that the fixture contains route and payload fields.',
      next_check: 'Read dispatch.json and report both values with the run nonce.',
    };
    const packetPath = 'fleet/handoffs/dispatch.json';
    fs.mkdirSync(path.join(repo, 'fleet/handoffs'), { recursive: true });
    fs.writeFileSync(path.join(repo, packetPath), JSON.stringify(packet, null, 2) + '\n');
    fs.writeFileSync(path.join(repo, packet.source), JSON.stringify(source) + '\n');
    git('add', '--', packetPath, packet.source);
    git('-c', 'user.name=Fleet Demo', '-c', 'user.email=demo@example.invalid',
      '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/no-hooks', 'commit', '-qm', 'Pin demo handoff');
    const ref = git('rev-parse', 'HEAD') + ':' + packetPath;

    child = spawn(process.execPath, [server], {
      env: { ...process.env, FLEET_BUS_HOST: '127.0.0.1', PORT: '0', FLEET_BUS_TOKEN: token },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    closed = once(child, 'close');
    closed.catch(() => {});
    const port = await Promise.race([serverPort(child), closed.then(() => { throw new Error('demo server exited'); })]);
    const cli = async (machine, ...args) => (await run(process.execPath, [client, ...args], {
      cwd: repo, env: { ...process.env, FLEET_MACHINE_NAME: machine,
        FLEET_BUS_URL: 'http://127.0.0.1:' + port, FLEET_BUS_TOKEN: token },
      timeout: 10000,
    })).stdout.trim();
    const readReceipts = async id => JSON.parse(await cli('sender', 'receipts', '--id', id));
    const ack = (session, body) => cli('receiver', 'ack', '--id', id, '--session', session, '--body', body);

    const sent = await cli('sender', 'send', '--to', 'receiver', '--to-session', 'review',
      '--session', 'dispatch', '--handoff', ref);
    const id = sent.match(/^#(\d+)/)[1];
    console.log('SEND    ' + sent);
    assert.equal((await readReceipts(id)).status, 'queued');
    await assert.rejects(ack('review', 'too early'), /not been delivered/);

    const [message] = JSON.parse(await cli('receiver', 'poll', '--session', 'review'));
    assert.equal(message.id, Number(id));
    const delivery = await readReceipts(id);
    assert.equal(delivery.status, 'delivered');
    assert.equal(delivery.acknowledged_at, null);
    console.log('RECEIVE receiver/review | delivered, awaiting acknowledgment');
    const backlog = JSON.parse(await cli('receiver', 'inbox', '--session', 'review'));
    assert.equal(backlog[0].id, Number(id));
    await assert.rejects(ack('other', 'wrong session'), /must come from the addressed session/);

    const envelope = parseEnvelope(message.body);
    assert.equal(envelope.ref, ref);
    const open = digest => cli('receiver', 'handoff-show', envelope.ref, '--sha256', digest);
    await assert.rejects(open('0'.repeat(64)), /SHA-256 mismatch/);
    const verified = JSON.parse(await open(envelope.sha256));
    console.log('CONTEXT ' + envelope.ref);
    console.log('VERIFY  sha256=' + envelope.sha256);

    const proof = await receiverProof(repo, verified, nonce);
    assert.equal(proof, ['ACK', nonce, source.route, source.payload].join(' '));
    console.log('PROOF   ' + (useCodex ? 'Codex' : 'scripted receiver') + ' returned ' + proof);
    const receipt = JSON.parse(await ack('review', proof));
    assert.deepEqual(JSON.parse(await ack('review', 'retry')), receipt);
    assert.deepEqual(await readReceipts(id), receipt);
    assert.equal(receipt.status, 'acknowledged');
    assert.equal(receipt.ack_body, proof);
    assert.deepEqual(JSON.parse(await cli('receiver', 'inbox', '--session', 'review')), []);
    console.log('RECEIPT ' + JSON.stringify(receipt));
  } finally {
    if (child) {
      child.kill();
      await closed.catch(() => {});
    }
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

if (process.argv.length > 3 || (process.argv[2] && !useCodex)) {
  console.error('Usage: node scripts/demo-handoff.js [--codex]');
  process.exitCode = 1;
} else {
  main().catch(error => {
    console.error('Demo failed: ' + (useCodex && error.cmd?.startsWith('codex ')
      ? 'Codex did not return a response. Check that the current Codex CLI is installed and signed in.'
      : error.message));
    process.exitCode = 1;
  });
}
