// server.js — Moneyium (hardened)
'use strict';

require('dotenv').config();

const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcrypt');
const session = require('express-session');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const axios = require('axios');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { Server } = require('socket.io');

// ─── ENV + STARTUP GUARD ───────────────────────────────────────────────
const PORT = parseInt(process.env.PORT, 10) || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PROD = NODE_ENV === 'production';

function requireEnv(name, devFallback) {
  const v = process.env[name];
  if (v && v.length >= 16) return v;
  if (IS_PROD) {
    console.error(`[FATAL] Missing or too-short env var: ${name}. Refusing to start in production.`);
    process.exit(1);
  }
  console.warn(`[WARN] ${name} unset/short — using a dev fallback. Set it in .env before deploying.`);
  return devFallback;
}

const SESSION_SECRET = requireEnv('SESSION_SECRET', crypto.randomBytes(32).toString('hex'));
const ROBLOX_SYSTEM_PASSWORD = requireEnv('ROBLOX_SYSTEM_PASSWORD', 'dev_only_' + crypto.randomBytes(8).toString('hex'));
const BCRYPT_ROUNDS = Math.max(10, parseInt(process.env.BCRYPT_ROUNDS, 10) || 12);
const SESSION_TTL_HOURS = parseInt(process.env.SESSION_TTL_HOURS, 10) || 168;

const app = express();
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);

// ─── SECURITY MIDDLEWARE ───────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: false,      // frontend uses inline styles/scripts
  crossOriginEmbedderPolicy: false,  // rbxcdn thumbnails
}));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules', 'three', 'build')));

// Reject state-changing requests without JSON content-type.
// Cross-origin HTML forms can't set application/json — kills the classic CSRF vector.
app.use((req, res, next) => {
  const hasBody = req.headers['content-type'] || Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'];
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && hasBody && !req.is('application/json')) {
    return res.status(415).json({ error: 'Content-Type must be application/json' });
  }
  next();
});

// Rate limiters
const skipInTests = () => NODE_ENV === 'test';
const authLimiter    = rateLimit({ skip: skipInTests, windowMs: 15 * 60 * 1000, max: 20,  standardHeaders: true, legacyHeaders: false,
                                   message: { error: 'Too many attempts. Try again later.' } });
const tradeLimiter   = rateLimit({ skip: skipInTests, windowMs: 60 * 1000,      max: 30,  standardHeaders: true, legacyHeaders: false });
const writeLimiter   = rateLimit({ skip: skipInTests, windowMs: 60 * 1000,      max: 60,  standardHeaders: true, legacyHeaders: false });
const adminLimiter   = rateLimit({ skip: skipInTests, windowMs: 60 * 1000,      max: 60,  standardHeaders: true, legacyHeaders: false });

const sessionMiddleware = session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  name: 'connect.sid',
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: IS_PROD,                       // requires HTTPS in production
    maxAge: SESSION_TTL_HOURS * 60 * 60 * 1000,
  },
});
app.use(sessionMiddleware);

// ─── REALTIME ──────────────────────────────────────────────────────────
// Sockets reuse the login session: only signed-in users join rooms.
const server = http.createServer(app);
const io = new Server(server);
io.engine.use(sessionMiddleware);
io.on('connection', socket => {
  const userId = socket.request.session?.userId;
  if (!userId) return socket.disconnect(true);
  socket.join(`user:${userId}`);
  socket.join('feed');
});

// ─── DATABASE ──────────────────────────────────────────────────────────
const db = new sqlite3.Database(process.env.DB_PATH || './database.db');

const dbRun = (sql, params = []) => new Promise((resolve, reject) => {
  db.run(sql, params, function (err) {
    if (err) return reject(err);
    resolve({ lastID: this.lastID, changes: this.changes });
  });
});
const dbGet = (sql, params = []) => new Promise((resolve, reject) => {
  db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
});
const dbAll = (sql, params = []) => new Promise((resolve, reject) => {
  db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows));
});

// BEGIN IMMEDIATE takes the write lock at start, so all reads inside
// see the latest committed state and no other writer can interleave.
async function transaction(fn) {
  await dbRun('BEGIN IMMEDIATE');
  try {
    const result = await fn();
    await dbRun('COMMIT');
    return result;
  } catch (err) {
    await dbRun('ROLLBACK').catch(() => {});
    throw err;
  }
}

// ─── BUFFS ─────────────────────────────────────────────────────────────
const XP_PER_ACTION = 10;     // per purchase or accepted trade
const XP_PER_LEVEL = 100;     // level = floor(xp / 100) + 1
const PREMIUM_SELL_MULTIPLIER = 1.5;
const MARKETPLACE_TAX = 0.10;   // share of each catalog sale kept by the server vault
const TRADE_HOLD_HOURS = 24;    // items received in a trade can't be traded again for this long

// Call inside a transaction. SQLite evaluates the SET list with the old xp, so level uses xp + amount.
const grantXp = (userId, amount = XP_PER_ACTION) => dbRun(
  `UPDATE users SET xp = xp + ?, level = (xp + ?) / ${XP_PER_LEVEL} + 1 WHERE id = ?`,
  [amount, amount, userId]
);

async function isPremium(userId) {
  const row = await dbGet(
    `SELECT 1 AS active FROM users
     WHERE id = ? AND premium_until IS NOT NULL AND datetime(premium_until) > datetime('now')`,
    [userId]
  );
  return Boolean(row);
}

// ─── VALIDATION ────────────────────────────────────────────────────────
const isValidUsername = u => typeof u === 'string' && /^[A-Za-z0-9_]{3,20}$/.test(u);
const isValidPassword = p => typeof p === 'string' && p.length >= 8 && p.length <= 128;
const isValidBio      = b => typeof b === 'string' && b.length <= 160;
const isValidId       = v => Number.isInteger(Number(v)) && Number(v) > 0;
const isValidAmount   = v => Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 1_000_000_000;
const isValidAssetId  = v => typeof v === 'string' && /^\d{1,20}$/.test(v);
const isValidCurrency = v => v === 'robux' || v === 'tix';
const isValidPerm     = v => v === 'is_admin' || v === 'can_upload';

const RESERVED_USERNAMES = new Set(['roblox', 'moneyium', 'system', 'admin', 'support']);

