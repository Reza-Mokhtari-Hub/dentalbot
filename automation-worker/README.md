# Dentalfy Standalone AI Blog Automation Bot (`automation-worker`)

Completely independent Cloudflare application powering the Dentalfy AI Editorial Automation Bot and its standalone Persian RTL management dashboard.

It connects to your **existing** Dentalfy site (`https://dentalfy.ir`) strictly via `POST https://dentalfy.ir/api/automation/posts` using a restricted `dfy_live_...` author token, submitting articles strictly as `pending` or `draft` with idempotency keys.

## Architecture & Cloudflare Plan Notes
- **Cloudflare Workers + Workers Static Assets**: Serves both the Worker API (`/api/v1/*`, `/health`) and the built standalone React RTL Bot Dashboard (`../dist`). Can also be deployed separately via Cloudflare Pages + Worker if preferred.
- **Cloudflare D1**: 24-table persistent automation state (`0001_init.sql` editorial tables + `0002_bot_auth.sql` standalone bot users/sessions), AES-256-GCM encrypted provider keys & Dentalfy token.
- **Cloudflare Cron Triggers**: Runs every 15 minutes (`*/15 * * * *`) evaluating IANA timezone schedules & quiet hours stored in D1.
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
   npx wrangler d1 migrations apply dentalfy-automation-db --remote
   ```
   (Both `0001_init.sql` and `0002_bot_auth.sql` will be applied.)

5. **Create Restricted AI Writer Token in existing `https://dentalfy.ir` Admin Panel**:
   - Log into `https://dentalfy.ir` as Admin and generate an automation token (`dfy_live_...`) for the dedicated bot author (`ai-bot@dentalfy.ir`, scope `posts:create`).
   - Do **not** use or store your main human Dentalfy login email/password in this bot.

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
cd .. && npm run dev
```
