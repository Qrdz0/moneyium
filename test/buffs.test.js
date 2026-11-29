'use strict';
import { describe, it, expect, beforeEach } from 'vitest';
const { app, resetDatabase, dbRun, dbGet } = require('./helpers/db');
const { registerAndLogin } = require('./helpers/auth');

beforeEach(async () => { await resetDatabase(); });

async function seedItem(overrides = {}) {
  const item = { price: 40, item_type: 'None', total_copies: 10, copies_left: 10, ...overrides };
  const { lastID } = await dbRun(
    `INSERT INTO catalog (asset_id, custom_name, asset_image, description, price, category, item_type, total_copies, copies_left, creator_id)
     VALUES ('1', 'Item', 'http://x', '', ?, 'Hats', ?, ?, ?, 1)`,
    [item.price, item.item_type, item.total_copies, item.copies_left]
  );
  return lastID;
}
const givePremium = id => dbRun(`UPDATE users SET premium_until = datetime('now', '+7 days') WHERE id = ?`, [id]);

describe('xp buff', () => {
  it('returns xp, level and premium on /api/user', async () => {
    const { agent } = await registerAndLogin(app);
    const { user } = (await agent.get('/api/user')).body;
    expect(user).toMatchObject({ xp: 0, level: 1, premium: false, premium_until: null });
  });

  it('gives 10 xp per purchase and levels up every 100 xp', async () => {
    const itemId = await seedItem({ price: 0 });
    const { agent, id } = await registerAndLogin(app);
    await dbRun(`UPDATE users SET xp = 95 WHERE id = ?`, [id]);
    await agent.post('/api/buy-item').send({ itemId }).expect(200);
    expect(await dbGet(`SELECT xp, level FROM users WHERE id = ?`, [id])).toEqual({ xp: 105, level: 2 });
  });

  it('gives no xp for a failed purchase', async () => {
    const itemId = await seedItem({ price: 999999 });
    const { agent, id } = await registerAndLogin(app);
    await agent.post('/api/buy-item').send({ itemId }).expect(400);
    expect((await dbGet(`SELECT xp FROM users WHERE id = ?`, [id])).xp).toBe(0);
  });

  it('gives both sides 10 xp when a trade is accepted, none when declined', async () => {
    const { agent: a, id: aId } = await registerAndLogin(app);
    const { agent: b, id: bId, username: bn } = await registerAndLogin(app);
    await a.post('/api/trade/send').send({ receiverName: bn, senderItems: [], senderRobux: 1 }).expect(200);
    await a.post('/api/trade/send').send({ receiverName: bn, senderItems: [], senderRobux: 1 }).expect(200);
    const [t1, t2] = [await dbGet(`SELECT id FROM trades WHERE id = 1`), await dbGet(`SELECT id FROM trades WHERE id = 2`)];
    await b.post('/api/trade/respond').send({ tradeId: t1.id, action: 'accept' }).expect(200);
    await b.post('/api/trade/respond').send({ tradeId: t2.id, action: 'decline' }).expect(200);
    expect((await dbGet(`SELECT xp FROM users WHERE id = ?`, [aId])).xp).toBe(10);
    expect((await dbGet(`SELECT xp FROM users WHERE id = ?`, [bId])).xp).toBe(10);
  });
});

describe('premium buff', () => {
  it('hasPremium is true only while premium_until is in the future', async () => {
    const { id } = await registerAndLogin(app);
    expect(await app.hasPremium(id)).toBe(false);
    await givePremium(id);
    expect(await app.hasPremium(id)).toBe(true);
    await dbRun(`UPDATE users SET premium_until = datetime('now', '-1 minute') WHERE id = ?`, [id]);
    expect(await app.hasPremium(id)).toBe(false);
  });

  it('pays 1.5x for a limited and retires that copy', async () => {
    const itemId = await seedItem({ price: 40, item_type: 'Limited', copies_left: 10 });
    const { agent, id } = await registerAndLogin(app);
    await agent.post('/api/buy-item').send({ itemId }).expect(200);
    await givePremium(id);
    const before = (await dbGet(`SELECT robux FROM users WHERE id = ?`, [id])).robux;
    const res = await agent.post('/api/sell-item').send({ itemId }).expect(200);
    expect(res.body.payout).toBe(60);
    expect((await dbGet(`SELECT robux FROM users WHERE id = ?`, [id])).robux).toBe(before + 60);
    expect((await dbGet(`SELECT copies_left FROM catalog WHERE id = ?`, [itemId])).copies_left).toBe(9);
  });

  it('pays normal price for non-limited items even with premium (no buy/sell loop)', async () => {
    const itemId = await seedItem({ price: 40 });
    const { agent, id } = await registerAndLogin(app);
    await givePremium(id);
    await agent.post('/api/buy-item').send({ itemId }).expect(200);
    expect((await agent.post('/api/sell-item').send({ itemId })).body.payout).toBe(40);
  });

  it('without premium a limited sells at price and its copy returns to the catalog', async () => {
    const itemId = await seedItem({ price: 40, item_type: 'Limited', copies_left: 10 });
    const { agent } = await registerAndLogin(app);
    await agent.post('/api/buy-item').send({ itemId }).expect(200);
    expect((await agent.post('/api/sell-item').send({ itemId })).body.payout).toBe(40);
    expect((await dbGet(`SELECT copies_left FROM catalog WHERE id = ?`, [itemId])).copies_left).toBe(10);
  });
});