// ─── AUTH MIDDLEWARE (re-queries DB every request) ─────────────────────
async function authenticate(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Not logged in' });
  try {
    const user = await dbGet(
      'SELECT id, username, robux, tix, is_admin, can_upload, bio, rap, is_verified, xp, level, premium_until FROM users WHERE id = ?',
      [req.session.userId]
    );
    if (!user) {
      req.session.destroy(() => {});
      return res.status(401).json({ error: 'Invalid session' });
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.is_admin !== 1) return res.status(403).json({ error: 'Admin only' });
  next();
}

// ─── DATABASE SETUP ────────────────────────────────────────────────────
async function setupDatabase() {
  await dbRun(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE, password TEXT,
    robux INTEGER DEFAULT 100, tix INTEGER DEFAULT 0,
    is_admin INTEGER DEFAULT 0, can_upload INTEGER DEFAULT 0,
    bio TEXT DEFAULT 'Welcome to my profile!', rap INTEGER DEFAULT 0,
    is_verified INTEGER DEFAULT 0, tos_accepted_at DATETIME,
    xp INTEGER DEFAULT 0, level INTEGER DEFAULT 1, premium_until DATETIME
  )`);
  // Migrations for older databases: add any column that is missing.
  const userCols = (await dbAll(`PRAGMA table_info(users)`)).map(c => c.name);
  for (const [col, def] of [['tos_accepted_at', 'DATETIME'], ['xp', 'INTEGER DEFAULT 0'],
                            ['level', 'INTEGER DEFAULT 1'], ['premium_until', 'DATETIME']]) {
    if (!userCols.includes(col)) await dbRun(`ALTER TABLE users ADD COLUMN ${col} ${def}`);
  }
  await dbRun(`CREATE TABLE IF NOT EXISTS catalog (
    id INTEGER PRIMARY KEY AUTOINCREMENT, asset_id TEXT, custom_name TEXT,
    asset_image TEXT, description TEXT, price INTEGER DEFAULT 10,
    category TEXT DEFAULT 'Hats', item_type TEXT DEFAULT 'None',
    total_copies INTEGER DEFAULT 1, copies_left INTEGER DEFAULT 1, creator_id INTEGER
  )`);
  await dbRun(`CREATE TABLE IF NOT EXISTS inventory (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, catalog_id INTEGER,
    serial_number INTEGER DEFAULT 0, is_wearing INTEGER DEFAULT 0,
    purchase_date DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  )`);
  await dbRun(`CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, type TEXT, amount INTEGER,
    site_item_id TEXT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  )`);
  await dbRun(`CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sender_id INTEGER, receiver_id INTEGER,
    sender_items TEXT, receiver_items TEXT,
    sender_robux INTEGER DEFAULT 0, receiver_robux INTEGER DEFAULT 0,
    status TEXT DEFAULT 'pending', timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  await dbRun(`CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, body TEXT NOT NULL,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, deleted_at DATETIME
  )`);
  if (!(await dbAll(`PRAGMA table_info(posts)`)).some(c => c.name === 'deleted_at')) {
    await dbRun(`ALTER TABLE posts ADD COLUMN deleted_at DATETIME`);
  }
  await dbRun(`CREATE TABLE IF NOT EXISTS post_likes (
    post_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (post_id, user_id)
  )`);
  await dbRun(`CREATE TABLE IF NOT EXISTS follows (
    follower_id INTEGER NOT NULL, followee_id INTEGER NOT NULL,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (follower_id, followee_id)
  )`);
  await dbRun(`CREATE TABLE IF NOT EXISTS friend_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sender_id INTEGER NOT NULL, receiver_id INTEGER NOT NULL,
    status TEXT DEFAULT 'pending', timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  await dbRun(`CREATE TABLE IF NOT EXISTS server_vault (
    id INTEGER PRIMARY KEY, balance INTEGER DEFAULT 0
  )`);
  await dbRun(`INSERT OR IGNORE INTO server_vault (id, balance) VALUES (1, 0)`);
  if (!(await dbAll(`PRAGMA table_info(trades)`)).some(c => c.name === 'hold_until')) {
    await dbRun(`ALTER TABLE trades ADD COLUMN hold_until DATETIME`);
  }
  await dbRun(`CREATE TABLE IF NOT EXISTS games (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, description TEXT,
    thumbnail TEXT, game_url TEXT, creator_id INTEGER, visits INTEGER DEFAULT 0
  )`);

  // System user
  const sys = await dbGet(`SELECT id FROM users WHERE username = 'ROBLOX'`);
  if (!sys) {
    const hash = await bcrypt.hash(ROBLOX_SYSTEM_PASSWORD, BCRYPT_ROUNDS);
    await dbRun(
      `INSERT INTO users (username, password, is_admin, can_upload, bio, is_verified)
       VALUES ('ROBLOX', ?, 1, 1, 'Official system account.', 1)`,
      [hash]
    );
  } else {
    // Ensure system password matches env, in case it was previously defaulted.
    const valid = await bcrypt.compare(ROBLOX_SYSTEM_PASSWORD, sys.password || '');
    if (!valid) {
      const hash = await bcrypt.hash(ROBLOX_SYSTEM_PASSWORD, BCRYPT_ROUNDS);
      await dbRun(`UPDATE users SET password = ? WHERE id = ?`, [hash, sys.id]);
    }
  }
  await injectBaseballCap();
}

async function injectBaseballCap() {
  const existing = await dbGet(`SELECT id FROM catalog WHERE asset_id = '417457461'`);
  if (existing) return;
  const capImage = 'https://tr.rbxcdn.com/180DAY-c977137e24824f9a31f4837a97fcbda/420/420/Hat/Png/noFilter';
  const { lastID } = await dbRun(
    `INSERT INTO catalog (asset_id, custom_name, asset_image, description, price, category, item_type, total_copies, copies_left, creator_id)
     VALUES (?, ?, ?, ?, 0, 'Hats', 'None', 999999, 999999, 1)`,
    ['417457461', "ROBLOX 'R' Baseball Cap", capImage, 'The classic ROBLOX Baseball Cap. Free for everyone!']
  );
  const sys = await dbGet(`SELECT id FROM users WHERE username = 'ROBLOX'`);
  if (sys) {
    await dbRun(`INSERT INTO inventory (user_id, catalog_id, serial_number) VALUES (?, ?, 1)`, [sys.id, lastID]);
  }
}

// ─── AUTH ROUTES ───────────────────────────────────────────────────────
app.post('/api/register', authLimiter, async (req, res, next) => {
  try {
    const { username, password, agreedToTos } = req.body;
    if (agreedToTos !== true) {
      return res.status(400).json({ error: 'You must agree to the Terms of Service and Privacy Policy.' });
    }
    if (!isValidUsername(username)) {
      return res.status(400).json({ error: 'Username must be 3–20 characters (letters, numbers, underscore).' });
    }
    if (RESERVED_USERNAMES.has(username.toLowerCase())) {
      return res.status(400).json({ error: 'This username is reserved.' });
    }
    if (!isValidPassword(password)) {
      return res.status(400).json({ error: 'Password must be 8–128 characters.' });
    }

    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    await transaction(async () => {
      // ROBLOX system user already counts, so first *real* user sees count=1.
      const { count } = await dbGet(`SELECT COUNT(*) as count FROM users`);
      const isFirst = count <= 1 ? 1 : 0;
      await dbRun(
        `INSERT INTO users (username, password, is_admin, can_upload, tos_accepted_at)
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        [username, hash, isFirst, isFirst]
      );
    });
    res.json({ success: true });
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) return res.status(400).json({ error: 'Username taken' });
    next(err);
  }
});

