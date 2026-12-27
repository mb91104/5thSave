#!/usr/bin/env node
// Remove throwaway users created by the smoke suites.
// Usage: node scripts/cleanup-test-users.js <email-prefix>
// Uses the same DATABASE_URL / POSTGRES_URL as the backend and the backend's
// pg dependency, so the test scripts do not require the psql CLI.
const path = require('path');
const net = require('net');
// Match backend/db.js: 250 ms per-address is too short for remote Neon hosts.
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
  net.setDefaultAutoSelectFamilyAttemptTimeout(3000);
}

let Pool;
try {
  ({ Pool } = require('pg'));
} catch {
  // npm workspaces may keep backend deps in backend/node_modules instead of
  // hoisting them to the repo root.
  ({ Pool } = require(path.join(__dirname, '..', 'backend', 'node_modules', 'pg')));
}

const tag = process.argv[2];
const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL;
if (!tag || !connectionString) process.exit(0);

const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
pool.query('DELETE FROM users WHERE email LIKE $1', [`${tag}%`])
  .catch(() => {})
  .finally(() => pool.end().catch(() => {}));
