'use strict';
import { describe, it, expect, beforeEach } from 'vitest';
const request = require('supertest');
const { app, resetDatabase, dbRun } = require('./helpers/db');
const { registerAndLogin, registerAdmin } = require('./helpers/auth');

beforeEach(async () => { await resetDatabase(); });

describe('admin dashboard routes', () => {
  it('are admin only', async () => {
    const { agent } = await registerAndLogin(app);
    for (const url of ['/api/admin/stats', '/api/admin/health', '/api/admin/posts']) {
      await agent.get(url).expect(403);
      await request(app).get(url).expect(401);
    }
  });

  it('stats count users, purchases, robux and the vault', async () => {
    const { agent: admin } = await registerAdmin(app);
    const { agent: buyer } = await registerAndLogin(app);
    const { lastID: itemId } = await dbRun(
      `INSERT INTO catalog (asset_id, custom_name, asset_image, description, price, category, item_type, total_copies, copies_left, creator_id)
       VALUES ('9', 'Hat', 'http://x', '', 20, 'Hats', 'None', 5, 5, 1)`);
    await buyer.post('/api/buy-item').send({ itemId }).expect(200);
    const s = (await admin.get('/api/admin/stats').expect(200)).body;
    expect(s.totalUsers).toBe(3);        // site owner + admin + buyer (ROBLOX excluded)
    expect(s.itemsSold).toBe(1);
    expect(s.vaultBalance).toBe(2);
    expect(typeof s.robuxInEconomy).toBe('number');
  });

  it('health reports ok with counts', async () => {
    const { agent } = await registerAdmin(app);
    const h = (await agent.get('/api/admin/health').expect(200)).body;
    expect(h.status).toBe('ok');
    expect(h.counts.users).toBeGreaterThan(0);
  });

  it('moderation list includes removed posts', async () => {
    const { agent: admin } = await registerAdmin(app);
    const { agent: user } = await registerAndLogin(app);
    const { post } = (await user.post('/api/posts').send({ body: 'bad post' })).body;
    await admin.delete(`/api/posts/${post.id}`).expect(200);
    const posts = (await admin.get('/api/admin/posts').expect(200)).body;
    expect(posts[0].deleted_at).toBeTruthy();
  });
});

describe('catalog and assets', () => {
  it('catalog includes the creator name', async () => {
    const items = (await request(app).get('/api/catalog').expect(200)).body;
    expect(items[0].creator_name).toBe('ROBLOX');
  });

  it('serves three.js from this server, not a CDN', async () => {
    const res = await request(app).get('/vendor/three/three.module.js').expect(200);
    expect(res.headers['content-type']).toMatch(/javascript/);
  });
});
