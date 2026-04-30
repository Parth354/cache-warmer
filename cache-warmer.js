#!/usr/bin/env node

/**
 * WordPress Cache Warmer
 * Pre-warms Cloudflare + WordPress caches by crawling sitemap URLs
 * Usage: node cache-warmer.js --config config.json
 *        node cache-warmer.js --site https://example.com
 */

const https = require("https");
const http = require("http");
const { URL } = require("url");
const fs = require("fs");
const path = require("path");
const { parseArgs } = require("util");

// ─── ANSI Colors ────────────────────────────────────────────────────────────
const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  gray: "\x1b[90m",
  bgGreen: "\x1b[42m",
  bgRed: "\x1b[41m",
  bgYellow: "\x1b[43m",
  white: "\x1b[37m",
};

// ─── Default Config ──────────────────────────────────────────────────────────
const DEFAULT_CONFIG = {
  site: null,
  sitemap_path: "/sitemap.xml",
  user_agent: "CacheWarmerBot/1.0",
  concurrency: 3,
  timeout_ms: 5000,
  retry_attempts: 2,
  retry_delay_ms: 1000,
  rate_limit_rps: 10,
  respect_robots_txt: true,
  use_head_requests: false,
  priority_paths: ["/", "/blog", "/about", "/contact"],
  exclude_patterns: [],
  logging: true,
  log_file: null,
  cloudflare: {
    enabled: false,
    zone_id: null,
    api_token: null,
    cache_tags: [],
    purge_before_warm: false,
  },
  output: {
    status_report: true,
    failed_urls: true,
    execution_time: true,
    save_report: false,
    report_file: "cache-warm-report.json",
  },
};

// ─── Logger ──────────────────────────────────────────────────────────────────
class Logger {
  constructor(config) {
    this.enabled = config.logging !== false;
    this.logFile = config.log_file || null;
    this.lines = [];
  }

  _write(level, msg, color) {
    if (!this.enabled) return;
    const ts = new Date().toISOString().replace("T", " ").substring(0, 19);
    const line = `${C.gray}[${ts}]${C.reset} ${color}${level}${C.reset} ${msg}`;
    console.log(line);
    if (this.logFile) {
      const plain = `[${ts}] ${level} ${msg}\n`;
      fs.appendFileSync(this.logFile, plain);
    }
  }

  info(msg) { this._write("INFO ", msg, C.cyan); }
  ok(msg)   { this._write(" OK  ", msg, C.green); }
  warn(msg) { this._write("WARN ", msg, C.yellow); }
  fail(msg) { this._write("FAIL ", msg, C.red); }
  dim(msg)  { this._write("    ·", msg, C.gray); }

  banner(text) {
    const line = "─".repeat(60);
    console.log(`\n${C.cyan}${line}${C.reset}`);
    console.log(`${C.bold}${C.white}  ${text}${C.reset}`);
    console.log(`${C.cyan}${line}${C.reset}\n`);
  }

  section(text) {
    console.log(`\n${C.bold}${C.blue}▶ ${text}${C.reset}`);
  }
}

// ─── HTTP Fetch ──────────────────────────────────────────────────────────────
const zlib = require("zlib");

function fetchUrl(urlStr, options = {}, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const lib = url.protocol === "https:" ? https : http;
    const method = options.method || "GET";
    const timeout = options.timeout_ms || 5000;

    const reqOptions = {
      hostname: url.hostname,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers: {
        "User-Agent": options.user_agent || "CacheWarmerBot/1.0",
        Accept: "*/*",
        "Accept-Encoding": "gzip, deflate, br",
        Connection: "keep-alive",
        ...options.headers,
      },
    };

    const req = lib.request(reqOptions, (res) => {
      // 🔁 Handle redirects (VERY important for Cloudflare + Yoast)
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
        if (redirectCount > 5) return reject(new Error("Too many redirects"));
        return resolve(fetchUrl(res.headers.location, options, redirectCount + 1));
      }

      let stream = res;

      // 🔥 Handle compression
      const encoding = res.headers["content-encoding"];
      if (encoding === "gzip") {
        stream = res.pipe(zlib.createGunzip());
      } else if (encoding === "deflate") {
        stream = res.pipe(zlib.createInflate());
      }

      let data = "";
      stream.on("data", (chunk) => {
        if (method !== "HEAD") data += chunk.toString();
      });

      stream.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: data,
          url: urlStr,
          cached: res.headers["cf-cache-status"] || res.headers["x-cache"] || "UNKNOWN",
        });
      });
    });

    req.setTimeout(timeout, () => {
      req.destroy();
      reject(new Error(`Timeout after ${timeout}ms`));
    });

    req.on("error", reject);
    req.end();
  });
}



