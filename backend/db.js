const { Pool } = require('pg');
const net = require('net');
const path = require('path');
// Neon CLI (`neon init`, `neon checkout`) writes the active branch's
// DATABASE_URL to the repo-root .env.local. Load that first so the backend
// follows Neon branch switches; backend/.env remains the fallback for plain
// local development.
require('dotenv').config({ path: path.join(__dirname, '..', '.env.local'), quiet: true });
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

// Node's Happy Eyeballs gives each address only 250 ms by default. Neon's
// pooler is often >250 ms away (e.g. from India to us-east-1), so every IPv4
// attempt was aborted as ETIMEDOUT before it could complete. Allow 3 s per
// address; it still fails over to the next address/IP family.
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
  net.setDefaultAutoSelectFamilyAttemptTimeout(3000);
}

const config = {
  // POSTGRES_URL is the name used by Vercel's Postgres integration.
  connectionString: process.env.DATABASE_URL || process.env.POSTGRES_URL,
  // Serverless platforms can spin up many instances; keep each pool small and
  // use your provider's pooled connection string (Neon/Supabase pooler).
  max: Number(process.env.PG_POOL_MAX || 5),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
};

// Most managed providers ship valid certificates and need no extra flags.
// Enable this only when the provider uses a self-signed certificate.
if (process.env.DATABASE_SSL === 'true') {
  config.ssl = { rejectUnauthorized: false };
}

const pool = new Pool(config);
// An idle client error (e.g. provider dropped the connection) is emitted on
// the pool; without a listener Node treats it as an unhandled 'error' event.
pool.on('error', (err) => {
  console.error('PostgreSQL pool error:', err.message);
});

module.exports = {
  query: (text, params) => pool.query(text, params),
  getClient: () => pool.connect(),
  close: () => pool.end(),
};
