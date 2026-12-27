# 5thSave — Frontend

React 19 + Vite single-page frontend for 5thSave.

- Calls the API at `/api` (proxied to `http://localhost:3000` in dev by `vite.config.js`).
- Session state lives in an `httpOnly` cookie set by the backend; no token is stored in JavaScript.
- Pages: Dashboard (goals, rewards, charts), Buy (shop, cart, checkout), Report (spending breakdown), Circles (leaderboard, invites).

```bash
npm run dev      # http://localhost:5173 (backend must be running)
npm run build    # production bundle in dist/
npm run lint     # oxlint
```

See the root [README](../README.md) for setup, database, and deployment instructions.
