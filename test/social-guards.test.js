'use strict';
import { describe, it, expect, beforeEach } from 'vitest';
const { app, resetDatabase, dbGet } = require('./helpers/db');
const { registerAndLogin } = require('./helpers/auth');

beforeEach(async () => { await resetDatabase(); });

describe('social guards', () => {
  it('profiles count followers and following separately', async () => {
    const { agent: a, id: aId } = await registerAndLogin(app);
    const { id: bId } = await registerAndLogin(app);
    await a.post(`/api/follow/${bId}`).expect(200);
    expect((await a.get(`/api/user/${aId}`)).body.user).toMatchObject({ followers: 0, following_count: 1 });
    expect((await a.get(`/api/user/${bId}`)).body.user).toMatchObject({ followers: 1, following_count: 0 });
  });

  it('only the receiver can accept a friend request', async () => {
    const { agent: a } = await registerAndLogin(app);
    const { id: bId } = await registerAndLogin(app);
    const { agent: c } = await registerAndLogin(app);
    await a.post(`/api/friend/request/${bId}`).expect(200);
    const reqRow = await dbGet(`SELECT id FROM friend_requests`);
    await c.post(`/api/friend/accept/${reqRow.id}`).expect(404);
    await a.post(`/api/friend/accept/${reqRow.id}`).expect(404);
  });

  it('blocks a second request while one is pending, in either direction', async () => {
    const { agent: a, id: aId } = await registerAndLogin(app);
    const { agent: b, id: bId } = await registerAndLogin(app);
    await a.post(`/api/friend/request/${bId}`).expect(200);
    await a.post(`/api/friend/request/${bId}`).expect(400);
    await b.post(`/api/friend/request/${aId}`).expect(400);
  });

  it("can't delete someone else's post, and deleted posts leave the feed", async () => {
    const { agent: a } = await registerAndLogin(app);
    const { agent: b } = await registerAndLogin(app);
    const { post } = (await a.post('/api/posts').send({ body: 'mine' })).body;
    await b.delete(`/api/posts/${post.id}`).expect(404);
    await a.delete(`/api/posts/${post.id}`).expect(200);
    expect((await b.get('/api/feed')).body.posts).toHaveLength(0);
    await b.post(`/api/posts/${post.id}/like`).expect(404);
  });

  it('counts likes once per user', async () => {
    const { agent: a } = await registerAndLogin(app);
    const { post } = (await a.post('/api/posts').send({ body: 'x' })).body;
    await a.post(`/api/posts/${post.id}/like`);
    const res = await a.post(`/api/posts/${post.id}/like`);
    expect(res.body.likes).toBe(1);
  });

  it('still rejects form-encoded posts (CSRF guard)', async () => {
    const { agent } = await registerAndLogin(app);
    const { id: other } = await registerAndLogin(app);
    await agent.post(`/api/follow/${other}`).type('form').send('').expect(415);
  });
});
