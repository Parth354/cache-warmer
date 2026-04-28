# WordPress Cache Warmer

Pre-warms Cloudflare + WordPress caches by crawling sitemap URLs so every first-time visitor gets a cached response.

---

## Files

| File | Purpose |
|------|---------|
| `cache-warmer.js` | Node.js CLI — run locally, in CI, or as a cron job |
| `cloudflare-worker.js` | Cloudflare Worker — serverless, cron-triggered |
| `cache-warmer-wp-plugin.php` | WordPress plugin — warms on post publish/update |
| `config.example.json` | Config template for the Node.js CLI |

---

## 1 · Node.js CLI

### Requirements
Node.js 18+ (uses built-in `fetch`, `URL`, `util.parseArgs`)

### Quick start
```bash
# Warm a site with defaults
node cache-warmer.js --site https://example.com

# Use a config file
node cache-warmer.js --config config.example.json

# HEAD requests, 10 concurrent, 20 req/s
node cache-warmer.js --site https://example.com --head --concurrency 10 --rps 20

# Save JSON report
node cache-warmer.js --site https://example.com --save-report --report-file report.json
```

### All CLI flags
```
--site          https://example.com   Target site (required without --config)
--config        config.json           JSON config file
--sitemap       /sitemap_index.xml    Sitemap path (default: /sitemap.xml)
--concurrency   5                     Parallel requests
--rps           10                    Requests per second (rate limit)
--timeout       5000                  Timeout in ms
--head                                Use HEAD instead of GET (lighter)
--no-robots                           Skip robots.txt check
--log-file      warmer.log            Append logs to file
--save-report                         Write JSON report on finish
--report-file   report.json           Report path
--help                                Show help
```

### Config file (JSON)
Copy `config.example.json` and edit:

```json
{
  "site": "https://example.com",
  "sitemap_path": "/sitemap.xml",
  "user_agent": "CacheWarmerBot/1.0",
  "concurrency": 5,
  "timeout_ms": 5000,
  "rate_limit_rps": 10,
  "retry_attempts": 2,
  "use_head_requests": false,
  "respect_robots_txt": true,
  "priority_paths": ["/", "/blog", "/shop"],
  "exclude_patterns": ["/wp-admin", "/cart", "\\?s="],
  "logging": true,
  "cloudflare": {
    "enabled": false,
    "zone_id": "YOUR_ZONE_ID",
    "api_token": "YOUR_CF_API_TOKEN",
    "purge_before_warm": false
  },
  "output": {
    "save_report": true,
    "report_file": "report.json"
  }
}
```

### Cron job (Linux)
```cron
# Warm cache every 6 hours
0 */6 * * * /usr/bin/node /path/to/cache-warmer.js --config /path/to/config.json >> /var/log/cache-warmer.log 2>&1

# Warm after deployment (add to deploy script)
node cache-warmer.js --site https://example.com --save-report
```

---

## 2 · Cloudflare Worker

### Deploy with Wrangler
```bash
npm install -g wrangler
wrangler login

# Create wrangler.toml
cat > wrangler.toml << EOF
name = "cache-warmer"
main = "cloudflare-worker.js"
compatibility_date = "2024-01-01"

[vars]
SITE_URL = "https://example.com"

[triggers]
crons = ["0 */6 * * *"]
EOF

wrangler deploy
```

### HTTP trigger
```bash
# Trigger warm via POST
curl -X POST https://cache-warmer.your-subdomain.workers.dev \
  -H "Content-Type: application/json" \
  -d '{"site":"https://example.com","use_head_requests":true}'
```

### Response
```json
{
  "site": "https://example.com",
  "timestamp": "2024-11-01T12:00:00.000Z",
  "stats": {
    "total": 142,
    "success": 140,
    "failed": 2,
    "cache_hits": 38,
    "elapsed_ms": 4821
  },
  "failed_urls": [...]
}
```

---

## 3 · WordPress Plugin

### Installation
1. Copy `cache-warmer-wp-plugin.php` to `wp-content/plugins/cache-warmer/cache-warmer.php`
2. Activate in **Plugins → Installed Plugins**
3. Optionally add to `wp-config.php`:

```php
define('CACHE_WARMER_ENABLED',  true);

// Optional: delegate to Node.js or CF Worker endpoint
define('CACHE_WARMER_ENDPOINT', 'https://cache-warmer.workers.dev');
define('CACHE_WARMER_SECRET',   'your-secret-token');
```

### What it does
- Auto-warms URLs when a post/page is **published or updated**
- Also warms related pages: homepage, category archives, tag archives
- WooCommerce: warms product pages on stock changes
- Admin UI at **Tools → Cache Warmer** for manual warming

---

## Cloudflare APO + Cache Everything

For best results, enable in Cloudflare dashboard:
- **Speed → Optimization → Automatic Platform Optimization (APO)** — WordPress-aware edge caching
- **Caching → Cache Rules** — create a rule to cache everything for your domain

```
Rule: Cache Everything
URL pattern: example.com/*
Cache TTL: 3600
```

### Cache-Tag purging (selective)
With APO or Enterprise, use cache tags for precise purging:

```json
"cloudflare": {
  "enabled": true,
  "zone_id": "abc123",
  "api_token": "your_token",
  "cache_tags": ["post-123", "category-news"],
  "purge_before_warm": true
}
```

---

## Multi-site usage

Create one config per site and loop:

```bash
# warm-all.sh
for cfg in configs/*.json; do
  node cache-warmer.js --config "$cfg"
done
```

Or in parallel:
```bash
ls configs/*.json | xargs -P 4 -I{} node cache-warmer.js --config {}
```

---

## Tips

- **Run after deploys** — add to your CI/CD pipeline as a post-deploy step
- **Use HEAD requests** (`--head`) to halve bandwidth while still warming
- **Priority paths** ensure homepage and top pages warm first
- **Exclude** `/cart`, `/checkout`, `/my-account`, `?s=` (search) — these should never be cached
- **Monitor HIT ratio** in Cloudflare Analytics → Caching tab
- **Rate limit** to avoid hammering your origin during peak hours
