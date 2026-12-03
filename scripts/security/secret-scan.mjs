#!/usr/bin/env node
/**
 * Secret scan over the whole git history (every commit, every branch) and the working tree.
 * Fails (exit 1) on provider key shapes, private keys and, when a local .env exists, any of its
 * secret values. Known public placeholders (dev keys, test fixtures) are allowed explicitly.
 * Usage: node scripts/security/secret-scan.mjs
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const PATTERNS = [
  ['Paystack secret key', /\bsk_(live|test)_[0-9a-f]{40}\b/],
  ['Paystack public key', /\bpk_(live|test)_[0-9a-f]{40}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['AWS access key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Private key', /-----BEGIN (RSA |EC |OPENSSH |)PRIVATE KEY-----/],
  ['Expo access token', /\bexpo_[A-Za-z0-9]{30,}\b/i],
  ['Slack/GitHub token', /\b(xox[baprs]-[0-9A-Za-z-]{10,}|gh[pousr]_[A-Za-z0-9]{36,})\b/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}\b/],
];
// Public values that look like secrets on purpose (documented dev key, test fixtures).
const ALLOW = [/ZGV2LW9ubHktZGF0YS1rZXktMzItYnl0ZXMtbG9uZyE=/];

const envValues = [];
if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split('\n')) {
    const m = /^([A-Z_]*(SECRET|KEY|TOKEN|PASSWORD|PEPPER)[A-Z_]*)=(.{12,})$/.exec(line.trim());
    if (m && !ALLOW.some((a) => a.test(m[3])) && !/change-me|dev[-_]only/i.test(m[3])) envValues.push([m[1], m[3]]);
  }
}

const git = (args) => execFileSync('git', args, { maxBuffer: 1 << 30, encoding: 'utf8' });
const history = git(['log', '--all', '-p', '--no-color', '--format=COMMIT %H']);
const tree = git(['grep', '-I', '-n', '-e', '.', '--', '.', ':!pnpm-lock.yaml']);

const findings = [];
const scan = (text, where) => {
  let commit = 'working tree';
  for (const line of text.split('\n')) {
    if (line.startsWith('COMMIT ')) { commit = line.slice(7, 15); continue; }
    if (where === 'history' && !line.startsWith('+')) continue;
    if (ALLOW.some((a) => a.test(line))) continue;
    for (const [name, re] of PATTERNS) if (re.test(line)) findings.push(`${where} ${commit}: ${name}: ${line.slice(0, 80).replace(re, '«redacted»')}`);
    for (const [name, value] of envValues) if (line.includes(value)) findings.push(`${where} ${commit}: value of ${name} from .env`);
  }
};
scan(history, 'history');
scan(tree, 'tree');

const unique = [...new Set(findings)];
console.log(`secret scan: ${history.split('\nCOMMIT ').length} commits, working tree, ${PATTERNS.length} patterns, ${envValues.length} local .env values`);
if (unique.length) {
  console.log(unique.join('\n'));
  process.exit(1);
}
console.log('no secrets found');
