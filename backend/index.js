const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const { rateLimit } = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');
const db = require('./db');
// Pin to backend/.env regardless of the working directory the server is started from.
// (A second .env at the repo root has a different JWT_SECRET — loading that by
// accident invalidates every issued token.)
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

// Never call process.exit() at import time. On Vercel that kills the function
// before Express starts and every route returns an opaque
// FUNCTION_INVOCATION_FAILED instead of a message we can act on. Report config
// problems loudly, then let /health and the affected routes explain them.
const missingConfig = () => {
  const missing = [];
  if (!process.env.JWT_SECRET) missing.push('JWT_SECRET');
  if (!process.env.DATABASE_URL && !process.env.POSTGRES_URL) missing.push('DATABASE_URL');
  return missing;
};

if (missingConfig().length) {
  console.error(
    `CONFIG ERROR: ${missingConfig().join(', ')} not set. ` +
    'Auth/database routes will fail until these are defined in the environment ' +
    '(on Vercel: Project → Settings → Environment Variables, then redeploy).'
  );
} else {
  console.log(`5thSave backend loaded (node ${process.version}, config present).`);
}

// Surface crashes in the platform logs instead of losing them.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
});

const app = express();
// Vercel terminates TLS in front of the function; trust it so secure cookies
// and protocol detection work.
app.set('trust proxy', 1);
// Don't advertise the framework in response headers.
app.disable('x-powered-by');
// Basic security headers for API responses (the frontend gets the same set plus
// a Content-Security-Policy from vercel.json).
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// On Vercel the backend service receives the original /api/* path (see
// vercel.json). Locally it runs at the root, so strip the prefix when present.
app.use((req, _res, next) => {
  if (req.url === '/api' || req.url.startsWith('/api/')) {
    req.url = req.url.slice(4) || '/';
  }
  next();
});

// Same-origin deployments (the default on Vercel) do not need CORS. Set
// CORS_ORIGIN to a comma-separated list when the frontend lives elsewhere.
// credentials must be enabled for cookie-based sessions, and wildcard origins
// are not allowed with credentials, so the list has to be explicit.
const corsOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
if (corsOrigins.length) {
  app.use(cors({ origin: corsOrigins, credentials: true }));
}
app.use(express.json());
app.use(cookieParser());
// Express 5 leaves req.body undefined when no parser matched (no body or a
// non-JSON Content-Type). Default it so route validation returns 400 rather
// than throwing a TypeError and turning into a 500.
app.use((req, _res, next) => {
  if (req.body === undefined || req.body === null) req.body = {};
  next();
});

// Deployment health check (uptime monitors / smoke tests). Returns 503 with the
// missing configuration keys so a broken deploy explains itself.
app.get('/health', async (_req, res) => {
  const missing = missingConfig();
  let database = 'down';
  try {
    await db.query('SELECT 1');
    database = 'up';
  } catch (err) {
    // Log the real error server-side; don't expose connection details publicly.
    console.error('Health check DB error:', err.message);
  }
  const ok = missing.length === 0 && database === 'up';
  res.status(ok ? 200 : 503).json({
    status: ok ? 'ok' : 'error',
    database,
    config: {
      jwtSecret: Boolean(process.env.JWT_SECRET),
      databaseUrl: Boolean(process.env.DATABASE_URL || process.env.POSTGRES_URL),
    },
    ...(missing.length ? { missing } : {}),
    uptime: Math.round(process.uptime()),
  });
});

// --- Session helpers ---
// The JWT lives in an httpOnly cookie so browser JavaScript (and any XSS that
// reaches it) cannot read it. Requests from non-browser clients can still send
// `Authorization: Bearer <token>`.
const SESSION_COOKIE = 'fifthsave_session';
const SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const sessionCookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: '/',
});

const setSessionCookie = (res, token) => {
  res.cookie(SESSION_COOKIE, token, { ...sessionCookieOptions(), maxAge: SESSION_MAX_AGE_MS });
};

const clearSessionCookie = (res) => {
  res.clearCookie(SESSION_COOKIE, sessionCookieOptions());
};

const signSessionToken = (user) => jwt.sign(
  { id: user.id, username: user.username },
  process.env.JWT_SECRET,
  { expiresIn: '24h', algorithm: 'HS256' }
);

const readSessionToken = (req) => {
  const authHeader = req.headers['authorization'];
  const match = typeof authHeader === 'string' ? authHeader.match(/^Bearer\s+(.+)$/i) : null;
  return req.cookies?.[SESSION_COOKIE] || match?.[1] || null;
};

// Middleware to verify the session cookie (or a Bearer token for API clients)
const authenticateToken = (req, res, next) => {
  const token = readSessionToken(req);

  if (!token) return res.status(401).json({ error: 'Not signed in. Please sign in again.' });
  if (!process.env.JWT_SECRET) {
    return res.status(503).json({ error: 'Server is missing JWT_SECRET. Sign-in is unavailable until it is configured.' });
  }

  jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] }, (err, user) => {
    if (err || !user || !Number.isInteger(user.id) || user.id <= 0) {
      return res.status(401).json({ error: 'Session expired. Please sign out and sign in again.' });
    }
    req.user = user;
    next();
  });
};

