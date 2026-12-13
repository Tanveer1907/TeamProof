# TeamProof 2.0

TeamProof 2.0 is a modular MERN monorepo for academic project contribution tracking, evidence verification, Project DNA versioning, independent review, and private contribution passports.

## Structure

- `apps/api` — Express 4 + Mongoose API server, controllers, models, services, and Vitest test suite (`@teamproof/api`)
- `apps/web` — React 18 + Vite + Tailwind CSS frontend (`@teamproof/web`)
- `packages/shared` — Shared role, status, and domain constants (`@teamproof/shared`)
- `scripts` — Environment initialization, database check, API module validation, and smoke-check scripts

## Prerequisites

- Node.js 22+ and npm 10+
- MongoDB 7.0+ (local standalone instance)

## Installation & Configuration

1. Install dependencies from the repository root using the lockfile:

   ```bash
   npm ci
   ```

2. Create a local `.env` from `.env.example` (never commit `.env` or real credentials):

   ```bash
   cp .env.example .env
   ```

   Or generate the local `.env` placeholders with:

   ```bash
   node scripts/init.mjs
   ```

## Scripts

- **Verify database connection**: `node scripts/check.mjs`
- **Seed local development data**: `npm run seed`
- **Start API and web dev servers**: `npm run dev`
- **Build shared, API, and web workspaces**: `npm run build`
- **Run automated test suite**: `npm test`