// ─── Robots.txt Parser ───────────────────────────────────────────────────────
class RobotsParser {
  constructor() {
    this.disallowed = [];
  }

  async load(siteUrl, userAgent, logger) {
    try {
      const robotsUrl = `${siteUrl}/robots.txt`;
      logger.dim(`Fetching robots.txt from ${robotsUrl}`);
      const res = await fetchUrl(robotsUrl, { timeout_ms: 5000, user_agent: userAgent });
      this._parse(res.body, userAgent);
      logger.info(`robots.txt loaded — ${this.disallowed.length} disallow rule(s)`);
    } catch (e) {
      logger.warn(`Could not fetch robots.txt: ${e.message}`);
    }
  }

  _parse(text, botName) {
    const lines = text.split("\n").map((l) => l.trim());
    let applies = false;
    for (const line of lines) {
      if (line.toLowerCase().startsWith("user-agent:")) {
        const agent = line.split(":")[1].trim();
        applies = agent === "*" || agent.toLowerCase() === botName.toLowerCase();
      } else if (applies && line.toLowerCase().startsWith("disallow:")) {
        const path = line.split(":")[1].trim();
        if (path) this.disallowed.push(path);
      }
    }
  }

  isAllowed(urlStr) {
    try {
      const urlPath = new URL(urlStr).pathname;
      return !this.disallowed.some((d) => urlPath.startsWith(d));
    } catch {
      return true;
    }
  }
}

// ─── Sitemap Parser ──────────────────────────────────────────────────────────
const { XMLParser } = require("fast-xml-parser");

const parser = new XMLParser({
  ignoreAttributes: false,
  parseTagValue: true,
  trimValues: true,
});

async function parseSitemap(urlStr, userAgent, logger, visited = new Set()) {
  if (visited.has(urlStr)) return [];
  visited.add(urlStr);

  logger.dim(`Fetching sitemap: ${urlStr}`);

  let body;
  try {
    const res = await fetchUrl(urlStr, { timeout_ms: 10000, user_agent: userAgent });
    body = res.body;
  } catch (e) {
    logger.fail(`Failed to fetch sitemap ${urlStr}: ${e.message}`);
    return [];
  }

  let json;
  try {
    json = parser.parse(body);
  } catch (e) {
    logger.fail(`XML parsing failed for ${urlStr}`);
    return [];
  }

  let urls = [];

  // 🔥 YOAST: sitemap index
  if (json.sitemapindex?.sitemap) {
    const sitemaps = Array.isArray(json.sitemapindex.sitemap)
      ? json.sitemapindex.sitemap
      : [json.sitemapindex.sitemap];

    for (const sm of sitemaps) {
      if (sm.loc) {
        const nested = await parseSitemap(sm.loc, userAgent, logger, visited);
        urls.push(...nested);
      }
    }
  }

  // 🔥 YOAST: urlset
  if (json.urlset?.url) {
    const entries = Array.isArray(json.urlset.url)
      ? json.urlset.url
      : [json.urlset.url];

    for (const u of entries) {
      if (u.loc) {
        const clean = u.loc.split("#")[0].trim();
        urls.push(clean);
      }
    }
  }

  return [...new Set(urls)];
}

// ─── Rate Limiter ────────────────────────────────────────────────────────────
class RateLimiter {
  constructor(rps) {
    this.minInterval = 1000 / rps;
    this.lastCall = 0;
  }

  async wait() {
    const now = Date.now();
    const elapsed = now - this.lastCall;
    if (elapsed < this.minInterval) {
      await sleep(this.minInterval - elapsed);
    }
    this.lastCall = Date.now();
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ─── Concurrency Pool ────────────────────────────────────────────────────────
async function pLimit(tasks, concurrency, onProgress) {
  const results = [];
  let index = 0;

  async function worker() {
    while (index < tasks.length) {
      const i = index++;
      const result = await tasks[i]();
      results[i] = result;
      if (onProgress) onProgress(i + 1, tasks.length, result);
    }
  }

  const workers = Array.from({ length: concurrency }, worker);
  await Promise.all(workers);
  return results;
}

// ─── Cloudflare Integration ──────────────────────────────────────────────────
async function cloudflareRequest(endpoint, method, body, token) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(
      {
        hostname: "api.cloudflare.com",
        path: `/client/v4/${endpoint}`,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
      },
      (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(d));
          } catch {
            resolve({ success: false, raw: d });
          }
        });
      }
    );
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