// Login/register are the only unauthenticated write routes, so rate limit them.
// On serverless this is per-instance (best effort), but it still stops runaway
// credential stuffing from a single warm instance.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Wait a few minutes and try again.' },
});

const requireAuthConfig = (res) => {
  if (process.env.JWT_SECRET) return true;
  res.status(503).json({
    error: 'Server is missing JWT_SECRET. Set it in the environment and redeploy.',
  });
  return false;
};

// Errors that mean the database itself is unreachable or not initialised,
// rather than the user's input being wrong.
const DB_SETUP_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH',
  '3D000', // database does not exist
  '42P01', // relation/table does not exist (schema not applied)
  '28000', '28P01', // authentication failed
  '57P03', // cannot connect now
]);
const isDbSetupError = (err) => DB_SETUP_ERROR_CODES.has(err?.code);
const sendDbUnavailable = (res) => res.status(503).json({
  error: 'Database is unavailable. Check that PostgreSQL is running, DATABASE_URL is correct, and run "npm run db:init".',
});

// --- Auth Routes ---

// Normalize emails so "User@Example.com " and "user@example.com" are the same account.
const str = (value) => (typeof value === 'string' ? value : '');
const normalizeEmail = (email) => str(email).trim().toLowerCase();
const isValidEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
// Used when an email is not found so login takes the same time whether or not
// the account exists (prevents account enumeration via response timing).
const DUMMY_PASSWORD_HASH = '$2b$10$Ff2SWfAm6V6un9ayR2g11eYRo/.78./040wl9M/dHoo84G0svrhzu';

