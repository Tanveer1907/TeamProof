# TeamProof 2.0

TeamProof 2.0 is a modular MERN monorepo for academic project contribution tracking, evidence verification, Project DNA versioning, independent faculty evaluation, and private contribution passports.

## Structure

- `apps/api` — Express 4 + Mongoose API server, controllers, models, services, and Vitest test suite (`@teamproof/api`)
- `apps/web` — React 18 + Vite + Tailwind CSS frontend (`@teamproof/web`)
- `packages/shared` — Shared role, status, and domain constants (`@teamproof/shared`)
- `scripts` — Environment initialization, database check, API module validation, and migration/smoke scripts

## Database Architecture (Single Atlas Database)

- **Application Runtime (Development & Production):** Connects exclusively to MongoDB Atlas database **`teamproof_v2`** over TLS (`mongodb+srv://` or `tls=true`). There is **no** `TEAMPROOF_DB_MODE` switching and **no** fallback to local MongoDB or `teamproof`. Startup fails closed if the effective database name is not strictly `teamproof_v2`.
- **Automated Tests (`NODE_ENV=test` / `VITEST=true`):** Run offline against the isolated disposable local database `teamproof_v2_test` (`127.0.0.1:27292`) and never connect to Atlas.

## Prerequisites

- Node.js 22+ and npm 10+
- MongoDB Atlas `teamproof_v2` credentials (for application runtime)
- Local MongoDB 7.0+ on `127.0.0.1:27292` (only for running the isolated Vitest suite)

## Configuration

### Local Development
1. Install dependencies:
   ```bash
   npm ci
   ```
2. Configure `.env.v2` (mode `0600`, gitignored) with `PORT=5092`, `CLIENT_URL=http://127.0.0.1:5192`, `GITHUB_MODE=live` (or `fixture`), `FIXTURE_PASSWORD`, `GITHUB_WEBHOOK_SECRET`, and GitHub App variables (`GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_PRIVATE_KEY`, `GITHUB_CALLBACK_URL`).
3. Configure `.env.v2.atlas` (mode `0600`, gitignored) with a `readWrite`-scoped `MONGODB_URI` pointing to **`teamproof_v2`**.

### Production
Set `NODE_ENV=production`, `PORT`, `CLIENT_URL` (HTTPS origin), `MONGODB_URI` (TLS + `teamproof_v2`), `GITHUB_MODE=live`, and the GitHub App credentials in the hosting environment. Never expose `.env*` files or use `0.0.0.0/0` on Atlas Network Access.

## Scripts

- **Verify Atlas `teamproof_v2` connection**: `node scripts/check.mjs`
- **Verify isolated CI/test DB**: `NODE_ENV=test VITEST=true node scripts/check.mjs`
- **Start API and web dev servers**: `npm run dev`
- **Build shared, API, and web workspaces**: `npm run build`
- **Run automated test suite (isolated fixture mode)**: `npm test`
