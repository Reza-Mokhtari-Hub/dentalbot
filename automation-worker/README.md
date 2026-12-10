# Dentalfy Standalone AI Blog Automation Bot (`automation-worker`)

Completely independent Cloudflare application powering the Dentalfy AI Editorial Automation Bot and its standalone Persian RTL management dashboard.

It connects to your **existing** Dentalfy site (`https://dentalfy.ir`) in either `author_session` mode (using a dedicated bot author account on Dentalfy) or `automation_token` mode (`POST https://dentalfy.ir/api/automation/posts` via a `dfy_live_...` token), submitting articles as `pending` or `draft` with idempotency keys.

> **Image-Upload Auth Requirement:** Uploading featured images (`POST /api/media/upload`) and updating existing posts requires an active **`author_session`** (a dedicated low-privilege Dentalfy author account connected in the dashboard). `automation_token` (`dfy_live_...`) mode does **not** permit `POST /api/media/upload`. Never store your personal human admin credentials — create a dedicated bot author account on Dentalfy instead.

## Architecture & Cloudflare Plan Notes
- **Cloudflare Workers + Workers Static Assets**: Serves both the Worker API (`/api/v1/*`, `/health`) and the built standalone React RTL Bot Dashboard (`../dist`). Can also be deployed separately via Cloudflare Pages + Worker if preferred.
- **Cloudflare D1**: Persistent automation state across **10+ additive SQL migrations** (`0001_init.sql` through `0010_database_storage_cleanup.sql` and newer in `automation-worker/migrations/`), storing editorial tables, bot users/sessions, logs, weekly reports, AI routing/health, job step checkpoints, quality explainability, and AES-256-GCM encrypted provider keys & Dentalfy credentials/sessions.
- **Cloudflare Cron Triggers**: Runs every 2 minutes (`*/2 * * * *`, configured in `wrangler.toml`) evaluating IANA timezone schedules, quiet hours, stalled-job recovery, and weekly performance reports in D1.
- **Cloudflare Queues (Optional)**: Commented in `wrangler.toml` (Workers Paid plan). If omitted, the Worker runs durably with D1 stage checkpoints and lease recovery.
- **Cloudflare Workers AI (Optional)**: Enable `[ai]` binding in `wrangler.toml` to run Workers AI models.

## Deployment Steps

1. **Build the standalone Bot Dashboard frontend** (from repository root):
   ```bash
   npm install
   npm run build
   ```
   This outputs the standalone Bot UI bundle to `../dist`.

2. **Install Worker dependencies**:
   ```bash
   cd automation-worker
   npm install
   ```

3. **Create Cloudflare D1 database**:
   ```bash
   npx wrangler d1 create dentalfy-automation-db
   ```
   Copy the returned `database_id` into `automation-worker/wrangler.toml`.

4. **Apply D1 database migrations**:
   ```bash
   npm run db:preflight:remote
   npx wrangler d1 migrations apply dentalfy-automation-db --remote
   ```
   (Applies all `0001_init.sql` through `0010+` migrations in `automation-worker/migrations/`.)

5. **Configure Dentalfy Connection (Token vs. Dedicated Author Session)**:
   - **Text-only (`automation_token`)**: Log into `https://dentalfy.ir` as Admin and generate an automation token (`dfy_live_...`) for the dedicated bot author (`ai-bot@dentalfy.ir`). Note that `POST /api/media/upload` is rejected in token-only mode.
   - **With Featured Image Uploads (`author_session`, recommended when images are enabled)**: Create a dedicated low-privilege bot author account on `https://dentalfy.ir` and connect it via the dashboard Author Connection screen. Do **not** use or store your personal main human admin email/password in this bot.

6. **Configure Cloudflare Secrets** (never commit secrets):
   ```bash
   openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_MASTER_KEY
   npx wrangler secret put DENTALFY_AUTOMATION_TOKEN
   # Optional: pre-seed bot dashboard login credentials (otherwise claim via First-Run Setup UI):
   npx wrangler secret put BOT_ADMIN_USERNAME
   npx wrangler secret put BOT_ADMIN_PASSWORD
   ```

7. **Deploy Worker + Static Dashboard**:
   ```bash
   npm run deploy
   ```

## Local Development & Verification
```bash
# Typecheck Worker
cd automation-worker && npm run typecheck

# Run full Worker unit & integration suite (Auth, Failover, Scheduler, Dedupe, Quality, Dentalfy Client)
npm test

# Start standalone Bot Dashboard + local D1 Worker bridge at http://localhost:3000
# (Local SQLite D1 DB and dev encryption key are stored under ./.data/)
cd .. && npm run dev
```