async function purgeCloudflareCache(config, logger) {
  const { zone_id, api_token, cache_tags } = config.cloudflare;
  if (!zone_id || !api_token) {
    logger.warn("Cloudflare zone_id or api_token missing — skipping purge");
    return;
  }

  logger.info("Purging Cloudflare cache...");

  const body =
    cache_tags && cache_tags.length > 0
      ? { tags: cache_tags }
      : { purge_everything: true };

  const res = await cloudflareRequest(
    `zones/${zone_id}/purge_cache`,
    "POST",
    body,
    api_token
  );

  if (res.success) {
    logger.ok("Cloudflare cache purged successfully");
  } else {
    logger.fail(`Cloudflare purge failed: ${JSON.stringify(res.errors || res)}`);
  }
}

// ─── Progress Bar ────────────────────────────────────────────────────────────
function renderProgress(done, total, failed) {
  const pct = Math.floor((done / total) * 100);
  const filled = Math.floor(pct / 2);
  const bar = "█".repeat(filled) + "░".repeat(50 - filled);
  const status = failed > 0 ? `${C.red}✗${failed}${C.reset}` : "";
  process.stdout.write(
    `\r${C.cyan}[${bar}]${C.reset} ${C.bold}${pct}%${C.reset} (${done}/${total}) ${status}   `
  );
}

