import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { createLocalNodeD1Database, ensureAutomationSeedData } from "./automation-worker/src/db/d1.ts";
import { handleWorkerRequest } from "./automation-worker/src/router.ts";
import type { WorkerEnv } from "./automation-worker/src/types.ts";

function ensureLocalDataDir(): string {
  const dataDir = path.resolve(process.cwd(), ".data");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return dataDir;
}

function resolveLocalDevKey(): string {
  if (process.env.ENCRYPTION_MASTER_KEY && process.env.ENCRYPTION_MASTER_KEY.trim().length >= 16) {
    return process.env.ENCRYPTION_MASTER_KEY.trim();
  }
  const dataDir = ensureLocalDataDir();
  const keyFile = path.join(dataDir, "dentalfy-bot-preview.key");
  if (fs.existsSync(keyFile)) {
    const existing = fs.readFileSync(keyFile, "utf8").trim();
    if (existing.length >= 16) return existing;
  }
  const generated = crypto.randomBytes(32).toString("base64");
  fs.writeFileSync(keyFile, generated, { mode: 0o600 });
  return generated;
}

export async function startBotHost() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  const dataDir = ensureLocalDataDir();
  const migrationsDir = path.resolve(process.cwd(), "automation-worker/migrations");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const combinedMigrations = migrationFiles
    .map((f) => fs.readFileSync(path.join(migrationsDir, f), "utf8"))
    .join("\n");
  const dbPath = process.env.LOCAL_AUTOMATION_D1_PATH || path.join(dataDir, "dentalfy-bot-d1.sqlite");
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = await createLocalNodeD1Database(dbPath, combinedMigrations);
  await ensureAutomationSeedData(db, {
    dentalfyBaseUrl: process.env.DENTALFY_BASE_URL || "https://dentalfy.ir",
    defaultLanguage: process.env.DEFAULT_LANGUAGE || "fa-IR",
    defaultTimezone: process.env.DEFAULT_TIMEZONE || "Asia/Tehran",
  });

  const workerEnv: WorkerEnv = {
    DB: db,
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    ENCRYPTION_MASTER_KEY: resolveLocalDevKey(),
    WORKER_ADMIN_HMAC_SECRET: process.env.WORKER_ADMIN_HMAC_SECRET,
    BOT_ADMIN_USERNAME: process.env.BOT_ADMIN_USERNAME,
    BOT_ADMIN_PASSWORD: process.env.BOT_ADMIN_PASSWORD,
    DENTALFY_AUTOMATION_TOKEN: process.env.DENTALFY_AUTOMATION_TOKEN,
    DENTALFY_BASE_URL: process.env.DENTALFY_BASE_URL || "https://dentalfy.ir",
    DEFAULT_LANGUAGE: process.env.DEFAULT_LANGUAGE || "fa-IR",
    DEFAULT_TIMEZONE: process.env.DEFAULT_TIMEZONE || "Asia/Tehran",
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
  };

  app.use(express.raw({ type: "*/*", limit: "10mb" }));

  // Forward /health and /api/* directly to the Cloudflare Worker router
  app.all(["/health", "/api/*"], async (req, res) => {
    try {
      const protocol = req.protocol || "http";
      const host = req.get("host") || "localhost:3000";
      const fullUrl = `${protocol}://${host}${req.originalUrl}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
      }
      const method = req.method.toUpperCase();
      const hasBody = method !== "GET" && method !== "HEAD" && Buffer.isBuffer(req.body) && req.body.length > 0;
      const webReq = new Request(fullUrl, {
        method,
        headers,
        body: hasBody ? new Uint8Array(req.body) : undefined,
      });

      const workerRes = await handleWorkerRequest(webReq, workerEnv);
      res.status(workerRes.status);
      workerRes.headers.forEach((val, key) => {
        res.setHeader(key, val);
      });
      const buf = Buffer.from(await workerRes.arrayBuffer());
      return res.send(buf);
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || "Local Worker runtime error" });
    }
  });

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    const indexHtml = path.join(distPath, "index.html");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      if (!fs.existsSync(indexHtml)) {
        return res.status(404).send("Run npm run build first.");
      }
      return res.sendFile(indexHtml);
    });
  }

  const PORT = Number(process.env.PORT || 3000);
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Dentalfy Standalone AI Automation Bot ready on http://0.0.0.0:${PORT}`);
  });
}

void startBotHost();