app.get('/auth/me', authenticateToken, async (req, res) => {
  try {
    const result = await db.query('SELECT id, username, email FROM users WHERE id = $1', [req.user.id]);
    if (result.rows.length === 0) return res.status(401).json({ error: 'Session expired. Please sign out and sign in again.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Session lookup failed:', err);
    if (isDbSetupError(err)) return sendDbUnavailable(res);
    res.status(500).json({ error: 'Could not load your account right now. Please try again.' });
  }
});

app.post('/auth/register', authLimiter, async (req, res) => {
  if (!requireAuthConfig(res)) return;
  const username = str(req.body.username).trim();
  const email = normalizeEmail(req.body.email);
  const password = req.body.password;
  if (!username || !email || typeof password !== 'string' || !password) {
    return res.status(400).json({ error: 'Username, email and password are required' });
  }
  if (username.length > 50) {
    return res.status(400).json({ error: 'Username must be 50 characters or fewer' });
  }
  if (/[\u0000-\u001f\u007f]/.test(username)) {
    return res.status(400).json({ error: 'Username contains invalid characters' });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Enter a valid email address' });
  }
  if (email.length > 100) {
    return res.status(400).json({ error: 'Email must be 100 characters or fewer' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }
  if (Buffer.byteLength(password, 'utf8') > 72) {
    return res.status(400).json({ error: 'Password is too long (max 72 bytes)' });
  }
  try {
    // Prevent usernames/emails that differ only by letter case (leaderboard
    // identity spoofing). Emails are normalized above; usernames are not.
    const existing = await db.query(
      'SELECT 1 FROM users WHERE LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($2) LIMIT 1',
      [email, username]
    );
    if (existing.rows.length) {
      return res.status(409).json({ error: 'Username or email is already taken' });
    }
    const hashedPassword = await bcrypt.hash(password, 10);
    const result = await db.query(
      'INSERT INTO users (username, email, password_hash) VALUES ($1, $2, $3) RETURNING id, username',
      [username, email, hashedPassword]
    );
    const user = result.rows[0];
    // Registering signs you in, so the user does not have to type the
    // credentials again on the next screen.
    setSessionCookie(res, signSessionToken(user));
    res.status(201).json({ user });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Username or email is already taken' });
    }
    console.error('Register failed:', err);
    if (isDbSetupError(err)) return sendDbUnavailable(res);
    res.status(400).json({ error: 'Could not create the account. Please try again.' });
  }
});

app.post('/auth/login', authLimiter, async (req, res) => {
  if (!requireAuthConfig(res)) return;
  const email = normalizeEmail(req.body.email);
  const password = req.body.password;
  if (!email || typeof password !== 'string' || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }
  try {
    // LOWER() keeps older mixed-case accounts (e.g. Mb91104@Gmail.com) working.
    const result = await db.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [email]);
    const user = result.rows[0];
    // Always run bcrypt so missing accounts are not distinguishable by timing.
    const match = await bcrypt.compare(password, user?.password_hash || DUMMY_PASSWORD_HASH);
    if (!user || !match) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    setSessionCookie(res, signSessionToken(user));
    res.json({ user: { id: user.id, username: user.username } });
  } catch (err) {
    console.error('Login failed:', err);
    if (isDbSetupError(err)) return sendDbUnavailable(res);
    res.status(500).json({ error: 'Could not sign in right now. Please try again.' });
  }
});

app.post('/auth/logout', (_req, res) => {
  clearSessionCookie(res);
  res.json({ message: 'Signed out.' });
});

// --- Cart Routes ---
app.post('/cart', authenticateToken, async (req, res) => {
  const productId = Number(req.body.productId);
  const quantity = req.body.quantity === undefined ? 1 : Number(req.body.quantity);
  if (!Number.isInteger(productId) || productId <= 0) {
    return res.status(400).json({ error: 'Valid productId is required' });
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
    return res.status(400).json({ error: 'Quantity must be between 1 and 99' });
  }
  try {
    const product = await db.query('SELECT id FROM products WHERE id = $1', [productId]);
    if (product.rows.length === 0) return res.status(404).json({ error: 'Product not found' });

    const result = await db.query(
      `INSERT INTO cart_items (user_id, product_id, quantity) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, product_id) DO UPDATE
       SET quantity = LEAST(99, cart_items.quantity + EXCLUDED.quantity)
       RETURNING *`,
      [req.user.id, productId, quantity]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('Add to cart failed:', err);
    res.status(400).json({ error: 'Could not add the item to your cart. Please try again.' });
  }
});

app.get('/cart', authenticateToken, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT ci.id, ci.quantity, p.id AS product_id, p.name, p.price
       FROM cart_items ci JOIN products p ON ci.product_id = p.id
       WHERE ci.user_id = $1 ORDER BY ci.id`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Load cart failed:', err);
    res.status(500).json({ error: 'Could not load your cart. Please try again.' });
  }
});

app.delete('/cart/:id', authenticateToken, async (req, res) => {
  try {
    const result = await db.query(
      'DELETE FROM cart_items WHERE id = $1 AND user_id = $2 RETURNING id',
      [req.params.id, req.user.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Cart item not found' });
    res.json({ message: 'Item removed from cart' });
  } catch (err) {
    console.error('Remove cart item failed:', err);
    res.status(500).json({ error: 'Could not remove the item. Please try again.' });
  }
});

app.post('/shop/checkout', authenticateToken, async (req, res) => {
  const goalId = Number(req.body.goalId);
  if (!Number.isInteger(goalId) || goalId <= 0) {
    return res.status(400).json({ error: 'Valid goalId is required for checkout' });
  }

  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    // Goal must exist and belong to the buyer. FOR UPDATE locks the goal row so
    // concurrent checkouts/end/skip requests for it serialize.
    const goalRes = await client.query(
      'SELECT id, status FROM savings_goals WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [goalId, req.user.id]
    );
    if (goalRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Goal not found or not yours' });
    }
    if (goalRes.rows[0].status !== 'active') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Goal is already completed — create a new goal to keep shopping.' });
    }

    // 1. Get cart items (lock them so a double-submit cannot buy twice)
    const cartRes = await client.query(
      'SELECT ci.id, ci.product_id, ci.quantity, p.price, p.name FROM cart_items ci JOIN products p ON ci.product_id = p.id WHERE ci.user_id = $1 ORDER BY ci.id FOR UPDATE OF ci',
      [req.user.id]
    );
    const items = cartRes.rows;
    if (items.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Cart is empty' });
    }

    let totalOrderAmount = 0;
    for (const item of items) {
      totalOrderAmount += Number(item.price) * item.quantity;
    }

    // 2. Create Order
    const orderRes = await client.query(
      'INSERT INTO orders (user_id, goal_id, total_amount) VALUES ($1, $2, $3) RETURNING id',
      [req.user.id, goalId, totalOrderAmount]
    );
    const orderId = orderRes.rows[0].id;

    // 3. Move items to order_items and add to transaction_ledger
    for (const item of items) {
      await client.query(
        'INSERT INTO order_items (order_id, product_id, price_at_purchase, quantity) VALUES ($1, $2, $3, $4)',
        [orderId, item.product_id, item.price, item.quantity]
      );

      await client.query(
        'INSERT INTO transaction_ledger (goal_id, amount, transaction_type, description) VALUES ($1, $2, $3, $4)',
        [goalId, -(Number(item.price) * item.quantity), 'spend', `Bought ${item.name} x${item.quantity}`]
      );
    }

    // 4. Clear Cart
    await client.query('DELETE FROM cart_items WHERE user_id = $1', [req.user.id]);

    await client.query('COMMIT');

    // 5. AUTOMATIC TIME SKIP (+1 day) with window-expiry check:
    // if the window elapsed, the goal auto-completes and pays rewards.
    // The order is already committed at this point, so a clock/reward error
    // must not turn a successful purchase into a 500 response.
    let expiry = { expired: false };
    try {
      expiry = await advanceClock(req.user.id, goalId, 1);
    } catch (clockErr) {
      console.error('Post-checkout clock advance failed:', clockErr);
    }

    res.status(201).json({
      message: 'Checkout successful!',
      orderId,
      totalAmount: totalOrderAmount,
      receipt: items.map((it) => ({ ...it, price: Number(it.price) })),
      goal_expired: expiry.expired,
      expiry_rewards: expiry.rewards || [],
      expiry_saver: expiry.saver_score ?? null,
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    console.error('Checkout failed:', err);
    res.status(500).json({ error: 'Checkout failed. Nothing was charged — please try again.' });
  } finally {
    client.release();
  }
});

// Order history for the Report page: every bought item with its category.
app.get('/orders', authenticateToken, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT o.id AS order_id, o.goal_id, o.total_amount, o.order_date,
              oi.quantity, oi.price_at_purchase,
              p.name AS product_name, p.category
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.id
       JOIN products p ON p.id = oi.product_id
       WHERE o.user_id = $1
       ORDER BY o.order_date DESC, o.id DESC`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Load orders failed:', err);
    res.status(500).json({ error: 'Could not load your orders. Please try again.' });
  }
});

