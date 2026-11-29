'use strict';
const request = require('supertest');
const { dbRun } = require('./db');

let counter = 0;

// Registers a fresh user and returns a logged-in supertest agent (it keeps the session cookie).
async function registerAndLogin(app) {
  const username = `u${process.pid}_${++counter}`;
  const password = 'test-password-123';
  const agent = request.agent(app);
  await agent.post('/api/register').send({ username, password, agreedToTos: true }).expect(200);
  await agent.post('/api/login').send({ username, password }).expect(200);
  const { user } = (await agent.get('/api/user')).body;
  return { agent, username, id: user.id, user };
}

async function registerAdmin(app) {
  const result = await registerAndLogin(app);
  await dbRun(`UPDATE users SET is_admin = 1 WHERE id = ?`, [result.id]);
  return result;
}

module.exports = { registerAndLogin, registerAdmin };
