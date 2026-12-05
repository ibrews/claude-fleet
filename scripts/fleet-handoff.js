'use strict';

const { execFileSync } = require('child_process');
const { createHash } = require('crypto');
const { TextDecoder } = require('util');

const REF = /^(?:[a-f0-9]{40}|[a-f0-9]{64}):fleet\/handoffs\/[a-zA-Z0-9][a-zA-Z0-9_.-]*\.json$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_BYTES = 16 * 1024;
const FIELDS = ['goal', 'decisions', 'source', 'evidence', 'next_check'];
const PREFIX = 'Fleet handoff v1: ';

function readHandoff(ref, repo = '.') {
  if (!REF.test(ref)) throw new Error('use a full commit ID and fleet/handoffs/<name>.json');
  const commit = ref.split(':')[0];
  const args = ['--no-replace-objects', '-C', repo];
  const git = (command, ...values) => execFileSync('git', [...args, command, ...values], {
    maxBuffer: MAX_BYTES + 1,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

  let bytes;
  try {
    if (git('rev-parse', '--verify', commit + '^{commit}').toString().trim() !== commit) {
      throw new Error('not an exact commit');
    }
    if (Number(git('cat-file', '-s', ref)) > MAX_BYTES) {
      throw new Error('size limit');
    }
    bytes = git('cat-file', 'blob', ref);
  } catch (e) {
    if (e.message === 'size limit') throw new Error('handoff exceeds 16 KiB');
    throw new Error('handoff not available at that commit; check the ref and fetch the commit');
  }

  let packet;
  try {
    packet = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('handoff must be UTF-8 JSON');
  }
  if (!packet || Array.isArray(packet) || !FIELDS.every(field =>
    typeof packet[field] === 'string' && packet[field].trim())) {
    throw new Error('handoff requires nonempty strings for ' + FIELDS.join(', '));
  }
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function makeEnvelope(ref, repo) {
  const { sha256 } = readHandoff(ref, repo);
  return PREFIX + ref + ' sha256=' + sha256;
}

function verifyHandoff(ref, repo, expected) {
  if (!SHA256.test(expected)) throw new Error('provide a 64-character lowercase --sha256');
  const { bytes, sha256 } = readHandoff(ref, repo);
  if (sha256 !== expected) throw new Error('handoff SHA-256 mismatch');
  return bytes;
}

function parseEnvelope(body) {
  if (!body.startsWith(PREFIX)) return null;
  const [ref, sha256, ...extra] = body.slice(PREFIX.length).split(' sha256=');
  if (!REF.test(ref) || !SHA256.test(sha256) || extra.length) {
    throw new Error('invalid Fleet handoff envelope');
  }
  return { ref, sha256 };
}

module.exports = { makeEnvelope, parseEnvelope, verifyHandoff };
