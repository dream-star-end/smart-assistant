#!/usr/bin/env node
/**
 * 存量网站封面幂等补截运维脚本（Master 侧本地落盘）。
 *
 * 读取 PostgreSQL `user_sites`（跳过 visibility='disabled'），对尚无
 * `$OPENCLAUDE_HOME/site-thumbnails/<siteId>.webp` 的站点（或传入 `--force`）
 * 以最大并发 2 截取 1280×800 → 640×400 WebP 封面。
 * 若配置了 `OC_SITES_EDGE_SECRET`，通过 `/__oc_site_preview_bootstrap` 绕过口令保护并跳过 Edge PV 统计。
 *
 * 用法：
 *   node scripts/backfill-site-thumbnails.mjs [--force] [--dry-run] [--slug=my-site] [--concurrency=2]
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveBrowserExecutable } from "./lib/resolve-browser.mjs";

const require = createRequire(import.meta.url);

function parseArgs(argv) {
  const opts = { force: false, dryRun: false, slug: null, concurrency: 2 };
  for (const arg of argv) {
    if (arg === "--force") opts.force = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg.startsWith("--slug=")) opts.slug = arg.slice("--slug=".length).trim() || null;
    else if (arg.startsWith("--concurrency=")) {
      const n = Number.parseInt(arg.slice("--concurrency=".length), 10);
      if (Number.isInteger(n) && n >= 1 && n <= 4) opts.concurrency = n;
    }
  }
  return opts;
}

function signPreviewBootToken({ secret, siteId, slug, parentOrigin, aclVersion, expSec }) {
  const payload = {
    v: 2,
    kind: "boot",
    siteId,
    slug,
    parentOrigin,
    aclVersion: Math.max(1, Math.trunc(aclVersion || 1)),
    nonce: randomBytes(16).toString("hex"),
    expSec: Math.trunc(expSec),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const key = createHmac("sha256", secret).update("oc-site-preview-token-v2").digest();
  const sig = createHmac("sha256", key).update(payloadB64, "utf8").digest("hex");
  return `${payloadB64}.${sig}`;
}

function writeAtomic(filePath, data) {
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, data);
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function hasCurrentThumbnail(dir, siteId, revision) {
  const webp = join(dir, `${siteId}.webp`);
  const metaPath = join(dir, `${siteId}.meta.json`);
  if (!existsSync(webp) || !existsSync(metaPath)) return false;
  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    return typeof meta.revision === "number" && meta.revision >= revision;
  } catch {
    return false;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dbUrl = process.env.DATABASE_URL?.trim();
  if (!dbUrl) {
    console.error("ERROR: DATABASE_URL is required");
    process.exit(1);
  }
  const baseDomain = (process.env.OC_SITES_BASE_DOMAIN || "congjianai.com").trim();
  const edgeSecret = (process.env.OC_SITES_EDGE_SECRET || "").trim();
  const ocHome = process.env.OPENCLAUDE_HOME?.trim() || join(homedir(), ".openclaude");
  const storageDir = join(ocHome, "site-thumbnails");
  mkdirSync(storageDir, { recursive: true });

  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: dbUrl });

  let rows;
  try {
    const sql = opts.slug
      ? `SELECT id, slug, visibility, edge_revision, preview_acl_version FROM user_sites WHERE slug = $1 AND visibility <> 'disabled'`
      : `SELECT id, slug, visibility, edge_revision, preview_acl_version FROM user_sites WHERE visibility <> 'disabled' ORDER BY updated_at DESC`;
    const res = await pool.query(sql, opts.slug ? [opts.slug] : []);
    rows = res.rows;
  } finally {
    await pool.end();
  }

  const todo = rows.filter((row) => opts.force || !hasCurrentThumbnail(storageDir, row.id, Number(row.edge_revision || 1)));
  console.log(`[backfill] total=${rows.length} todo=${todo.length} dir=${storageDir} dryRun=${opts.dryRun}`);
  if (opts.dryRun || todo.length === 0) {
    for (const row of todo) {
      console.log(`  would capture: ${row.slug} (${row.id}, rev=${row.edge_revision})`);
    }
    return;
  }

  const executablePath = process.env.OC_SITES_THUMB_BROWSER?.trim() || resolveBrowserExecutable();
  const { chromium } = require("playwright-core");
  const sharp = require("sharp");

  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--mute-audio"],
  });

  let okCount = 0;
  let failCount = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < todo.length) {
      const row = todo[cursor++];
      const siteId = String(row.id);
      const slug = String(row.slug);
      const revision = Number(row.edge_revision || 1);
      const siteOrigin = `https://${slug}.${baseDomain}`;
      const targetUrl = edgeSecret
        ? `${siteOrigin}/__oc_site_preview_bootstrap?code=${encodeURIComponent(
            signPreviewBootToken({
              secret: edgeSecret,
              siteId,
              slug,
              parentOrigin: siteOrigin,
              aclVersion: Number(row.preview_acl_version || 1),
              expSec: Math.floor(Date.now() / 1000) + 120,
            }),
          )}`
        : `${siteOrigin}/`;

      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 1,
        reducedMotion: "reduce",
      });
      try {
        const page = await context.newPage();
        try {
          await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 8000 });
        } catch {
          if (page.url() === "about:blank") {
            await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 8000 });
          }
        }
        await page.waitForTimeout(300);
        const png = await page.screenshot({ type: "png", fullPage: false });
        const webp = await sharp(png)
          .resize(640, 400, { fit: "cover", position: "top" })
          .webp({ quality: 82 })
          .toBuffer();
        const sha256 = createHash("sha256").update(webp).digest("hex");
        const meta = {
          revision,
          capturedAt: new Date().toISOString(),
          sha256,
          contentType: "image/webp",
          sizeBytes: webp.length,
        };
        writeAtomic(join(storageDir, `${siteId}.webp`), webp);
        writeAtomic(join(storageDir, `${siteId}.meta.json`), JSON.stringify(meta));
        okCount += 1;
        console.log(`[ok] ${slug} (${webp.length}B, rev=${revision})`);
      } catch (err) {
        failCount += 1;
        console.error(`[fail] ${slug}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        await context.close().catch(() => undefined);
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(opts.concurrency, todo.length) }, () => worker()));
  } finally {
    await browser.close().catch(() => undefined);
  }
  console.log(`[backfill] done ok=${okCount} fail=${failCount}`);
  if (failCount > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