app.post('/api/login', authLimiter, async (req, res, next) => {
  try {
    const { username, password } = req.body;
    if (typeof username !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Invalid username or password' });
    }
    const user = await dbGet(`SELECT * FROM users WHERE username = ? COLLATE NOCASE`, [username]);
    if (!user) return res.status(400).json({ error: 'Invalid username or password' });
    const ok = await bcrypt.compare(password, user.password);
    if (!ok) return res.status(400).json({ error: 'Invalid username or password' });
    req.session.userId = user.id;
    res.json({ success: true });
  } catch (err) { next(err); }
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

// ─── USER ROUTES ───────────────────────────────────────────────────────
app.get('/api/user', authenticate, async (req, res, next) => {
  try {
    const inv = await dbAll(
      `SELECT c.*, i.is_wearing, i.serial_number FROM inventory i
       JOIN catalog c ON i.catalog_id = c.id WHERE i.user_id = ?`,
      [req.user.id]
    );
    res.json({
      user: { ...req.user, premium: await isPremium(req.user.id), xp_per_level: XP_PER_LEVEL },
      inventory: inv || [],
    });
  } catch (err) { next(err); }
});

app.get('/api/user/:id', authenticate, async (req, res, next) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ error: 'Invalid user id' });
    const user = await dbGet(
      `SELECT id, username, robux, tix, is_admin, can_upload, bio, rap, is_verified FROM users WHERE id = ?`,
      [req.params.id]
    );
    if (!user) return res.status(404).json({ error: 'User not found' });
    const inv = await dbAll(
      `SELECT c.*, i.is_wearing, i.serial_number FROM inventory i
       JOIN catalog c ON i.catalog_id = c.id WHERE i.user_id = ?`,
      [user.id]
    );
    const social = await dbGet(
      `SELECT
         (SELECT COUNT(*) FROM follows WHERE followee_id = $id) AS followers,
         (SELECT COUNT(*) FROM follows WHERE follower_id = $id) AS following_count,
         (SELECT COUNT(*) FROM friend_requests WHERE status = 'accepted' AND (sender_id = $id OR receiver_id = $id)) AS friends,
         EXISTS(SELECT 1 FROM follows WHERE follower_id = $me AND followee_id = $id) AS following,
         (SELECT CASE WHEN status = 'accepted' THEN 'friends'
                      WHEN sender_id = $me THEN 'sent' ELSE 'received' END
          FROM friend_requests WHERE status IN ('pending', 'accepted')
            AND ((sender_id = $me AND receiver_id = $id) OR (sender_id = $id AND receiver_id = $me))
          ORDER BY id DESC LIMIT 1) AS friend_status,
         (SELECT id FROM friend_requests WHERE status = 'pending' AND sender_id = $id AND receiver_id = $me) AS incoming_request_id`,
      { $id: user.id, $me: req.user.id }
    );
    res.json({
      user: { ...user, ...social, following: Boolean(social.following), premium: await isPremium(user.id) },
      inventory: inv || [],
    });
  } catch (err) { next(err); }
});

// ─── SOCIAL: FOLLOWS + FRIENDS ─────────────────────────────────────────
// Loads the target user for a :id route, or answers 400/404 itself and returns null.
async function targetUser(req, res) {
  if (!isValidId(req.params.id)) { res.status(400).json({ error: 'Invalid user id' }); return null; }
  const user = await dbGet(`SELECT id, username FROM users WHERE id = ?`, [req.params.id]);
  if (!user) { res.status(404).json({ error: 'User not found' }); return null; }
  return user;
}