// ─── Core Warmer ─────────────────────────────────────────────────────────────
class CacheWarmer {
  constructor(config) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    if (config.cloudflare) {
      this.config.cloudflare = { ...DEFAULT_CONFIG.cloudflare, ...config.cloudflare };
    }
    this.logger = new Logger(this.config);
    this.robots = new RobotsParser();
    this.rateLimiter = new RateLimiter(this.config.rate_limit_rps || 10);
    this.stats = {
      total: 0,
      success: 0,
      failed: 0,
      skipped: 0,
      cached: 0,
      start: null,
      end: null,
      failedUrls: [],
      results: [],
    };
  }

  async run() {
    const log = this.logger;
    const cfg = this.config;

    log.banner("WordPress Cache Warmer v1.0");

    if (!cfg.site) {
      log.fail("No site URL provided. Use --site https://example.com or a config file.");
      process.exit(1);
    }

    const siteUrl = cfg.site.replace(/\/$/, "");
    const sitemapUrl = siteUrl + (cfg.sitemap_path || "/sitemap.xml");

    log.info(`Target site   : ${C.bold}${siteUrl}${C.reset}`);
    log.info(`Sitemap       : ${sitemapUrl}`);
    log.info(`Concurrency   : ${cfg.concurrency}`);
    log.info(`Rate limit    : ${cfg.rate_limit_rps} req/s`);
    log.info(`User-Agent    : ${cfg.user_agent}`);
    log.info(`HEAD requests : ${cfg.use_head_requests ? "yes" : "no"}`);

    this.stats.start = Date.now();

    // 1. Robots.txt
    if (cfg.respect_robots_txt) {
      log.section("Checking robots.txt");
      await this.robots.load(siteUrl, cfg.user_agent, log);
    }

    // 2. Cloudflare purge
    if (cfg.cloudflare?.enabled && cfg.cloudflare?.purge_before_warm) {
      log.section("Cloudflare Cache Purge");
      await purgeCloudflareCache(cfg, log);
    }

    // 3. Fetch sitemap
    log.section("Fetching Sitemap");
    let urls = await parseSitemap(sitemapUrl, cfg.user_agent, log);

    if (urls.length === 0) {
      log.warn("No URLs found in sitemap. Adding site root as fallback.");
      urls = [siteUrl + "/"];
    }

    log.info(`Found ${C.bold}${urls.length}${C.reset} URLs`);

    // 4. Filter
const excluded = cfg.exclude_patterns?.map((p) => new RegExp(p)) || [];

const filtered = urls.filter((u) => {
  try {
    const path = new URL(u).pathname;

    // ❌ Skip useless Yoast junk
    if (
      path.includes("/feed") ||
      path.includes("/embed") ||
      path.endsWith(".xml")
    ) {
      this.stats.skipped++;
      return false;
    }

    if (!this.robots.isAllowed(u)) {
      this.stats.skipped++;
      return false;
    }

    if (excluded.some((rx) => rx.test(u))) {
      this.stats.skipped++;
      return false;
    }

    return true;
  } catch {
    this.stats.skipped++;
    return false;
  }
});

log.info(`After filtering: ${C.bold}${filtered.length}${C.reset} URLs to warm (${this.stats.skipped} skipped)`);

// 5. Sort — priority pages first
const priority = cfg.priority_paths || [];

filtered.sort((a, b) => {
  const aPath = new URL(a).pathname;
  const bPath = new URL(b).pathname;

  // 🔥 Always prioritize homepage
  if (aPath === "/") return -1;
  if (bPath === "/") return 1;

  const aP = priority.findIndex((p) => aPath.startsWith(p));
  const bP = priority.findIndex((p) => bPath.startsWith(p));

  if (aP === -1 && bP === -1) return 0;
  if (aP === -1) return 1;
  if (bP === -1) return -1;

  return aP - bP;
});

this.stats.total = filtered.length;

    // 6. Warm
    log.section("Warming Cache");
    console.log();

    const tasks = filtered.map((url) => async () => {
      await this.rateLimiter.wait();
      return this._warmUrl(url);
    });

    let done = 0;
    let failed = 0;

    await pLimit(tasks, cfg.concurrency, (i, total, result) => {
      done++;
      if (!result.success) failed++;
      renderProgress(done, total, failed);
    });

    console.log("\n");

    // 7. Report
    this.stats.end = Date.now();
    this._printReport();

    if (cfg.output?.save_report) {
      this._saveReport(cfg.output.report_file || "cache-warm-report.json");
    }

    return this.stats;
  }

  async _warmUrl(url, attempt = 1) {
    const cfg = this.config;
    const method = cfg.use_head_requests ? "HEAD" : "GET";

    try {
      const res = await fetchUrl(url, {
        method,
        user_agent: cfg.user_agent,
        timeout_ms: cfg.timeout_ms,
      });

      const ok = res.status >= 200 && res.status < 400;
      const cacheStatus = res.cached;

      const result = {
        url,
        status: res.status,
        cached: cacheStatus,
        success: ok,
        attempt,
        duration: Date.now(),
      };

      if (ok) {
        this.stats.success++;
        if (["HIT", "REVALIDATED"].includes(cacheStatus)) this.stats.cached++;
        this.logger.ok(`${C.gray}[${res.status}]${C.reset} ${C.dim}${cacheStatus.padEnd(12)}${C.reset} ${url}`);
      } else {
        this.stats.failed++;
        this.stats.failedUrls.push({ url, status: res.status, reason: `HTTP ${res.status}` });
        this.logger.fail(`[${res.status}] ${url}`);
      }

      this.stats.results.push(result);
      return result;
    } catch (err) {
      if (attempt < (cfg.retry_attempts || 2)) {
        await sleep(cfg.retry_delay_ms || 1000);
        return this._warmUrl(url, attempt + 1);
      }

      this.stats.failed++;
      this.stats.failedUrls.push({ url, status: 0, reason: err.message });
      this.logger.fail(`[ERR] ${url} — ${err.message}`);
      return { url, success: false, error: err.message, attempt };
    }
  }

  _printReport() {
    const s = this.stats;
    const elapsed = ((s.end - s.start) / 1000).toFixed(2);
    const log = this.logger;

    log.banner("Cache Warm Report");

    const pct = (n) => ((n / s.total) * 100).toFixed(1) + "%";

    console.log(`  ${C.bold}Site         :${C.reset} ${this.config.site}`);
    console.log(`  ${C.bold}Total URLs   :${C.reset} ${s.total}`);
    console.log(`  ${C.bold}Successful   :${C.reset} ${C.green}${s.success}${C.reset} (${pct(s.success)})`);
    console.log(`  ${C.bold}Failed       :${C.reset} ${s.failed > 0 ? C.red : C.green}${s.failed}${C.reset}${s.failed > 0 ? ` (${pct(s.failed)})` : ""}`);
    console.log(`  ${C.bold}Skipped      :${C.reset} ${C.yellow}${s.skipped}${C.reset}`);
    console.log(`  ${C.bold}Already cached:${C.reset} ${C.cyan}${s.cached}${C.reset}`);
    console.log(`  ${C.bold}Execution    :${C.reset} ${elapsed}s`);
    console.log(`  ${C.bold}Avg req/s    :${C.reset} ${(s.total / parseFloat(elapsed)).toFixed(1)}`);

    if (s.failedUrls.length > 0) {
      console.log(`\n  ${C.bold}${C.red}Failed URLs:${C.reset}`);
      s.failedUrls.slice(0, 20).forEach((f) => {
        console.log(`  ${C.red}✗${C.reset} [${f.status}] ${f.url} — ${f.reason}`);
      });
      if (s.failedUrls.length > 20) {
        console.log(`  ${C.gray}...and ${s.failedUrls.length - 20} more (see report file)${C.reset}`);
      }
    }

    console.log();
  }

  _saveReport(filePath) {
    const report = {
      site: this.config.site,
      timestamp: new Date().toISOString(),
      stats: {
        total: this.stats.total,
        success: this.stats.success,
        failed: this.stats.failed,
        skipped: this.stats.skipped,
        cached: this.stats.cached,
        elapsed_ms: this.stats.end - this.stats.start,
      },
      failed_urls: this.stats.failedUrls,
    };

    fs.writeFileSync(filePath, JSON.stringify(report, null, 2));
    this.logger.ok(`Report saved to ${filePath}`);
  }
}

