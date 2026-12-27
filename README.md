# 5thSave

5thSave is a goal-oriented savings and budget tracking application designed to gamify the saving process. Users set financial limits for specific goals and are rewarded with virtual vouchers when they maintain a high savings percentage.

## 🚀 Core Features

- **Savings Goals**: Create personalized savings goals with defined limits and timeframes.
- **Shopping Simulation**: A built-in shop to simulate real-world spending. Every purchase is linked to a goal and tracked in a transaction ledger.
- **Gamified Rewards**: Automated reward system that grants vouchers (e.g., Flipkart, Amazon, Makemytrip) based on saving milestones (25%, 50%, 75%, 100%).
- **Social Circles**: Join peer circles to compare saving progress via leaderboards and invite friends using unique tokens.
- **Time Progression**: A "Time Skip" feature to simulate the passage of weeks or months to see how savings accumulate over time.

## 🛠 Tech Stack

- **Frontend**: React, Axios, Recharts (for budget visualization).
- **Backend**: Node.js, Express.js.
- **Database**: PostgreSQL.
- **Authentication**: JWT session stored in an `httpOnly`, `SameSite=Lax` cookie, with bcryptjs for password hashing (requests may also send `Authorization: Bearer <token>`).

## 📦 Getting Started

### 1. Install
```bash
npm install        # npm workspaces: installs backend + frontend
```

### 2. Database
With Docker (optional, gives you a local Postgres on port 5432):
```bash
docker compose up -d db
```
Or use your own PostgreSQL server:
```bash
createdb 5thsave
```
Then configure and initialise:
```bash
cp backend/.env.example backend/.env   # then edit DATABASE_URL + JWT_SECRET
npm run db:init                        # applies init.sql + the migration
```
`db:init` is safe to re-run; both SQL files use `IF NOT EXISTS` / upserts.

### 3. Backend
```bash
npm start          # http://localhost:3000
npm test           # backend smoke suite (port 3457, cleans up after itself)
```

### 4. Frontend
```bash
npm run dev        # http://localhost:5173
```
The frontend calls `/api`, which Vite proxies to `http://localhost:3000`. If the
backend uses another port, set `VITE_DEV_API_URL` in `frontend/.env` (see
`frontend/.env.example`).

## ▲ Deploying to Vercel

This repository deploys as a single Vercel **Services** project. Vercel detects
the separate frontend and backend apps, so `vercel.json` declares both services
and the public routing between them.

| Service | Root | Framework | Behavior |
| --- | --- | --- | --- |
| `frontend` | `frontend/` | Vite | Builds to `dist/`; serves the SPA with a `/index.html` fallback |
| `backend` | `backend/` | Express | Runs `backend/index.js` as a Vercel Function |

Top-level rewrites send `/api` and `/api/*` to `backend`; every other path goes
to `frontend`. Services receive the original path, so `backend/index.js` keeps
its `/api` prefix-stripping middleware.

### Steps

1. **Create a hosted PostgreSQL database** (Neon, Supabase, Vercel Postgres, etc.)
   and copy its **pooled** connection string. Serverless functions open many
   short-lived connections, so the pooler endpoint is strongly recommended.
2. **Apply the schema** from your machine:
   ```bash
   DATABASE_URL='postgres://...' npm run db:init
   ```
3. **Import the repo into Vercel** with the **repository root** as the Root
   Directory (not `backend` or `frontend`). If the import screen asks for a
   framework, choose **Services**; `vercel.json` supplies the per-service
   install/build settings.
4. **Set environment variables** in Project → Settings → Environment Variables:
   | Variable | Required | Notes |
   | --- | --- | --- |
   | `DATABASE_URL` | yes | Hosted Postgres connection string (prefer the pooler). `POSTGRES_URL` also works. |
   | `JWT_SECRET` | yes | Long random value; changing it invalidates existing sessions |
   | `CORS_ORIGIN` | no | Only needed if the frontend is on another origin |
   | `DATABASE_SSL` | no | Set `true` only for a self-signed provider certificate |
   | `PG_POOL_MAX` | no | Pool size per function instance (default 5) |
5. **Deploy**, then check `https://<your-app>.vercel.app/api/health`. It should
   return `{"status":"ok","database":"up","config":{"jwtSecret":true,...}}`.
   A broken deployment now explains itself: `missing` lists absent env vars, and
   database connection errors are logged server-side for the platform logs.

> If you are upgrading an existing database, re-run `npm run db:init` (with the
> hosted `DATABASE_URL`) before deploying so the new unique reward index is
> created; the endpoint logic works without it, but the index prevents duplicate
> reward rows under concurrent completion requests.

> Environment variable changes only apply to **new** deployments. After editing
> `JWT_SECRET` or `DATABASE_URL` in the dashboard, redeploy the project (Deployments
> → ⋯ → Redeploy). The function no longer calls `process.exit()` when config is
> missing, so `/api/health` reports the problem instead of returning Vercel's
> opaque `FUNCTION_INVOCATION_FAILED`.

### Verify locally before deploying

```bash
npm test             # API logic (46 checks)
npm run test:deploy  # production build + Vercel-style /api routing + SPA fallback
npm run test:live    # auth + a protected route against the deployed URL
```

`test:deploy` builds the frontend, serves `frontend/dist` with the same SPA
fallback as the Vercel frontend service, and routes `/api/*` through the actual
Express backend service.

`test:live` defaults to `https://5thsave.vercel.app`; pass another origin as the
first argument (`npm run test:live -- https://preview.vercel.app`). It creates a
throwaway user, so run it against a non-critical environment.

### Authentication model

- `POST /api/auth/register` and `/api/auth/login` sign a 24h JWT and set it in an
  `httpOnly` cookie. The token is **not** returned to the browser, so no session
  data lives in `localStorage`.
- `GET /api/auth/me` rehydrates the session on page load.
- `POST /api/auth/logout` clears the cookie.
- Login/register are rate limited (30 attempts / 15 min per instance).
- If a frontend is hosted on another origin, set `CORS_ORIGIN` (comma-separated)
  so the API replies with `Access-Control-Allow-Credentials` and the cookie can
  be sent cross-site.

### Notes

- Frontend API calls use the relative base `/api`, so no `VITE_API_URL` is
  needed on Vercel. Set it only for a split frontend/API deployment.
- Use the provider's pooled connection string (Neon `-pooler`, Supabase port
  `6543`, etc.) to avoid exhausting Postgres connections as functions scale.

## 📊 Database Schema
The project uses a relational structure to ensure transaction integrity:
- `users`: User profiles and credentials.
- `savings_goals`: Target limits and status.
- `transaction_ledger`: Append-only log of all spends and saves.
- `rewards`: Record of checkpoints reached and vouchers earned.
- `peer_circles` & `circle_members`: Social grouping and membership.
- `products` & `orders`: Catalog and purchase history for the shopping simulation.