app.post('/api/follow/:id', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const target = await targetUser(req, res);
    if (!target) return;
    if (target.id === req.user.id) return res.status(400).json({ error: "You can't follow yourself" });
    const { changes } = await dbRun(
      `INSERT OR IGNORE INTO follows (follower_id, followee_id) VALUES (?, ?)`, [req.user.id, target.id]);
    if (!changes) return res.status(400).json({ error: 'Already following' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

app.delete('/api/follow/:id', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const target = await targetUser(req, res);
    if (!target) return;
    await dbRun(`DELETE FROM follows WHERE follower_id = ? AND followee_id = ?`, [req.user.id, target.id]);
    res.json({ success: true });
  } catch (err) { next(err); }
});

app.get('/api/user/:id/followers', authenticate, async (req, res, next) => {
  try {
    const target = await targetUser(req, res);
    if (!target) return;
    res.json(await dbAll(
      `SELECT u.id, u.username, u.is_verified FROM follows f JOIN users u ON u.id = f.follower_id
       WHERE f.followee_id = ? ORDER BY f.timestamp DESC`, [target.id]));
  } catch (err) { next(err); }
});

app.post('/api/friend/request/:id', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const target = await targetUser(req, res);
    if (!target) return;
    if (target.id === req.user.id) return res.status(400).json({ error: "You can't friend yourself" });
    await transaction(async () => {
      const existing = await dbGet(
        `SELECT id FROM friend_requests WHERE status IN ('pending', 'accepted')
         AND ((sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?))`,
        [req.user.id, target.id, target.id, req.user.id]);
      if (existing) throw { status: 400, message: 'Already friends or a request is pending' };
      await dbRun(`INSERT INTO friend_requests (sender_id, receiver_id) VALUES (?, ?)`, [req.user.id, target.id]);
    });
    io.to(`user:${target.id}`).emit('friend:request', { from: req.user.username });
    res.json({ success: true });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// Accept or decline: only the receiver of a pending request can answer it.
for (const [action, status] of [['accept', 'accepted'], ['decline', 'declined']]) {
  app.post(`/api/friend/${action}/:requestId`, authenticate, writeLimiter, async (req, res, next) => {
    try {
      if (!isValidId(req.params.requestId)) return res.status(400).json({ error: 'Invalid request id' });
      const { changes } = await dbRun(
        `UPDATE friend_requests SET status = ? WHERE id = ? AND receiver_id = ? AND status = 'pending'`,
        [status, req.params.requestId, req.user.id]);
      if (!changes) return res.status(404).json({ error: 'Friend request not found' });
      res.json({ success: true });
    } catch (err) { next(err); }
  });
}

app.get('/api/user/:id/friends', authenticate, async (req, res, next) => {
  try {
    const target = await targetUser(req, res);
    if (!target) return;
    res.json(await dbAll(
      `SELECT u.id, u.username, u.is_verified FROM friend_requests r
       JOIN users u ON u.id = CASE WHEN r.sender_id = ? THEN r.receiver_id ELSE r.sender_id END
       WHERE r.status = 'accepted' AND (r.sender_id = ? OR r.receiver_id = ?)`,
      [target.id, target.id, target.id]));
  } catch (err) { next(err); }
});

// ─── AVATAR 3D RENDER ──────────────────────────────────────────────────
// Placeholder render source: Moneyium users are not linked to real Roblox
// accounts yet, so we fetch the thumbnail for Roblox user id 1 (ROBLOX).
// equippedAssetIds is already parsed and returned, so a real renderer can be
// swapped in once account linking exists.
const avatarThumbCache = new Map();
const AVATAR_THUMB_TTL_MS = 5 * 60 * 1000;      // good result: cache 5 minutes
const AVATAR_THUMB_FAIL_TTL_MS = 30 * 1000;     // failure/pending: retry soon

async function getAvatarThumbnail(robloxUserId) {
  const key = String(robloxUserId);
  const hit = avatarThumbCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;

  try {
    const resp = await axios.get(
      `https://thumbnails.roblox.com/v1/users/avatar?userIds=${encodeURIComponent(key)}&size=420x420&format=Png&isCircular=false`,
      { timeout: 5000 }
    );
    // Response shape: { data: [ { imageUrl, state, error?, ... } ] }
    const entry = Array.isArray(resp.data?.data) ? resp.data.data[0] : null;
    // The render can be queued: only a completed entry carries a usable imageUrl.
    const usable = entry && !entry.error && String(entry.state).toLowerCase() === 'completed' && entry.imageUrl;
    if (!usable) console.warn(`[avatar] thumbnail not ready for userId ${key} (state: ${entry ? entry.state : 'none'})`);
    avatarThumbCache.set(key, {
      value: usable ? String(entry.imageUrl) : null,
      expires: Date.now() + (usable ? AVATAR_THUMB_TTL_MS : AVATAR_THUMB_FAIL_TTL_MS),
    });
    return usable ? String(entry.imageUrl) : null;
  } catch (err) {
    console.warn(`[avatar] thumbnail fetch failed for userId ${key}: ${err.message}`);
    avatarThumbCache.set(key, { value: null, expires: Date.now() + AVATAR_THUMB_FAIL_TTL_MS });
    return null;
  }
}

app.get('/api/user/:id/avatar-render', authenticate, async (req, res, next) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ error: 'Invalid user id' });
    const user = await dbGet(
      `SELECT id FROM users WHERE id = ?`,
      [req.params.id]
    );
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Collect everything the user currently has equipped.
    const equippedItems = await dbAll(
      `SELECT c.asset_id, c.custom_name, c.category, c.item_type, i.serial_number
       FROM inventory i JOIN catalog c ON i.catalog_id = c.id
       WHERE i.user_id = ? AND i.is_wearing = 1`,
      [user.id]
    );
    const equippedAssetIds = (equippedItems || [])
      .map(row => row.asset_id)
      .filter(isValidAssetId);

    // Nothing equipped: skip the Roblox call, the client shows its built-in default avatar.
    // Otherwise ROBLOX (id 1) stands in until real accounts are linked; null on timeout/error.
    const imageUrl = equippedItems.length ? await getAvatarThumbnail('1') : null;

    res.json({
      imageUrl,                      // null → frontend shows its placeholder
      equippedAssetIds,              // real asset ids of worn items, ready for true rendering
      equipped: equippedItems || [],
      fallback: imageUrl ? null : (equippedItems.length ? 'unavailable' : 'nothing-equipped'),
      renderedFor: { placeholder: true, robloxUserId: 1, reason: 'No Roblox account linked yet' },
    });
  } catch (err) { next(err); }
});

app.post('/api/update-bio', authenticate, writeLimiter, async (req, res, next) => {
  try {
    if (!isValidBio(req.body.bio)) return res.status(400).json({ error: 'Bio must be 160 characters or fewer.' });
    await dbRun(`UPDATE users SET bio = ? WHERE id = ?`, [req.body.bio, req.user.id]);
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ─── CATALOG / ECONOMY ─────────────────────────────────────────────────
app.get('/api/catalog', async (req, res, next) => {
  try {
    res.json(await dbAll(
      `SELECT c.*, u.username AS creator_name FROM catalog c LEFT JOIN users u ON u.id = c.creator_id`));
  } catch (err) { next(err); }
});

app.get('/api/catalog/:id', async (req, res, next) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ error: 'Invalid item id' });
    const item = await dbGet(`SELECT * FROM catalog WHERE id = ?`, [req.params.id]);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const owners = await dbAll(
      `SELECT u.id AS user_id, u.username, u.is_verified, i.serial_number, i.purchase_date
       FROM inventory i JOIN users u ON i.user_id = u.id
       WHERE i.catalog_id = ? ORDER BY i.serial_number ASC`,
      [item.id]
    );
    res.json({ item, owners: owners || [] });
  } catch (err) { next(err); }
});