app.post('/goals/:id/end', authenticateToken, async (req, res) => {
  const goalId = Number(req.params.id);
  if (!Number.isInteger(goalId) || goalId <= 0) {
    return res.status(400).json({ error: 'Valid goal id is required' });
  }
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const goalCheck = await client.query(
      'SELECT id, status FROM savings_goals WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [goalId, req.user.id]
    );
    if (goalCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Goal not found or not yours' });
    }
    if (goalCheck.rows[0].status !== 'active') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Goal is already finished — its rewards were already decided.' });
    }

    const result = await client.query(
      "UPDATE savings_goals SET status = 'completed' WHERE id = $1 RETURNING *",
      [goalId]
    );
    const goal = result.rows[0];
    const { granted, saverScore, totalSpent } = await checkAndAwardRewards(req.user.id, goalId, client);
    await client.query('COMMIT');
    res.json({
      message: 'Goal ended successfully!',
      goal,
      saver_score: saverScore,
      total_spent: totalSpent,
      rewards: granted,
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    console.error('End goal failed:', err);
    res.status(500).json({ error: 'Could not finish the goal. Please try again.' });
  } finally {
    client.release();
  }
});

// --- Goal Routes ---


// Savings-based rewards: granted ONLY when a goal is completed — never for spending.
// saver_score = (limit - spent) / limit * 100, clamped at 0.
// Finishing with savings above a checkpoint earns its voucher.
// Returns the newly granted reward rows.
async function checkAndAwardRewards(userId, goalId, client = db) {
  const rewardMap = {
    25: 'Flipkart Voucher',
    50: 'Amazon Giftcard',
    75: 'Makemytrip Voucher',
    100: 'Ultimate Saver Reward'
  };
  const checkpoints = [25, 50, 75, 100];
  const granted = [];
  let saverScore = 0, totalSpent = 0, limit = 0;

  const goalRes = await client.query('SELECT amount_limit FROM savings_goals WHERE id = $1', [goalId]);
  if (goalRes.rows.length === 0) return { granted, saverScore, totalSpent, limit };
  limit = parseFloat(goalRes.rows[0].amount_limit);
  if (!limit || limit <= 0) return { granted, saverScore, totalSpent, limit };

  const spendingRes = await client.query(
    // Net outflow: spends are negative, refunds/positive adjustments offset them.
    // (Summing only negative rows would silently ignore refunds.)
    'SELECT COALESCE(-SUM(amount), 0) AS spent FROM transaction_ledger WHERE goal_id = $1',
    [goalId]
  );
  totalSpent = Math.max(0, parseFloat(spendingRes.rows[0].spent || 0));
  saverScore = Math.max(0, ((limit - totalSpent) / limit) * 100);

  for (const cp of checkpoints) {
    if (saverScore >= cp) {
      // The unique index on (user_id, goal_id, checkpoint_percentage) makes
      // this idempotent even if two completion requests race.
      const ins = await client.query(
        `INSERT INTO rewards (user_id, goal_id, checkpoint_percentage, reward_item)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [userId, goalId, cp, rewardMap[cp]]
      );
      if (ins.rows.length) granted.push(ins.rows[0]);
    }
  }
  return { granted, saverScore: Math.round(saverScore * 100) / 100, totalSpent, limit };
}

// Advance a goal's clock; if the savings window has elapsed
// (start_date reached end_date), auto-complete the goal and grant
// savings rewards. Returns expiry info for the response.
async function advanceClock(userId, goalId, days) {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const cur = await client.query(
      'SELECT start_date, end_date, status FROM savings_goals WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [goalId, userId]
    );
    if (!cur.rows.length) {
      await client.query('ROLLBACK');
      return { expired: false, frozen: true };
    }
    const { status } = cur.rows[0];
    if (status !== 'active') {
      await client.query('ROLLBACK');
      return { expired: false, frozen: true };
    }
    // Never move start_date to or past end_date: the schema enforces
    // end_date > start_date, and a skip that reaches the end of the window
    // should complete the goal instead of shifting dates beyond it.
    const updated = await client.query(
      `UPDATE savings_goals
       SET start_date = CASE
             WHEN start_date + $1::double precision * INTERVAL '1 day' < end_date
               THEN start_date + $1::double precision * INTERVAL '1 day'
             ELSE start_date
           END,
           status = CASE
             WHEN start_date + $1::double precision * INTERVAL '1 day' >= end_date THEN 'completed'
             ELSE status
           END
       WHERE id = $2 AND user_id = $3
       RETURNING start_date, end_date, status`,
      [days, goalId, userId]
    );
    if (updated.rows[0].status !== 'completed') {
      await client.query('COMMIT');
      return { expired: false };
    }
    const { granted, saverScore, totalSpent } = await checkAndAwardRewards(userId, goalId, client);
    await client.query('COMMIT');
    return { expired: true, rewards: granted, saver_score: saverScore, total_spent: totalSpent };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    throw err;
  } finally {
    client.release();
  }
}

app.post('/goals', authenticateToken, async (req, res) => {
  const { amount_limit, start_date, end_date } = req.body;
  const amount = Number(amount_limit);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'amount_limit must be a number greater than 0' });
  }
  const start = new Date(start_date);
  const end = new Date(end_date);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    return res.status(400).json({ error: 'start_date and end_date must be valid dates' });
  }
  if (start >= end) {
    return res.status(400).json({ error: 'start_date must be before end_date' });
  }
  try {
    const result = await db.query(
      'INSERT INTO savings_goals (user_id, amount_limit, start_date, end_date) VALUES ($1, $2, $3, $4) RETURNING *',
      [req.user.id, amount, start.toISOString(), end.toISOString()]
    );
    res.status(201).json({ ...result.rows[0], total_spent: 0, tx_count: 0 });
  } catch (err) {
    console.error('Create goal failed:', err);
    res.status(400).json({ error: 'Could not create the goal. Check the limit and dates and try again.' });
  }
});

app.get('/goals', authenticateToken, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT sg.*,
              GREATEST(0, -COALESCE(SUM(tl.amount), 0))::float AS total_spent,
              COUNT(tl.id)::int AS tx_count
       FROM savings_goals sg
       LEFT JOIN transaction_ledger tl ON tl.goal_id = sg.id
       WHERE sg.user_id = $1
       GROUP BY sg.id
       ORDER BY sg.id`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Load goals failed:', err);
    res.status(500).json({ error: 'Could not load your goals. Please try again.' });
  }
});

app.delete('/goals', authenticateToken, async (req, res) => {
  try {
    await db.query('DELETE FROM savings_goals WHERE user_id = $1', [req.user.id]);
    res.json({ message: 'All goals cleared successfully!' });
  } catch (err) {
    console.error('Clear goals failed:', err);
    res.status(500).json({ error: 'Could not clear your goals. Please try again.' });
  }
});

// Delete ONE goal. Its ledger rows, orders and rewards cascade automatically.
app.delete('/goals/:id', authenticateToken, async (req, res) => {
  const goalId = Number(req.params.id);
  if (!Number.isInteger(goalId) || goalId <= 0) {
    return res.status(400).json({ error: 'Valid goal id is required' });
  }
  try {
    const result = await db.query(
      'DELETE FROM savings_goals WHERE id = $1 AND user_id = $2 RETURNING id',
      [goalId, req.user.id]
    );
    if (result.rows.length === 0) return res.status(403).json({ error: 'Goal not found or not yours' });
    res.json({ message: `Goal #${goalId} deleted.` });
  } catch (err) {
    console.error('Delete goal failed:', err);
    res.status(500).json({ error: 'Could not delete the goal. Please try again.' });
  }
});

// Clear the rewards earned on ONE goal (e.g. after finishing, start fresh
// without deleting the goal itself).
app.delete('/goals/:id/rewards', authenticateToken, async (req, res) => {
  const goalId = Number(req.params.id);
  if (!Number.isInteger(goalId) || goalId <= 0) {
    return res.status(400).json({ error: 'Valid goal id is required' });
  }
  try {
    const goalCheck = await db.query('SELECT id FROM savings_goals WHERE id = $1 AND user_id = $2', [goalId, req.user.id]);
    if (goalCheck.rows.length === 0) return res.status(403).json({ error: 'Goal not found or not yours' });
    const result = await db.query('DELETE FROM rewards WHERE goal_id = $1 AND user_id = $2', [goalId, req.user.id]);
    res.json({
      message: result.rowCount
        ? `Cleared ${result.rowCount} reward${result.rowCount === 1 ? '' : 's'} for goal #${goalId}.`
        : `No rewards to clear for goal #${goalId}.`,
      cleared: result.rowCount,
    });
  } catch (err) {
    console.error('Clear rewards failed:', err);
    res.status(500).json({ error: 'Could not clear the rewards. Please try again.' });
  }
});

app.get('/products', async (req, res) => {
  try {
    const rawCategory = req.query.category;
    const category = typeof rawCategory === 'string' ? rawCategory.trim() : '';
    if (category) {
      const result = await db.query(
        'SELECT * FROM products WHERE category = $1 ORDER BY id',
        [category]
      );
      return res.json(result.rows);
    }
    const result = await db.query('SELECT * FROM products ORDER BY id');
    res.json(result.rows);
  } catch (err) {
    console.error('Load products failed:', err);
    res.status(500).json({ error: 'Could not load products. Please try again.' });
  }
});

app.get('/products/categories', async (req, res) => {
  try {
    const result = await db.query(
      'SELECT category, COUNT(*)::int AS count FROM products GROUP BY category ORDER BY category'
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Load categories failed:', err);
    res.status(500).json({ error: 'Could not load categories. Please try again.' });
  }
});

app.post('/shop/buy', authenticateToken, async (req, res) => {
  const productId = Number(req.body.productId);
  const goalId = Number(req.body.goalId);
  if (!Number.isInteger(productId) || productId <= 0) {
    return res.status(400).json({ error: 'Valid productId is required' });
  }
  if (!Number.isInteger(goalId) || goalId <= 0) {
    return res.status(400).json({ error: 'Valid goalId is required' });
  }
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const goalCheck = await client.query(
      'SELECT id, status FROM savings_goals WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [goalId, req.user.id]
    );
    if (goalCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Goal not found or not yours' });
    }
    // Match checkout: once a goal is finished its reward outcome is final,
    // so it must not keep accepting spends.
    if (goalCheck.rows[0].status !== 'active') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Goal is already completed — create a new goal to keep shopping.' });
    }

    const productRes = await client.query('SELECT price, name FROM products WHERE id = $1', [productId]);
    if (productRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Product not found' });
    }

    const product = productRes.rows[0];
    const amount = -product.price;

    const result = await client.query(
      'INSERT INTO transaction_ledger (goal_id, amount, transaction_type, description) VALUES ($1, $2, $3, $4) RETURNING *',
      [goalId, amount, 'spend', `Bought ${product.name}`]
    );
    await client.query('COMMIT');

    // Match /shop/checkout: a purchase advances the goal clock by one day and
    // may auto-complete the goal if the window has elapsed. Errors here must
    // not turn an already-committed purchase into a failure.
    let expiry = { expired: false };
    try {
      expiry = await advanceClock(req.user.id, goalId, 1);
    } catch (clockErr) {
      console.error('Post-buy clock advance failed:', clockErr);
    }

    res.status(201).json({
      message: `Bought ${product.name}!`,
      transaction: result.rows[0],
      goal_expired: expiry.expired,
      expiry_rewards: expiry.rewards || [],
      expiry_saver: expiry.saver_score ?? null,
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    console.error('Direct buy failed:', err);
    res.status(500).json({ error: 'Could not complete the purchase. Please try again.' });
  } finally {
    client.release();
  }
});

app.post('/goals/:id/skip-time', authenticateToken, async (req, res) => {
  const goalId = Number(req.params.id);
  if (!Number.isInteger(goalId) || goalId <= 0) {
    return res.status(400).json({ error: 'Valid goal id is required' });
  }
  const { interval } = req.body;

  let days = 0;
  if (interval === 'day') days = 1;
  else if (interval === 'week') days = 7;
  else if (interval === 'month') days = 30;
  else return res.status(400).json({ error: 'Invalid interval. Use day, week or month.' });

  try {
    const goalCheck = await db.query('SELECT id, status FROM savings_goals WHERE id = $1 AND user_id = $2', [goalId, req.user.id]);
    if (goalCheck.rows.length === 0) return res.status(403).json({ error: 'Goal not found or not yours' });
    if (goalCheck.rows[0].status !== 'active') {
      return res.status(400).json({ error: 'Goal is already completed — its timeline is frozen.' });
    }

    const expiry = await advanceClock(req.user.id, goalId, days);
    if (expiry.frozen) {
      return res.status(400).json({ error: 'Goal is already completed — its timeline is frozen.' });
    }

    if (expiry.expired) {
      return res.json({
        message: 'Window closed — goal completed automatically!',
        expired: true,
        rewards: expiry.rewards,
        saver_score: expiry.saver_score,
        total_spent: expiry.total_spent,
      });
    }
    res.json({ message: `${interval} skipped successfully!`, expired: false });
  } catch (err) {
    console.error('Skip time failed:', err);
    res.status(500).json({ error: 'Could not move time forward. Please try again.' });
  }
});

// --- Ledger & Reward Routes ---

app.post('/transactions', authenticateToken, async (req, res) => {
  const { goal_id, amount, transaction_type, description } = req.body;
  const goalId = Number(goal_id);
  const value = Number(amount);
  if (!Number.isInteger(goalId) || goalId <= 0) {
    return res.status(400).json({ error: 'Valid goal_id is required' });
  }
  if (!Number.isFinite(value)) {
    return res.status(400).json({ error: 'Valid amount is required' });
  }
  if (!['spend', 'refund', 'adjustment'].includes(transaction_type)) {
    return res.status(400).json({ error: 'transaction_type must be spend, refund or adjustment' });
  }
  // Sign must match the type, otherwise net saver math silently misbehaves
  // (e.g. a positive "spend" would act as a refund).
  if (value === 0) {
    return res.status(400).json({ error: 'Amount must not be zero' });
  }
  if (transaction_type === 'spend' && value > 0) {
    return res.status(400).json({ error: 'Spend amounts must be negative' });
  }
  if (transaction_type === 'refund' && value < 0) {
    return res.status(400).json({ error: 'Refund amounts must be positive' });
  }
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const goalCheck = await client.query(
      'SELECT id, status FROM savings_goals WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [goalId, req.user.id]
    );
    if (goalCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Goal not found or not yours' });
    }
    // A completed goal's ledger is final: rewards and leaderboard scores were
    // decided at completion, so no later entries may rewrite the outcome.
    if (goalCheck.rows[0].status !== 'active') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Goal is already completed — its ledger is frozen.' });
    }
    // Refunds/positive adjustments cannot create money out of thin air: they
    // may only undo spending already recorded on this goal.
    if (value > 0) {
      const ledgerRes = await client.query(
        'SELECT COALESCE(SUM(amount), 0)::float AS net FROM transaction_ledger WHERE goal_id = $1',
        [goalId]
      );
      const net = Number(ledgerRes.rows[0].net) || 0;
      if (net + value > 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Refund exceeds recorded spending for this goal.' });
      }
    }
    const result = await client.query(
      'INSERT INTO transaction_ledger (goal_id, amount, transaction_type, description) VALUES ($1, $2, $3, $4) RETURNING *',
      [goalId, value, transaction_type, description || null]
    );
    await client.query('COMMIT');
    res.status(201).json(result.rows[0]);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    console.error('Create transaction failed:', err);
    res.status(400).json({ error: 'Could not record the transaction. Please try again.' });
  } finally {
    client.release();
  }
});

