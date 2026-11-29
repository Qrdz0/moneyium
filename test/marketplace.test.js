'use strict';
import { describe, it, expect, beforeEach } from 'vitest';
const { app, resetDatabase, dbRun, dbGet } = require('./helpers/db');
const { registerAndLogin, registerAdmin } = require('./helpers/auth');

beforeEach(async () => { await resetDatabase(); });

async function seedItem({ price = 50, creatorId = 1, itemType = 'None' } = {}) {
  const { lastID } = await dbRun(
    `INSERT INTO catalog (asset_id, custom_name, asset_image, description, price, category, item_type, total_copies, copies_left, creator_id)
     VALUES ('1', 'Item', 'http://x', '', ?, 'Hats', ?, 10, 10, ?)`,
    [price, itemType, creatorId]
  );
  return lastID;
}
const robux = async id => (await dbGet(`SELECT robux FROM users WHERE id = ?`, [id])).robux;
const vault = async () => (await dbGet(`SELECT balance FROM server_vault WHERE id = 1`)).balance;

describe('marketplace tax', () => {
  it('sends 10% to the vault and 90% to the creator', async () => {
    const { id: creator } = await registerAndLogin(app);
    const { agent: buyer, id: buyerId } = await registerAndLogin(app);
    const itemId = await seedItem({ price: 55, creatorId: creator });
    await buyer.post('/api/buy-item').send({ itemId }).expect(200);
    expect(await vault()).toBe(5);                 // floor(5.5)
    expect(await robux(creator)).toBe(100 + 50);
    expect(await robux(buyerId)).toBe(100 - 55);
  });

  it('free items add nothing to the vault', async () => {
    const { agent } = await registerAndLogin(app);
    const itemId = await seedItem({ price: 0 });
    await agent.post('/api/buy-item').send({ itemId }).expect(200);
    expect(await vault()).toBe(0);
  });

  it('a failed purchase pays no one', async () => {
    const { id: creator } = await registerAndLogin(app);
    const { agent } = await registerAndLogin(app);
    const itemId = await seedItem({ price: 5000, creatorId: creator });
    await agent.post('/api/buy-item').send({ itemId }).expect(400);
    expect(await vault()).toBe(0);
    expect(await robux(creator)).toBe(100);
  });

  it('vault balance is admin only', async () => {
    const { agent: admin } = await registerAdmin(app);
    const { agent: user } = await registerAndLogin(app);
    await user.get('/api/admin/vault').expect(403);
    expect((await admin.get('/api/admin/vault').expect(200)).body.balance).toBe(0);
  });
});

describe('trade hold', () => {
  async function tradeItemFromAtoB() {
    const itemId = await seedItem({ price: 10 });
    const a = await registerAndLogin(app);
    const b = await registerAndLogin(app);
    await a.agent.post('/api/buy-item').send({ itemId }).expect(200);
    await a.agent.post('/api/trade/send').send({ receiverName: b.username, senderItems: [itemId], senderRobux: 0 }).expect(200);
    const trade = await dbGet(`SELECT id FROM trades`);
    await b.agent.post('/api/trade/respond').send({ tradeId: trade.id, action: 'accept' }).expect(200);
    return { itemId, a, b, tradeId: trade.id };
  }

  it('sets a 24 hour hold on accept', async () => {
    const { tradeId } = await tradeItemFromAtoB();
    const t = await dbGet(`SELECT (julianday(hold_until) - julianday('now')) * 24 AS hours FROM trades WHERE id = ?`, [tradeId]);
    expect(t.hours).toBeGreaterThan(23.9);
    expect(t.hours).toBeLessThanOrEqual(24);
  });

  it('blocks re-trading a held item, with the exact message', async () => {
    const { itemId, a, b } = await tradeItemFromAtoB();
    const res = await b.agent.post('/api/trade/send').send({ receiverName: a.username, senderItems: [itemId], senderRobux: 0 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('You cannot trade items that are currently on trade hold.');
  });

  it('allows it once the hold has passed, and never blocks robux-only trades', async () => {
    const { itemId, a, b, tradeId } = await tradeItemFromAtoB();
    await b.agent.post('/api/trade/send').send({ receiverName: a.username, senderItems: [], senderRobux: 1 }).expect(200);
    await dbRun(`UPDATE trades SET hold_until = datetime('now', '-1 minute') WHERE id = ?`, [tradeId]);
    await b.agent.post('/api/trade/send').send({ receiverName: a.username, senderItems: [itemId], senderRobux: 0 }).expect(200);
  });

  it('does not hold items the sender gave away, only what they received', async () => {
    const itemId = await seedItem({ price: 10 });
    const { a, b } = await tradeItemFromAtoB();
    await a.agent.post('/api/buy-item').send({ itemId }).expect(200);
    await a.agent.post('/api/trade/send').send({ receiverName: b.username, senderItems: [itemId], senderRobux: 0 }).expect(200);
  });
});
