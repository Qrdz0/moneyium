<h1 align="center">Moneyium</h1>

<p align="center">An educational Roblox revival sandbox for learning backend security, databases and virtual economies</p>

<p align="center">
  <img alt="Status: educational sandbox" src="https://img.shields.io/badge/status-educational%20sandbox-3f3f46?style=flat-square">
  <img alt="Node.js and Express" src="https://img.shields.io/badge/node-express-3f3f46?style=flat-square&logo=node.js&logoColor=white">
  <img alt="SQLite" src="https://img.shields.io/badge/db-sqlite-3f3f46?style=flat-square&logo=sqlite&logoColor=white">
  <img alt="Tests: Vitest and Supertest" src="https://img.shields.io/badge/tests-vitest%20%2B%20supertest-3f3f46?style=flat-square&logo=vitest&logoColor=white">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-3f3f46?style=flat-square">
</p>

---

> **Educational Purpose Only: This is a sandbox project built to learn full-stack security, SQLite transactions, and authentication. It is not a commercial product.**
>
> What it shows: anti-dupe SQL transactions (`BEGIN IMMEDIATE`), bcrypt password auth and a Vitest test suite with race-condition cases.

Moneyium is a from-scratch Roblox revival platform I build to learn how sites like this handle accounts, a virtual currency, limited items and trading on the backend. It uses no leaked source code.

**It is a learning project, not a public service.** It is not affiliated with Roblox Corporation.

It is built by a human developer (money) with AI as a co-developer: I set the direction and architecture and do the debugging, the AI helps write code.

> **To the Hexium community:** I have no plans to launch my own revival. Moneyium is a personal sandbox where I break things to learn how to fix them. Hexium is my home.

## Security

- **Passwords.** Hashed with `bcrypt`, cost set by `BCRYPT_ROUNDS` (minimum 10, default 12).
- **Sessions.** `express-session` with `HttpOnly`, `SameSite=Lax` cookies, `Secure` in production.
- **Secrets from the environment.** `SESSION_SECRET` and `ROBLOX_SYSTEM_PASSWORD` are read from `.env`. In development a random value is generated if they are missing.
- **Race-safe economy.** Buying, selling, equipping and accepting trades run inside a `BEGIN IMMEDIATE` SQLite transaction. The write lock is taken first, so two parallel requests can't buy the last copy twice or spend the same item twice.
- **SQL injection.** All queries are parameterised. Admin routes that pick a column, such as which currency to give, check it against an allow-list first.
- **Rate limits and headers.** `express-rate-limit` on login, trades, writes and admin routes, plus `helmet` security headers.
- **CSRF.** Every `POST`, `PUT`, `PATCH` and `DELETE` must be `Content-Type: application/json`, which a cross-site HTML form can't send.

## Features

- **Accounts and profiles.** Registration, login, editable bio, RAP totals and equipped items.
- **Economy.** Robux and Tix balances in SQLite. New users start with 100 Robux.
- **Catalog.** Admins add items by Roblox asset ID. The server fetches name and thumbnail with `axios`. Items can be free, limited or unlimited and can be sold back.
- **Serialized limiteds.** Every copy of a limited gets a serial number. A system account named `ROBLOX` owns serial #1.
- **Trading.** Offer and request items and Robux in both directions, then accept or decline.
- **Games.** Admins upload games with a name, description, thumbnail and `.rbxl` link.
- **Admin panel.** List users, view transactions, give currency, toggle permissions, upload items and games.

## Tests

The `*.test.js` files use Vitest and Supertest against an in-memory SQLite database (`:memory:`), so a real database is never touched. They include adversarial cases:

| File | Covers |
| :--- | :----- |
| `economy.test.js` | Buying, selling, equipping, buying the last copy of a limited in parallel, double-selling |
| `trade.test.js` | Sending, accepting, declining, double-accept, accepting after the sender sold the item |
| `admin.test.js` | Admin-only access, giving currency, SQL injection in column names, an admin demoting themself |
| `social.test.js` | Follows, friend requests and posts, written ahead of the social routes |

**Current status:** the shared `helpers/` modules and the `vitest` and `supertest` dev dependencies are not committed yet, and the social routes are not in `server.js` yet. Until they are, `npm test` does not run the suite.

## Tech stack

| Layer | Technology |
| :--- | :--------- |
| Backend | Node.js, Express 5 |
| Database | SQLite (`sqlite3`) |
| Auth | bcrypt, express-session |
| Security | helmet, express-rate-limit, JSON-only CSRF guard |
| Tests | Vitest, Supertest |
| Frontend | Vanilla HTML, CSS and JavaScript |

## Run it locally

Requires Node.js 18 or later.

```bash
git clone https://github.com/Qrdz0/moneyium.git
cd moneyium
npm install
node server.js
```

Open http://localhost:3000. The SQLite file `database.db` is created on first start.

Optional `.env` settings:

| Variable | Purpose |
| :------- | :------ |
| `SESSION_SECRET` | Session signing key, 16+ characters. Required when `NODE_ENV=production` |
| `ROBLOX_SYSTEM_PASSWORD` | Password for the `ROBLOX` system account, 16+ characters. Required in production |
| `BCRYPT_ROUNDS` | bcrypt cost, default 12 |
| `SESSION_TTL_HOURS` | How long a login lasts, default 168 (7 days) |
| `TRUST_PROXY` | Set to `true` behind a reverse proxy so rate limits see real client IPs |
| `PORT` | Defaults to 3000 |

## Project structure

```text
moneyium/
├── public/
│   ├── index.html     # Home, catalog, profile, inventory, avatar, games
│   └── admin.html     # Admin dashboard
├── server.js          # Express app, database setup and API routes
├── logger.js          # Debug request logger (not wired into server.js yet)
├── *.test.js          # Vitest + Supertest tests
└── package.json
```

`database.db` and `.env` are created locally and are gitignored.

## License

MIT. See [LICENSE](LICENSE).