app.post('/api/buy-item', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const { itemId } = req.body;
    if (!isValidId(itemId)) return res.status(400).json({ error: 'Invalid item' });

    await transaction(async () => {
      const item = await dbGet(`SELECT * FROM catalog WHERE id = ?`, [itemId]);
      if (!item) throw { status: 404, message: 'Item not found' };
      if (item.copies_left <= 0) throw { status: 400, message: 'This item is sold out!' };

      const user = await dbGet(`SELECT robux FROM users WHERE id = ?`, [req.user.id]);
      if (!user) throw { status: 401, message: 'User not found' };
      if (user.robux < item.price) throw { status: 400, message: 'Not enough Robux!' };

      const owned = await dbGet(
        `SELECT id FROM inventory WHERE user_id = ? AND catalog_id = ?`,
        [req.user.id, itemId]
      );
      if (owned && item.item_type !== 'None') throw { status: 400, message: 'You already own this item!' };

      const serial = (item.item_type === 'Limited' || item.item_type === 'LimitedU')
        ? item.total_copies - item.copies_left : 0;

      await dbRun(`UPDATE users SET robux = robux - ?, rap = rap + ? WHERE id = ?`,
        [item.price, item.price, req.user.id]);
      await dbRun(`INSERT INTO inventory (user_id, catalog_id, serial_number) VALUES (?, ?, ?)`,
        [req.user.id, itemId, serial]);
      await dbRun(`UPDATE catalog SET copies_left = copies_left - 1 WHERE id = ?`, [itemId]);
      await dbRun(`INSERT INTO transactions (user_id, type, amount, site_item_id) VALUES (?, 'Purchase', ?, ?)`,
        [req.user.id, -item.price, item.id]);
      // Marketplace tax: rounded down, so the creator never receives more than was paid.
      const tax = Math.floor(item.price * MARKETPLACE_TAX);
      const creatorPayout = item.price - tax;
      if (tax > 0) await dbRun(`UPDATE server_vault SET balance = balance + ? WHERE id = 1`, [tax]);
      if (creatorPayout > 0 && item.creator_id) {
        const { changes } = await dbRun(`UPDATE users SET robux = robux + ? WHERE id = ?`, [creatorPayout, item.creator_id]);
        if (changes) await dbRun(
          `INSERT INTO transactions (user_id, type, amount, site_item_id) VALUES (?, 'Item Sale Earnings', ?, ?)`,
          [item.creator_id, creatorPayout, item.id]);
      }
      await grantXp(req.user.id);
    });

    res.json({ success: true });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

app.post('/api/sell-item', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const { itemId } = req.body;
    if (!isValidId(itemId)) return res.status(400).json({ error: 'Invalid item' });

    const payout = await transaction(async () => {
      const item = await dbGet(`SELECT * FROM catalog WHERE id = ?`, [itemId]);
      if (!item) throw { status: 404, message: 'Item not found' };
      const owned = await dbGet(
        `SELECT id FROM inventory WHERE user_id = ? AND catalog_id = ?`,
        [req.user.id, itemId]
      );
      if (!owned) throw { status: 400, message: "You don't own this" };

      const isLimited = item.item_type === 'Limited' || item.item_type === 'LimitedU';
      // Premium 1.5x applies to limiteds only, and that copy is retired instead of returning to the
      // catalog. Otherwise buy-at-price / sell-at-1.5x would be an infinite Robux loop.
      const boosted = isLimited && await isPremium(req.user.id);
      const payout = boosted ? Math.floor(item.price * PREMIUM_SELL_MULTIPLIER) : item.price;

      await dbRun(`DELETE FROM inventory WHERE id = ?`, [owned.id]);
      await dbRun(`UPDATE users SET robux = robux + ? WHERE id = ?`, [payout, req.user.id]);
      await dbRun(`INSERT INTO transactions (user_id, type, amount, site_item_id) VALUES (?, ?, ?, ?)`,
        [req.user.id, boosted ? 'Sale (Premium)' : 'Sale', payout, item.id]);
      if (isLimited && !boosted) {
        await dbRun(`UPDATE catalog SET copies_left = copies_left + 1 WHERE id = ?`, [itemId]);
      }
      return payout;
    });

    res.json({ success: true, payout });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

app.post('/api/equip-item', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const { itemId, equip } = req.body;
    if (!isValidId(itemId)) return res.status(400).json({ error: 'Invalid item' });
    const item = await dbGet(
      `SELECT c.category FROM inventory i JOIN catalog c ON i.catalog_id = c.id
       WHERE i.user_id = ? AND i.catalog_id = ?`,
      [req.user.id, itemId]
    );
    if (!item) return res.status(404).json({ error: 'Not in inventory' });
    const equipBit = equip ? 1 : 0;
    await transaction(async () => {
      if (equipBit) {
        await dbRun(
          `UPDATE inventory SET is_wearing = 0
           WHERE user_id = ? AND catalog_id IN (SELECT id FROM catalog WHERE category = ?)`,
          [req.user.id, item.category]
        );
      }
      await dbRun(`UPDATE inventory SET is_wearing = ? WHERE user_id = ? AND catalog_id = ?`,
        [equipBit, req.user.id, itemId]);
    });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ─── GAMES ─────────────────────────────────────────────────────────────
app.get('/api/games', async (req, res, next) => {
  try {
    const games = await dbAll(
      `SELECT g.*, u.username as creator_name FROM games g
       JOIN users u ON g.creator_id = u.id ORDER BY visits DESC`
    );
    res.json(games || []);
  } catch (err) { next(err); }
});

app.post('/api/admin/upload-game', authenticate, requireAdmin, adminLimiter, async (req, res, next) => {
  try {
    const { name, description, thumbnail, game_url } = req.body;
    if (typeof name !== 'string' || name.length < 1 || name.length > 100)
      return res.status(400).json({ error: 'Invalid game name' });
    if (typeof description !== 'string' || description.length > 2000)
      return res.status(400).json({ error: 'Invalid description' });
    if (typeof thumbnail !== 'string' || thumbnail.length > 500)
      return res.status(400).json({ error: 'Invalid thumbnail' });
    if (typeof game_url !== 'string' || game_url.length > 500)
      return res.status(400).json({ error: 'Invalid game URL' });

    await dbRun(
      `INSERT INTO games (name, description, thumbnail, game_url, creator_id) VALUES (?, ?, ?, ?, ?)`,
      [name, description, thumbnail, game_url, req.user.id]
    );
    res.json({ success: true });
  } catch (err) { next(err); }
});

// True if the user received any of these catalog items in an accepted trade whose hold hasn't expired.
// Each side receives the other side's item list, so pick the list that came *to* this user.
async function hasHeldItem(userId, catalogIds) {
  const row = await dbGet(
    `SELECT 1 FROM trades t,
       json_each(CASE WHEN t.receiver_id = ? THEN t.sender_items ELSE t.receiver_items END) j
     WHERE t.status = 'accepted' AND (t.receiver_id = ? OR t.sender_id = ?)
       AND datetime(t.hold_until) > datetime('now')
       AND j.value IN (${catalogIds.map(() => '?').join(',')})
     LIMIT 1`,
    [userId, userId, userId, ...catalogIds.map(Number)]
  );
  return Boolean(row);
}

// ─── TRADING ───────────────────────────────────────────────────────────
app.post('/api/trade/send', authenticate, tradeLimiter, async (req, res, next) => {
  try {
    const { receiverName, senderItems, senderRobux } = req.body;
    if (!isValidUsername(receiverName)) return res.status(400).json({ error: 'Invalid username' });
    if (!Array.isArray(senderItems) || senderItems.some(id => !isValidId(id)))
      return res.status(400).json({ error: 'Invalid item list' });
    if (!isValidAmount(senderRobux)) return res.status(400).json({ error: 'Invalid Robux amount' });

    const receiver = await dbGet(`SELECT id FROM users WHERE username = ? COLLATE NOCASE`, [receiverName]);
    if (!receiver) return res.status(404).json({ error: 'User not found' });
    if (receiver.id === req.user.id) return res.status(400).json({ error: "You can't trade yourself" });

    if (req.user.robux < senderRobux)
      return res.status(400).json({ error: 'Not enough Robux' });

    for (const id of senderItems) {
      const inv = await dbGet(
        `SELECT id FROM inventory WHERE user_id = ? AND catalog_id = ?`,
        [req.user.id, id]
      );
      if (!inv) return res.status(400).json({ error: "You don't own one of these items" });
    }
    if (senderItems.length && await hasHeldItem(req.user.id, senderItems))
      return res.status(400).json({ error: 'You cannot trade items that are currently on trade hold.' });

    await dbRun(
      `INSERT INTO trades (sender_id, receiver_id, sender_items, receiver_items, sender_robux, receiver_robux)
       VALUES (?, ?, ?, '[]', ?, 0)`,
      [req.user.id, receiver.id, JSON.stringify(senderItems), senderRobux]
    );
    io.to(`user:${receiver.id}`).emit('trade:new', { from: req.user.username });
    res.json({ success: true });
  } catch (err) { next(err); }
});

app.get('/api/trade/pending', authenticate, async (req, res, next) => {
  try {
    const trades = await dbAll(
      `SELECT t.*, u1.username as sender_name, u2.username as receiver_name
       FROM trades t
       JOIN users u1 ON t.sender_id = u1.id
       JOIN users u2 ON t.receiver_id = u2.id
       WHERE (t.receiver_id = ? OR t.sender_id = ?) AND t.status = 'pending'`,
      [req.user.id, req.user.id]
    );
    res.json(trades || []);
  } catch (err) { next(err); }
});

app.post('/api/trade/respond', authenticate, tradeLimiter, async (req, res, next) => {
  try {
    const { tradeId, action } = req.body;
    if (!isValidId(tradeId)) return res.status(400).json({ error: 'Invalid trade id' });
    if (action !== 'accept' && action !== 'decline') return res.status(400).json({ error: 'Invalid action' });

    await transaction(async () => {
      const trade = await dbGet(
        `SELECT * FROM trades WHERE id = ? AND receiver_id = ? AND status = 'pending'`,
        [tradeId, req.user.id]
      );
      if (!trade) throw { status: 404, message: 'Trade not found or already handled.' };

      if (action === 'decline') {
        await dbRun(`UPDATE trades SET status = 'declined' WHERE id = ?`, [tradeId]);
        return;
      }

      // Re-validate everything inside the write lock.
      const sender = await dbGet(`SELECT robux FROM users WHERE id = ?`, [trade.sender_id]);
      const receiver = await dbGet(`SELECT robux FROM users WHERE id = ?`, [trade.receiver_id]);
      if (!sender || sender.robux < trade.sender_robux)
        throw { status: 400, message: 'Sender no longer has enough Robux.' };
      if (!receiver || receiver.robux < trade.receiver_robux)
        throw { status: 400, message: 'You no longer have enough Robux.' };

      const sItems = JSON.parse(trade.sender_items || '[]');
      const rItems = JSON.parse(trade.receiver_items || '[]');
      for (const id of sItems) {
        const inv = await dbGet(
          `SELECT id FROM inventory WHERE user_id = ? AND catalog_id = ?`,
          [trade.sender_id, id]
        );
        if (!inv) throw { status: 400, message: 'Sender no longer owns a promised item.' };
      }
      for (const id of rItems) {
        const inv = await dbGet(
          `SELECT id FROM inventory WHERE user_id = ? AND catalog_id = ?`,
          [trade.receiver_id, id]
        );
        if (!inv) throw { status: 400, message: 'You no longer own a promised item.' };
      }

      await dbRun(`UPDATE users SET robux = robux - ? WHERE id = ?`, [trade.sender_robux, trade.sender_id]);
      await dbRun(`UPDATE users SET robux = robux + ? WHERE id = ?`, [trade.sender_robux, trade.receiver_id]);
      await dbRun(`UPDATE users SET robux = robux - ? WHERE id = ?`, [trade.receiver_robux, trade.receiver_id]);
      await dbRun(`UPDATE users SET robux = robux + ? WHERE id = ?`, [trade.receiver_robux, trade.sender_id]);

      // Move exactly one copy per promised item, not every copy the owner has.
      const moveOne = async (from, to, id) => {
        const { changes } = await dbRun(
          `UPDATE inventory SET user_id = ?, is_wearing = 0
           WHERE id = (SELECT id FROM inventory WHERE user_id = ? AND catalog_id = ? LIMIT 1)`,
          [to, from, id]
        );
        if (!changes) throw { status: 400, message: 'A promised item is no longer available.' };
      };
      for (const id of sItems) await moveOne(trade.sender_id, trade.receiver_id, id);
      for (const id of rItems) await moveOne(trade.receiver_id, trade.sender_id, id);

      await dbRun(`UPDATE trades SET status = 'accepted', hold_until = datetime('now', '+${TRADE_HOLD_HOURS} hours') WHERE id = ?`, [tradeId]);
      await grantXp(trade.sender_id);
      await grantXp(trade.receiver_id);
      await dbRun(
        `INSERT INTO transactions (user_id, type, amount, site_item_id) VALUES (?, 'Trade Sent', ?, 'N/A')`,
        [trade.sender_id, -trade.sender_robux]
      );
      await dbRun(
        `INSERT INTO transactions (user_id, type, amount, site_item_id) VALUES (?, 'Trade Received', ?, 'N/A')`,
        [trade.receiver_id, trade.receiver_robux]
      );
    });

    res.json({ success: true });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// ─── FEED ──────────────────────────────────────────────────────────────
// First placeholder is the viewer's id (for "liked"); deleted posts never show.
const FEED_SQL = `SELECT p.id, p.user_id, p.body, p.timestamp, u.username, u.is_verified,
                    (SELECT COUNT(*) FROM post_likes l WHERE l.post_id = p.id) AS likes,
                    EXISTS(SELECT 1 FROM post_likes l WHERE l.post_id = p.id AND l.user_id = ?) AS liked
                  FROM posts p JOIN users u ON u.id = p.user_id
                  WHERE p.deleted_at IS NULL`;

app.get('/api/feed', authenticate, async (req, res, next) => {
  try {
    res.json({ posts: await dbAll(`${FEED_SQL} ORDER BY p.id DESC LIMIT 50`, [req.user.id]) });
  } catch (err) { next(err); }
});

app.post('/api/posts', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
    if (!body || body.length > 280) return res.status(400).json({ error: 'Post must be 1–280 characters.' });
    const { lastID } = await dbRun(`INSERT INTO posts (user_id, body) VALUES (?, ?)`, [req.user.id, body]);
    const post = await dbGet(`${FEED_SQL} AND p.id = ?`, [req.user.id, lastID]);
    io.to('feed').emit('post:new', post);
    res.json({ success: true, post });
  } catch (err) { next(err); }
});

const livePost = id => isValidId(id)
  ? dbGet(`SELECT id, user_id FROM posts WHERE id = ? AND deleted_at IS NULL`, [id]) : null;
const likeCount = async id => (await dbGet(`SELECT COUNT(*) AS n FROM post_likes WHERE post_id = ?`, [id])).n;

app.post('/api/posts/:id/like', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const post = await livePost(req.params.id);
    if (!post) return res.status(404).json({ error: 'Post not found' });
    await dbRun(`INSERT OR IGNORE INTO post_likes (post_id, user_id) VALUES (?, ?)`, [post.id, req.user.id]);
    res.json({ success: true, likes: await likeCount(post.id), liked: true });
  } catch (err) { next(err); }
});

app.delete('/api/posts/:id/like', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const post = await livePost(req.params.id);
    if (!post) return res.status(404).json({ error: 'Post not found' });
    await dbRun(`DELETE FROM post_likes WHERE post_id = ? AND user_id = ?`, [post.id, req.user.id]);
    res.json({ success: true, likes: await likeCount(post.id), liked: false });
  } catch (err) { next(err); }
});

