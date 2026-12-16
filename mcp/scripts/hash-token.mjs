#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';

const ROLES = new Set(['readonly', 'safewrite', 'all']);

function usage() {
  console.error(
    'Usage: node scripts/hash-token.mjs --id <id> --role <readonly|safewrite|all> '
    + '[--token <token>] [--expires-at <ISO-8601>]',
  );
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--help' || key === '-h') {
      usage();
      process.exit(0);
    }
    if (!['--id', '--role', '--token', '--expires-at'].includes(key)) {
      throw new Error(`unknown argument: ${key}`);
    }
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`missing value for ${key}`);
    args[key.slice(2)] = value;
    i += 1;
  }
  return args;
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  usage();
  process.exit(2);
}

if (!args.id || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(args.id)) {
  console.error('--id is required and must contain 1-64 letters, digits, dot, underscore, or hyphen');
  process.exit(2);
}
if (!args.role || !ROLES.has(args.role)) {
  console.error('--role must be one of readonly, safewrite, all');
  process.exit(2);
}
if (args['expires-at'] !== undefined && !Number.isFinite(Date.parse(args['expires-at']))) {
  console.error('--expires-at must be a valid ISO-8601 date');
  process.exit(2);
}

const token = args.token ?? randomBytes(32).toString('base64url');
const entry = {
  id: args.id,
  role: args.role,
  sha256: createHash('sha256').update(token, 'utf8').digest('hex'),
};
if (args['expires-at']) entry.expiresAt = args['expires-at'];

process.stdout.write(`${JSON.stringify({ token, entry }, null, 2)}\n`);