app.get('/rewards', authenticateToken, async (req, res) => {
  try {
    const result = await db.query('SELECT * FROM rewards WHERE user_id = $1 ORDER BY earned_at', [req.user.id]);
    res.json(result.rows);
  } catch (err) {
    console.error('Load rewards failed:', err);
    res.status(500).json({ error: 'Could not load your rewards. Please try again.' });
  }
});

// --- Circle & Leaderboard Routes ---

app.get('/circles', authenticateToken, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT pc.id, pc.circle_name, pc.created_at, pc.created_by,
              (pc.created_by = $1) AS is_creator,
              (SELECT COUNT(*)::int FROM circle_members cm2 WHERE cm2.circle_id = pc.id) AS member_count
       FROM peer_circles pc JOIN circle_members cm ON pc.id = cm.circle_id WHERE cm.user_id = $1 ORDER BY pc.id`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Load circles failed:', err);
    res.status(500).json({ error: 'Could not load your circles. Please try again.' });
  }
});

app.post('/circles', authenticateToken, async (req, res) => {
  const circle_name = str(req.body.circle_name).trim();
  if (!circle_name) {
    return res.status(400).json({ error: 'Circle name is required' });
  }
  if (circle_name.length > 100) {
    return res.status(400).json({ error: 'Circle name is too long (max 100 characters)' });
  }
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      'INSERT INTO peer_circles (circle_name, created_by) VALUES ($1, $2) RETURNING *',
      [circle_name, req.user.id]
    );
    const circle = result.rows[0];
    await client.query(
      'INSERT INTO circle_members (circle_id, user_id) VALUES ($1, $2)',
      [circle.id, req.user.id]
    );
    await client.query('COMMIT');
    res.status(201).json(circle);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    console.error('Create circle failed:', err);
    res.status(400).json({ error: 'Could not create the circle. Please try again.' });
  } finally {
    client.release();
  }
});

// NOTE: There is deliberately no join-by-circle-id route. Circles are private
// and can only be joined through a valid invite token (/circles/join-invite).

// Leave a circle. If you were the last member the circle (and its
// invites) is removed; if you were the creator, creator passes to the
// longest-standing remaining member.
app.delete('/circles/:id/leave', authenticateToken, async (req, res) => {
  const circleId = Number(req.params.id);
  if (!Number.isInteger(circleId) || circleId <= 0) {
    return res.status(400).json({ error: 'Valid circle id is required' });
  }
  try {
    const del = await db.query(
      'DELETE FROM circle_members WHERE circle_id = $1 AND user_id = $2 RETURNING user_id',
      [circleId, req.user.id]
    );
    if (del.rows.length === 0) return res.status(404).json({ error: 'You are not a member of this circle' });

    const remaining = await db.query(
      'SELECT user_id FROM circle_members WHERE circle_id = $1 ORDER BY joined_at LIMIT 1',
      [circleId]
    );
    if (remaining.rows.length === 0) {
      await db.query('DELETE FROM peer_circles WHERE id = $1', [circleId]);
      return res.json({ message: 'Left circle. No members remained, so the circle was removed.' });
    }
    await db.query(
      'UPDATE peer_circles SET created_by = $1 WHERE id = $2 AND (created_by = $3 OR created_by IS NULL)',
      [remaining.rows[0].user_id, circleId, req.user.id]
    );
    res.json({ message: 'Left circle.' });
  } catch (err) {
    console.error('Leave circle failed:', err);
    res.status(500).json({ error: 'Could not leave the circle. Please try again.' });
  }
});

// Delete a whole circle (creator only). Members/invites cascade.
app.delete('/circles/:id', authenticateToken, async (req, res) => {
  const circleId = Number(req.params.id);
  if (!Number.isInteger(circleId) || circleId <= 0) {
    return res.status(400).json({ error: 'Valid circle id is required' });
  }
  try {
    const circle = await db.query('SELECT id, created_by FROM peer_circles WHERE id = $1', [circleId]);
    if (circle.rows.length === 0) return res.status(404).json({ error: 'Circle not found' });
    if (circle.rows[0].created_by !== req.user.id) {
      return res.status(403).json({ error: 'Only the circle creator can delete it. You can leave instead.' });
    }
    await db.query('DELETE FROM peer_circles WHERE id = $1', [circleId]);
    res.json({ message: 'Circle deleted.' });
  } catch (err) {
    console.error('Delete circle failed:', err);
    res.status(500).json({ error: 'Could not delete the circle. Please try again.' });
  }
});

app.get('/leaderboard/:circleId', authenticateToken, async (req, res) => {
  const circleId = Number(req.params.circleId);
  if (!Number.isInteger(circleId) || circleId <= 0) {
    return res.status(400).json({ error: 'Valid circle id is required' });
  }
  try {
    const memberCheck = await db.query(
      'SELECT 1 FROM circle_members WHERE circle_id = $1 AND user_id = $2',
      [circleId, req.user.id]
    );
    if (memberCheck.rows.length === 0) {
      return res.status(403).json({ error: 'You must be a member of this circle' });
    }
    // Final scores only: an untouched or still-active goal has not had its
    // savings finalized, so a fresh goal would otherwise rank at 100%.
    // Per-goal SAVER score first ((limit - spent)/limit*100, floored at 0),
    // then best per member. Members without completed goals appear last with null.
    const query = `
      SELECT u.username, ROUND(MAX(gs.saver_pct), 2) AS best_percentage
      FROM users u
      JOIN circle_members cm ON cm.user_id = u.id AND cm.circle_id = $1
      LEFT JOIN (
        SELECT sg.user_id,
               LEAST(100, GREATEST(0, (sg.amount_limit + COALESCE(SUM(tl.amount), 0)) / NULLIF(sg.amount_limit, 0) * 100)) AS saver_pct
        FROM savings_goals sg
        LEFT JOIN transaction_ledger tl ON tl.goal_id = sg.id
        WHERE sg.status = 'completed'
        GROUP BY sg.id, sg.user_id, sg.amount_limit
      ) gs ON gs.user_id = u.id
      GROUP BY u.id, u.username
      ORDER BY MAX(gs.saver_pct) DESC NULLS LAST, u.username ASC;
    `;
    const result = await db.query(query, [circleId]);
    res.json(result.rows);
  } catch (err) {
    console.error('Leaderboard failed:', err);
    res.status(500).json({ error: 'Could not load the leaderboard. Please try again.' });
  }
});

// --- Invite System ---

app.post('/circles/invite', authenticateToken, async (req, res) => {
  const circle_id = Number(req.body.circle_id);
  if (!Number.isInteger(circle_id) || circle_id <= 0) {
    return res.status(400).json({ error: 'Valid circle_id is required' });
  }
  try {
    const memberCheck = await db.query('SELECT 1 FROM circle_members WHERE circle_id = $1 AND user_id = $2', [circle_id, req.user.id]);
    if (memberCheck.rows.length === 0) return res.status(403).json({ error: 'You must be a member to invite others' });

    const token = crypto.randomBytes(16).toString('base64url');
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    await db.query(
      'INSERT INTO invites (circle_id, token, expires_at, invited_by) VALUES ($1, $2, $3, $4)',
      [circle_id, token, expiresAt, req.user.id]
    );
    res.json({ invite_token: token });
  } catch (err) {
    console.error('Create invite failed:', err);
    res.status(500).json({ error: 'Could not create an invite link. Please try again.' });
  }
});

app.post('/circles/join-invite', authenticateToken, async (req, res) => {
  const token = str(req.body.token).trim();
  if (!token) {
    return res.status(400).json({ error: 'Invite token is required' });
  }
  try {
    const inviteRes = await db.query('SELECT circle_id FROM invites WHERE token = $1 AND expires_at > NOW()', [token]);
    if (inviteRes.rows.length === 0) return res.status(400).json({ error: 'Invalid or expired invite token' });

    const circleId = inviteRes.rows[0].circle_id;
    await db.query(
      'INSERT INTO circle_members (circle_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [circleId, req.user.id]
    );
    // Multi-use token: stays valid for other friends until expiry.
    res.json({ message: 'Joined circle via invite!', circle_id: circleId });
  } catch (err) {
    console.error('Join by invite failed:', err);
    res.status(500).json({ error: 'Could not join the circle. Please try again.' });
  }
});

// Public invite-link preview for the /join/:token landing card.
// Minimal info only: anyone holding the link can see it.
app.get('/circles/invite/:token', async (req, res) => {
  try {
    const result = await db.query(
      `SELECT pc.id AS circle_id, pc.circle_name,
              (SELECT COUNT(*)::int FROM circle_members WHERE circle_id = pc.id) AS member_count,
              u.username AS inviter, i.expires_at
       FROM invites i
       JOIN peer_circles pc ON pc.id = i.circle_id
       LEFT JOIN users u ON u.id = i.invited_by
       WHERE i.token = $1 AND i.expires_at > NOW()`,
      [req.params.token]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Invalid or expired invite link' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Invite preview failed:', err);
    res.status(500).json({ error: 'Could not load the invite link. Please try again.' });
  }
});

app.use((req, res) => {
  res.status(404).json({ error: `Not found: ${req.method} ${req.path}` });
});

// Central error handler: keep failures as JSON (never HTML or an empty 500) and
// make sure the real stack reaches the platform logs. Body-parser errors carry
// their own 4xx status (e.g. malformed JSON -> 400, too large -> 413); respect
// it instead of turning every client mistake into a 500.
app.use((err, _req, res, _next) => {
  console.error('Unhandled request error:', err);
  if (res.headersSent) return res.end();
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Request body is not valid JSON.' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body is too large.' });
  }
  const status = Number(err.status || err.statusCode) || 500;
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: 'Invalid request. Please check the input and try again.' });
  }
  res.status(500).json({ error: 'Internal server error. Please try again.' });
});

const PORT = process.env.PORT || 3000;

// Only bind a port when run directly (`node index.js`). Vercel imports the app
// as a service and owns the HTTP server itself.
if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`FATAL: port ${PORT} is already in use. Stop the other process or set PORT in backend/.env.`);
      process.exit(1);
    }
    throw err;
  });
}

module.exports = app;