// Soft delete: the row stays (for moderation records), it just leaves the feed. Author or admin only.
app.delete('/api/posts/:id', authenticate, writeLimiter, async (req, res, next) => {
  try {
    const post = await livePost(req.params.id);
    if (!post || (post.user_id !== req.user.id && req.user.is_admin !== 1))
      return res.status(404).json({ error: 'Post not found' });
    await dbRun(`UPDATE posts SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?`, [post.id]);
    io.to('feed').emit('post:deleted', { id: post.id });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ─── ADMIN ─────────────────────────────────────────────────────────────
// Dashboard metrics. "Items sold" counts catalog purchases ever made, including copies later sold back.
app.get('/api/admin/stats', authenticate, requireAdmin, async (req, res, next) => {
  try {
    res.json(await dbGet(
      `SELECT (SELECT COUNT(*) FROM users WHERE username != 'ROBLOX') AS totalUsers,
              (SELECT COUNT(*) FROM transactions WHERE type = 'Purchase') AS itemsSold,
              (SELECT COALESCE(SUM(robux), 0) FROM users) AS robuxInEconomy,
              (SELECT balance FROM server_vault WHERE id = 1) AS vaultBalance`));
  } catch (err) { next(err); }
});

app.get('/api/admin/health', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const started = Date.now();
    const counts = await dbGet(
      `SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM catalog) AS catalog,
              (SELECT COUNT(*) FROM inventory) AS inventory, (SELECT COUNT(*) FROM trades WHERE status = 'pending') AS pendingTrades,
              (SELECT COUNT(*) FROM posts WHERE deleted_at IS NULL) AS posts`);
    const mem = process.memoryUsage();
    res.json({
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      dbLatencyMs: Date.now() - started,
      memoryMb: { rss: Math.round(mem.rss / 1048576), heapUsed: Math.round(mem.heapUsed / 1048576) },
      nodeVersion: process.version,
      environment: NODE_ENV,
      socketsConnected: io.engine.clientsCount,
      counts,
    });
  } catch (err) { next(err); }
});

// Feed moderation: newest posts including deleted ones, so admins can see what was removed.
app.get('/api/admin/posts', authenticate, requireAdmin, async (req, res, next) => {
  try {
    res.json(await dbAll(
      `SELECT p.id, p.body, p.timestamp, p.deleted_at, u.username,
              (SELECT COUNT(*) FROM post_likes l WHERE l.post_id = p.id) AS likes
       FROM posts p JOIN users u ON u.id = p.user_id ORDER BY p.id DESC LIMIT 100`));
  } catch (err) { next(err); }
});

app.get('/api/admin/vault', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const { balance } = await dbGet(`SELECT balance FROM server_vault WHERE id = 1`);
    res.json({ balance, taxRate: MARKETPLACE_TAX });
  } catch (err) { next(err); }
});

