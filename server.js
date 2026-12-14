import express from "express";
import fs, { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { BOT_POLL_SECONDS } from "./site/config.js";
import { exportSyncPayload, restoreSyncPayload } from "./site/sync.js";
import worker from "./site/worker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, "data");
mkdirSync(dataDir, { recursive: true });
const dbPath = path.join(dataDir, "bot.db");

class Stmt {
  constructor(db, sql, args = []) {
    this.db = db;
    this.sql = sql;
    this.args = args;
  }
  bind(...args) {
    return new Stmt(this.db, this.sql, args);
  }
  async all() {
    const rows = this.db.prepare(this.sql).all(...this.args);
    return { results: rows.map((row) => ({ ...row })), success: true, meta: {} };
  }
  async first() {
    const row = this.db.prepare(this.sql).get(...this.args);
    return row ? { ...row } : null;
  }
  async run() {
    const info = this.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
}

class D1 {
  constructor(filename) {
    this.db = new DatabaseSync(filename);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  }
  prepare(sql) {
    return new Stmt(this.db, sql);
  }
  async exec(text) {
    this.db.exec(text);
    return { count: 0, duration: 0 };
  }
  async batch(statements) {
    const out = [];
    for (const statement of statements) {
      out.push(await statement.run());
    }
    return out;
  }
}

const env = {
  DB: new D1(dbPath),
  FEED_CACHE_MS: 10000,
  ASSETS: {
    fetch: async () => new Response("Not Found", { status: 404 }),
  },
};

const app = express();
app.set("trust proxy", true);

app.get("/favicon.ico", (_req, res) => res.status(204).end());

app.get("/firebase-applet-config.json", (_req, res) => {
  res.setHeader("cache-control", "no-store");
  const configPath = path.join(__dirname, "firebase-applet-config.json");
  if (fs.existsSync(configPath)) {
    res.sendFile(configPath);
  } else {
    res.status(404).json({ error: "Firebase not configured" });
  }
});

app.use("/api", express.raw({ type: "*/*", limit: "2mb" }), async (req, res, next) => {
  try {
    const origin = `${req.protocol || "http"}://${req.get("host") || "localhost:3000"}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers || {})) {
      if (typeof v === "string") headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(", "));
    }
    const hasBody = req.method !== "GET" && req.method !== "HEAD" && Buffer.isBuffer(req.body) && req.body.length > 0;
    const webReq = new Request(new URL(req.originalUrl, origin).toString(), {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
    });
    const webRes = await worker.fetch(webReq, env);
    res.status(webRes.status);
    webRes.headers.forEach((value, key) => {
      if (key.toLowerCase() !== "content-length" && key.toLowerCase() !== "transfer-encoding") {
        res.setHeader(key, value);
      }
    });
    const body = Buffer.from(await webRes.arrayBuffer());
    res.send(body);
  } catch (err) {
    next(err);
  }
});

app.use(express.static(path.join(__dirname, "site", "public")));

const port = Number(process.env.PORT || 3000);
let tickRunning = false;

async function initSeedData() {
  try {
    const seedPath = path.join(__dirname, "site", "seed_portfolio.json");
    if (!fs.existsSync(seedPath)) return;
    const raw = fs.readFileSync(seedPath, "utf-8");
    const payload = JSON.parse(raw);
    const countRow = await env.DB.prepare("SELECT COUNT(*) AS count FROM bets").first();
    const existingCount = countRow ? Number(countRow.count) : 0;
    if (existingCount === 0 && payload && payload.bets && payload.bets.length > 0) {
      console.log(`Seeding initial portfolio from seed_portfolio.json (${payload.bets.length} bets)...`);
      await restoreSyncPayload(env, payload);
      console.log("Seeding complete.");
    }
  } catch (err) {
    console.warn("Seed portfolio warning:", err.message);
  }
}

async function persistSeedData() {
  try {
    const payload = await exportSyncPayload(env);
    if (payload && payload.bets && payload.bets.length > 0) {
      const seedPath = path.join(__dirname, "site", "seed_portfolio.json");
      fs.writeFileSync(seedPath, JSON.stringify(payload, null, 2));
    }
  } catch {
    // Non-fatal background persistence
  }
}

async function backgroundTick() {
  if (tickRunning) return;
  tickRunning = true;
  try {
    await worker.fetch(new Request(`http://127.0.0.1:${port}/api/tick`), env);
    await worker.fetch(new Request(`http://127.0.0.1:${port}/api/enrich`), env);
    await persistSeedData();
  } catch (err) {
    console.warn("Background tick error:", err.message);
  } finally {
    tickRunning = false;
  }
}

app.listen(port, "0.0.0.0", async () => {
  console.log(`Tennis Paper Bot listening on http://0.0.0.0:${port}`);
  await initSeedData();
  setTimeout(backgroundTick, 500);
  setInterval(backgroundTick, Math.max(15, BOT_POLL_SECONDS) * 1000);
});
