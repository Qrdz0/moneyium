'use strict';
// Each test worker gets its own in-memory database, so the real database.db is never touched.
process.env.DB_PATH = ':memory:';
process.env.NODE_ENV = 'test';
process.env.BCRYPT_ROUNDS = '10';

const app = require('../../server.js');
const { dbRun, dbGet, dbAll, setupDatabase } = app;

const TABLES = ['inventory', 'trades', 'transactions', 'post_likes', 'posts', 'follows', 'friend_requests', 'games', 'catalog', 'server_vault', 'users'];

// Empty every table, then re-seed the ROBLOX system user and starter item like a fresh install.
// A site owner is seeded too, so /api/register's "first user becomes admin" rule never fires in tests.
async function resetDatabase() {
  await setupDatabase();
  for (const table of TABLES) await dbRun(`DELETE FROM ${table}`);
  await dbRun(`DELETE FROM sqlite_sequence`);
  await setupDatabase();
  await dbRun(`INSERT INTO users (username, password, is_admin) VALUES ('site_owner', '!', 1)`);
}

module.exports = { app, resetDatabase, dbRun, dbGet, dbAll };