app.get('/api/admin/users', authenticate, requireAdmin, async (req, res, next) => {
  try {
    res.json(await dbAll(`SELECT id, username, robux, tix, is_admin, can_upload, is_verified FROM users`));
  } catch (err) { next(err); }
});

app.get('/api/admin/transactions/:id', authenticate, requireAdmin, async (req, res, next) => {
  try {
    if (!isValidId(req.params.id)) return res.status(400).json({ error: 'Invalid user id' });
    res.json(await dbAll(
      `SELECT * FROM transactions WHERE user_id = ? ORDER BY timestamp DESC`,
      [req.params.id]
    ));
  } catch (err) { next(err); }
});

app.post('/api/admin/give-currency', authenticate, requireAdmin, adminLimiter, async (req, res, next) => {
  try {
    const { userId, currency, amount } = req.body;
    if (!isValidId(userId) || !isValidCurrency(currency) || !isValidAmount(amount)) {
      return res.status(400).json({ error: 'Invalid input' });
    }
    // Whitelisted above — safe to interpolate.
    await transaction(async () => {
      await dbRun(`UPDATE users SET ${currency} = ${currency} + ? WHERE id = ?`, [Number(amount), Number(userId)]);
      await dbRun(
        `INSERT INTO transactions (user_id, type, amount, site_item_id) VALUES (?, 'Admin Give', ?, 'N/A')`,
        [Number(userId), Number(amount)]
      );
    });
    res.json({ success: true });
  } catch (err) { next(err); }
});