// ─── CLI Entry Point ─────────────────────────────────────────────────────────
async function main() {
  const args = process.argv.slice(2);

  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
${C.bold}WordPress Cache Warmer${C.reset}

${C.cyan}Usage:${C.reset}
  node cache-warmer.js --site https://example.com [options]
  node cache-warmer.js --config ./my-config.json

${C.cyan}Options:${C.reset}
  --site         <url>     Target site URL (required if no config)
  --config       <file>    Path to JSON config file
  --sitemap      <path>    Sitemap path (default: /sitemap.xml)
  --concurrency  <n>       Parallel requests (default: 5)
  --rps          <n>       Requests per second (default: 10)
  --timeout      <ms>      Request timeout (default: 5000)
  --head                   Use HEAD requests instead of GET
  --no-robots              Skip robots.txt check
  --log-file     <file>    Write logs to file
  --save-report            Save JSON report
  --report-file  <file>    Report output path

${C.cyan}Examples:${C.reset}
  node cache-warmer.js --site https://myblog.com
  node cache-warmer.js --config production.json
  node cache-warmer.js --site https://shop.com --concurrency 10 --rps 20
  node cache-warmer.js --site https://news.com --head --save-report
`);
    process.exit(0);
  }

  // Parse CLI flags
  let config = {};

  const configIdx = args.indexOf("--config");
  if (configIdx !== -1 && args[configIdx + 1]) {
    const cfgPath = path.resolve(args[configIdx + 1]);
    if (!fs.existsSync(cfgPath)) {
      console.error(`${C.red}Config file not found: ${cfgPath}${C.reset}`);
      process.exit(1);
    }
    config = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  }

  // CLI overrides
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i !== -1 ? args[i + 1] : null;
  };

  if (get("--site")) config.site = get("--site");
  if (get("--sitemap")) config.sitemap_path = get("--sitemap");
  if (get("--concurrency")) config.concurrency = parseInt(get("--concurrency"));
  if (get("--rps")) config.rate_limit_rps = parseFloat(get("--rps"));
  if (get("--timeout")) config.timeout_ms = parseInt(get("--timeout"));
  if (get("--log-file")) config.log_file = get("--log-file");
  if (get("--report-file")) config.output = { ...config.output, report_file: get("--report-file") };
  if (args.includes("--head")) config.use_head_requests = true;
  if (args.includes("--no-robots")) config.respect_robots_txt = false;
  if (args.includes("--save-report")) config.output = { ...config.output, save_report: true };

  const warmer = new CacheWarmer(config);
  await warmer.run();
}

main().catch((err) => {
  console.error(`\n${C.red}Fatal error: ${err.message}${C.reset}`);
  process.exit(1);
});