app.get('/api/admin/catalog', authenticate, requireAdmin, async (req, res, next) => {
  try { res.json(await dbAll(`SELECT * FROM catalog`)); } catch (err) { next(err); }
});

app.post('/api/admin/toggle-perm', authenticate, requireAdmin, adminLimiter, async (req, res, next) => {
  try {
    const { userId, perm } = req.body;
    if (!isValidId(userId) || !isValidPerm(perm)) return res.status(400).json({ error: 'Invalid input' });
    if (Number(userId) === req.user.id && perm === 'is_admin') {
      return res.status(400).json({ error: 'You cannot demote yourself.' });
    }
    // Whitelisted above — safe to interpolate.
    await dbRun(`UPDATE users SET ${perm} = NOT ${perm} WHERE id = ?`, [Number(userId)]);
    res.json({ success: true });
  } catch (err) { next(err); }
});

app.post('/api/admin/upload-item', authenticate, requireAdmin, adminLimiter, async (req, res, next) => {
  try {
    const { assetId, custom_name, description, price, category, item_type, copies } = req.body;

    if (!isValidAssetId(assetId)) return res.status(400).json({ error: 'Invalid Asset ID' });
    if (!isValidAmount(price)) return res.status(400).json({ error: 'Invalid price' });
    if (typeof category !== 'string' || category.length > 30)
      return res.status(400).json({ error: 'Invalid category' });
    if (!['None', 'Limited', 'LimitedU'].includes(item_type))
      return res.status(400).json({ error: 'Invalid item type' });

    const userCopies = item_type !== 'None' ? parseInt(copies, 10) : 1;
    if (item_type !== 'None' && (!Number.isInteger(userCopies) || userCopies < 1 || userCopies > 100000)) {
      return res.status(400).json({ error: 'Invalid copies' });
    }
    const totalCopies = userCopies + 1;

    const details = await axios.get(`https://economy.roblox.com/v2/assets/${assetId}/details`, { timeout: 8000 });
    const thumb = await axios.get(
      `https://thumbnails.roblox.com/v1/assets?assetIds=${assetId}&size=420x420&format=Png&isCircular=false`,
      { timeout: 8000 }
    );
    const imageUrl = thumb.data?.data?.[0]?.imageUrl;
    if (!imageUrl) return res.status(400).json({ error: 'Could not fetch item thumbnail' });

    const { lastID } = await dbRun(
      `INSERT INTO catalog (asset_id, custom_name, asset_image, description, price, category, item_type, total_copies, copies_left, creator_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [assetId, custom_name || details.data.Name, imageUrl, description || 'No desc.',
       Number(price), category, item_type, totalCopies, userCopies, req.user.id]
    );

    const sys = await dbGet(`SELECT id FROM users WHERE username = 'ROBLOX'`);
    if (sys) {
      await dbRun(`INSERT INTO inventory (user_id, catalog_id, serial_number) VALUES (?, ?, 1)`, [sys.id, lastID]);
    }
    res.json({ success: true });
  } catch (err) {
    if (err.response) return res.status(400).json({ error: 'Invalid Asset ID' });
    next(err);
  }
});

// ─── SPA FALLBACK ──────────────────────────────────────────────────────
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  if (req.path.startsWith('/api') || req.path.endsWith('.html')) return next();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─── ERROR HANDLER ─────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('[ERROR]', err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal server error' });
});

// ─── STARTUP ───────────────────────────────────────────────────────────
if (require.main === module) {
  setupDatabase()
    .then(() => {
      server.listen(PORT, () => {
        console.log(`Moneyium running at http://localhost:${PORT}  (${NODE_ENV})`);
        if (!IS_PROD) console.log('[WARN] Development mode — do not expose this port to the internet.');
      });
    })
    .catch(err => {
      console.error('[FATAL] Database setup failed:', err);
      process.exit(1);
    });
}

module.exports = app;
// Test hooks: tests drive the same DB helpers and schema setup the app uses.
Object.assign(module.exports, { dbRun, dbGet, dbAll, setupDatabase, isPremium });