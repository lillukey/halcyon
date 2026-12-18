import http from "node:http";
import { createReadStream, existsSync, statSync, readFileSync } from "node:fs";
import { extname, join, normalize, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHash, createHmac, timingSafeEqual, randomBytes, randomInt } from "node:crypto";
import { server as wisp, logging } from "@mercuryworkshop/wisp-js/server";
import { createAccounts } from "./lib/accounts.js";
import { createWispTicketUrl } from "./lib/wisp-ticket.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 8090;
// Loopback by default — you must opt in to expose Halcyon to your network.
const HOST = process.env.HOST || "127.0.0.1";

// Optional access gate. Set HALCYON_PASSWORD before exposing this server to
// anyone else, so it can't be used as an open proxy (the exit IP is yours).
const PASSWORD = process.env.HALCYON_PASSWORD || "";
const AUTH_TOKEN = PASSWORD
  ? createHash("sha256").update(PASSWORD + "::halcyon-auth").digest("hex")
  : null;

// ---- Wisp: keep it a dumb, locked-down relay ------------------------------
// Content is already end-to-end encrypted (TLS runs in the browser via the
// libcurl transport), so the relay never sees plaintext. These options make
// sure it also can't be steered into the server's own private network (SSRF).
// HALCYON_DNS overrides the resolver(s) used to look up destination hosts —
// comma-separated plain-DNS server IPs (not DoH/DoT URLs). Point it at a
// filtering resolver (e.g. AdGuard DNS 94.140.14.14, Quad9 9.9.9.9) for
// DNS-level ad/malware blocking on top of the in-browser blocklist; note that
// unlike the SW blocklist, DNS-level blocks can't be un-blocked by the allowlist.
const DNS_SERVERS = (process.env.HALCYON_DNS || "1.1.1.1,1.0.0.1")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
logging.set_level(logging.WARN);

// ---- Abuse guardrails (for public exposure) -------------------------------
// A public proxy makes every connection from THIS server's IP, so it must not
// be usable to (a) reach the host's own infra/cloud-metadata (SSRF), or (b) act
// as a general TCP/UDP relay to attack/spam arbitrary services. These options
// keep it a *web* proxy only. All are env-tunable so a self-hoster can loosen
// or tighten them.

// Destination ports the tunnel may reach — web only by default (not a generic
// TCP relay to SMTP:25 spam, SSH, databases, game servers, …).
const ALLOWED_PORTS = (process.env.HALCYON_ALLOWED_PORTS || "80,443")
  .split(",")
  .map((s) => parseInt(s.trim(), 10))
  .filter((n) => n > 0 && n < 65536);

// Hostname denylist (regex, tested against the destination host). Blocks
// localhost/loopback, private-IP literals, cloud metadata, mDNS/.internal, and
// this host's own Fly infra — SSRF defense in depth on top of allow_private_ips.
const DENY_HOSTS = [
  /^localhost$/i,
  /(^|\.)internal$/i, // *.internal (Fly, k8s, cloud)
  /(^|\.)local$/i, //     mDNS .local
  /(^|\.)fly\.dev$/i, //   our own app + Fly edge
  /^metadata\.google\.internal$/i,
  /^169\.254\./, //        link-local incl. 169.254.169.254 cloud metadata
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./, // 172.16-31
  /^0\./,
  /^::1$/,
  /^fe80:/i, //            v6 link-local
  /^f[cd][0-9a-f]{2}:/i, // v6 ULA (incl. Fly 6PN fdaa:)
];
// Operator extras: HALCYON_DENY_HOSTS = comma-separated regex sources.
(process.env.HALCYON_DENY_HOSTS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .forEach((s) => {
    try {
      DENY_HOSTS.push(new RegExp(s, "i"));
    } catch {}
  });

Object.assign(wisp.options, {
  allow_private_ips: false,
  allow_loopback_ips: false,
  allow_udp_streams: false, // web is TCP; no UDP relay (DNS amp / QUIC abuse)
  dns_method: "resolve",
  dns_servers: DNS_SERVERS,
  dns_result_order: "ipv4first",
  hostname_blacklist: DENY_HOSTS,
  port_whitelist: ALLOWED_PORTS,
});

// ---- Per-IP rate limiting + connection caps -------------------------------
// The real client IP comes from Cloudflare / Fly headers when fronted, else the
// socket. NOTE: shared NATs (a whole network behind one IP) are the target
// audience, so ceilings are deliberately generous — they stop a runaway
// script/abuser, not a classroom. Login is the exception (brute-force).
// The client IP for per-IP rate limits + connection caps. SECURITY: CF-Connecting-IP,
// Fly-Client-IP, and the FIRST X-Forwarded-For entry are all attacker-SPOOFABLE unless
// this server really sits directly behind that proxy. On the OVH VPS we're behind
// Caddy, which APPENDS the true client IP as the LAST X-Forwarded-For hop — so trust
// only that; a client-supplied XFF/CF/Fly header can no longer forge the rate-limit key.
// HALCYON_CLIENT_IP selects the trusted source per deployment:
//   "xff-last" (default) last X-Forwarded-For hop (Caddy / any appending reverse proxy)
//   "cf"                 CF-Connecting-IP   (ONLY when truly fronted by Cloudflare)
//   "fly"                Fly-Client-IP      (ONLY when truly fronted by Fly)
//   "socket"             raw socket address (no proxy in front)
const CLIENT_IP_MODE = (process.env.HALCYON_CLIENT_IP || "xff-last").toLowerCase();
function clientIp(req) {
  const sock = (req.socket && req.socket.remoteAddress) || "?";
  const xff = (req.headers["x-forwarded-for"] || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const lastHop = xff.length ? xff[xff.length - 1] : sock;
  switch (CLIENT_IP_MODE) {
    case "cf": return req.headers["cf-connecting-ip"] || lastHop;
    case "fly": return req.headers["fly-client-ip"] || lastHop;
    case "socket": return sock;
    default: return lastHop; // "xff-last"
  }
}
function makeLimiter(max, windowMs, maxKeys = 50_000) {
  const hits = new Map(); // ip -> { n, reset }; bounded to prevent key-flood memory growth
  const pruneExpired = (now) => {
    for (const [ip, v] of hits) if (v.reset <= now) hits.delete(ip);
  };
  const timer = setInterval(() => pruneExpired(Date.now()), windowMs);
  timer.unref && timer.unref();
  return (ip) => {
    const now = Date.now();
    const key = String(ip || "?").slice(0, 128);
    let v = hits.get(key);
    if (!v || v.reset <= now) {
      if (!v && hits.size >= maxKeys) {
        pruneExpired(now);
        // Fail closed rather than evict live counters and let callers reset limits.
        if (hits.size >= maxKeys) return false;
      }
      v = { n: 0, reset: now + windowMs };
      hits.set(key, v);
    }
    v.n++;
    return v.n <= max;
  };
}
const num = (env, d) => {
  const n = parseInt(process.env[env], 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};
const MAX_RATE_LIMITER_KEYS = num("HALCYON_RL_MAX_KEYS", 50_000);
const httpLimiter = makeLimiter(num("HALCYON_RL_HTTP", 600), 60_000, MAX_RATE_LIMITER_KEYS); // req/min/IP
const loginLimiter = makeLimiter(num("HALCYON_RL_LOGIN", 20), 60_000, MAX_RATE_LIMITER_KEYS); // strict
const wispLimiter = makeLimiter(num("HALCYON_RL_WISP", 300), 60_000, MAX_RATE_LIMITER_KEYS); // upgrades/min/IP
const wispTicketLimiter = makeLimiter(num("HALCYON_RL_WISP_TICKET", 60), 60_000, MAX_RATE_LIMITER_KEYS); // tickets/min/IP
const WISP_TICKET_REQUIRE_AUTH = !/^(0|false|off)$/i.test(process.env.HALCYON_WISP_TICKET_REQUIRE_AUTH || "1");
const MAX_WISP_CONCURRENT = num("HALCYON_MAX_CONN", 128); // concurrent tunnels/IP
const MAX_WISP_TOTAL = num("HALCYON_MAX_CONN_TOTAL", 2048); // global active tunnels
const wispConns = new Map(); // ip -> live connection count
const wispSockets = new Set();
let shutdownTimer;
let shuttingDown = false;

// ---- Proof-of-work gate ---------------------------------------------------
// Instead of a passphrase or a third-party CAPTCHA (whose hostname allowlists
// can't cover unlimited rotating front links), the gate is a self-hosted proof-
// of-work puzzle served from THIS origin: the browser fetches a signed challenge,
// solves it, and POSTs the solution to /auth for a signed SESSION TOKEN that
// authorizes the wisp tunnel — as a cookie (same-origin mirrors) or a `?t=` query
// param (cross-origin front links). No external dependency and no per-domain
// registration, so it works on any host a front link lives on. Enable with
// HALCYON_POW=1. Difficulty is the search space the browser scans (higher = more
// CPU); ~5e5 is roughly a second of browser work.
const POW_ON = /^(1|true|on|yes)$/i.test(process.env.HALCYON_POW || "");
const POW_DIFFICULTY = num("HALCYON_POW_DIFFICULTY", 500_000);
const POW_TTL_MS = num("HALCYON_POW_TTL_S", 120) * 1000; // time allowed to solve
// Signs session + challenge tokens. Set HALCYON_SESSION_SECRET so sessions survive
// restarts; otherwise a random per-boot key is used (every redeploy re-challenges).
const SESSION_SECRET =
  process.env.HALCYON_SESSION_SECRET || PASSWORD || randomBytes(32).toString("hex");
const SESSION_TTL_MS = num("HALCYON_SESSION_TTL_H", 168) * 3_600_000; // default 7d

// Accounts & profiles (Firestore-backed, backend-mediated). Disabled unless a
// service account is configured (HALCYON_FS_PROJECT + HALCYON_FS_SA_FILE/_JSON);
// when off, /h/acct/* answers 503 and the rest of the proxy is unaffected.
const accounts = createAccounts({
  sessionSecret: SESSION_SECRET,
  loginLimiter,
  isOriginAllowed: requestOriginAllowed,
});
// The gate is "on" if EITHER the legacy passphrase or the PoW gate is enabled.
const GATE_ON = Boolean(AUTH_TOKEN) || POW_ON;

// ---- Domain allowlist (for Caddy on-demand TLS) ---------------------------
// The many mirror domains (FreeDNS etc.) all point at this one origin. Caddy's
// on-demand TLS asks `/_tls-check?domain=X` before issuing a cert, so issuance
// can't be abused by anyone pointing a random domain at the IP. The list comes
// from HALCYON_DOMAINS (comma-separated) and/or a file (default ./domains.txt),
// re-read live so you can add a domain without a restart. Set HALCYON_DOMAINS=*
// to serve ANY domain (convenient, but drops the abuse protection).
const DOMAINS_FILE = process.env.HALCYON_DOMAINS_FILE || join(__dirname, "domains.txt");
const DOMAINS_ENV = (process.env.HALCYON_DOMAINS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
let _domCache = { at: 0, set: new Set() };
function allowedDomain(host) {
  host = (host || "").toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (!host) return false;
  if (DOMAINS_ENV.includes("*")) return true;
  if (DOMAINS_ENV.includes(host)) return true;
  const now = Date.now();
  if (now - _domCache.at > 10_000) {
    try {
      const lines = readFileSync(DOMAINS_FILE, "utf8")
        .split("\n")
        .map((l) => l.trim().toLowerCase())
        .filter((l) => l && l[0] !== "#");
      _domCache = { at: now, set: new Set(lines) };
    } catch {
      _domCache = { at: now, set: _domCache.set }; // keep last good on read error
    }
  }
  return _domCache.set.has(host);
}

// Exact frontend origins for cross-origin mirrors not listed in domains.txt.
// Set HALCYON_ALLOWED_ORIGINS to comma-separated serialized HTTPS origins.
const EXTRA_ALLOWED_ORIGINS = new Set(
  (process.env.HALCYON_ALLOWED_ORIGINS || "")
    .split(",")
    .map((value) => {
      try { return new URL(value.trim()).origin.toLowerCase(); } catch { return ""; }
    })
    .filter(Boolean)
);

function requestOriginAllowed(req, { requireOrigin = false } = {}) {
  const raw = req.headers.origin;
  if (!raw) return !requireOrigin;
  let origin;
  try { origin = new URL(raw); } catch { return false; }
  if (raw !== origin.origin || origin.username || origin.password) return false;

  const hostname = origin.hostname.toLowerCase();
  const localHttp = origin.protocol === "http:" &&
    (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]");
  if (origin.protocol !== "https:" && !localHttp) return false;

  // Direct same-origin app host, explicit frontend origin, or operator-listed
  // mirror hostname. HALCYON_DOMAINS=* deliberately permits all hostnames.
  const requestHost = String(req.headers.host || "").toLowerCase();
  if (origin.host.toLowerCase() === requestHost) return true;
  if (EXTRA_ALLOWED_ORIGINS.has(origin.origin.toLowerCase())) return true;
  return allowedDomain(hostname);
}

// ---- Resolve the scramjet runtime files out of node_modules ---------------
const scramjetDist = require("@mercuryworkshop/scramjet/path").scramjetPath;
const controllerDist = dirname(require.resolve("@mercuryworkshop/scramjet-controller"));
const libcurlDist = dirname(require.resolve("@mercuryworkshop/libcurl-transport"));

const runtimeFiles = {
  "/scram/scramjet.js": join(scramjetDist, "scramjet.js"),
  "/scram/scramjet.wasm": join(scramjetDist, "scramjet.wasm"),
  "/scram/controller.api.js": join(controllerDist, "controller.api.js"),
  "/scram/controller.inject.js": join(controllerDist, "controller.inject.js"),
  "/scram/controller.sw.js": join(controllerDist, "controller.sw.js"),
  "/scram/libcurl.js": join(libcurlDist, "index.js"),
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const publicDir = join(__dirname, "public");
// Cloaked front (deploy/build-vps-front.sh output). When present, the VPS serves
// this de-signatured, Pass-2b-scrubbed, brand-kept front; otherwise it falls back
// to the raw public/ shell. The live blocklists/txt still read from publicDir.
// HALCYON_FRONT_DIR overrides which directory is served (relative to the app root
// or an absolute path) — handy for local dev: HALCYON_FRONT_DIR=public serves the
// raw front even when a stale front-dist/ build is lying around.
const frontDir = process.env.HALCYON_FRONT_DIR
  ? (process.env.HALCYON_FRONT_DIR.startsWith("/")
      ? process.env.HALCYON_FRONT_DIR
      : join(__dirname, process.env.HALCYON_FRONT_DIR))
  : existsSync(join(__dirname, "front-dist", "index.html"))
  ? join(__dirname, "front-dist")
  : publicDir;
// Wisp tunnel path segment. The cloaked build moves the tunnel off "/wisp/" (which
// on-device filters kill by the literal "wisp") to a random path, recorded in
// front-dist/.wisppath; HALCYON_WISP_PATH overrides. Defaults to "wisp" (raw front).
let WISP_SEG = "wisp";
try {
  if (frontDir !== publicDir && existsSync(join(frontDir, ".wisppath")))
    WISP_SEG = readFileSync(join(frontDir, ".wisppath"), "utf8").trim() || "wisp";
  if (process.env.HALCYON_WISP_PATH) WISP_SEG = String(process.env.HALCYON_WISP_PATH).replace(/[^a-z0-9]/gi, "") || "wisp";
} catch { /* keep default */ }
// Runtime static assets (service worker, scram bundle, cloaked app/proxy/style)
// are inert files and must be fetchable before auth — the SW script fetch in
// particular doesn't carry the session cookie, so gating it breaks registration.
// Only HTML navigations (the app shell) and the wisp tunnel stay gated, so this
// never turns the instance into an open proxy.
const ASSET_EXT = new Set([".js", ".mjs", ".css", ".wasm", ".svg", ".png", ".ico", ".webp", ".woff", ".woff2", ".json", ".map"]);
function isPublicStatic(p) {
  const ext = extname(p).toLowerCase();
  if (!ext || ext === ".html" || !ASSET_EXT.has(ext)) return false;
  const safe = normalize(p).replace(/^(\.\.[/\\])+/, "");
  const fp = join(frontDir, safe);
  try { return fp.startsWith(frontDir) && existsSync(fp) && statSync(fp).isFile(); } catch { return false; }
}

// ---- Discord cosmetic ad-block CSS (fetched live, cached) -----------------
// Disblock-Origin is a CSS userstyle that hides Discord's Nitro/boost upsells
// and promo UI (Discord serves no third-party display ads). We fetch it
// server-side — no CORS, and only the server, not each viewer, touches codeberg
// — cache it, and let proxy.js inject it into the proxied Discord window.
// Nothing is bundled: if the fetch fails we serve empty and Discord just shows
// its upsells. Source: https://codeberg.org/AllPurposeMat/Disblock-Origin
const DISCORD_CSS_URL =
  "https://allpurposemat.codeberg.page/Disblock-Origin/DisblockOrigin.theme.css";
const DISCORD_CSS_TTL = 6 * 60 * 60 * 1000; // 6h
let discordCss = { text: "", at: 0 };
async function getDiscordCss() {
  if (discordCss.text && Date.now() - discordCss.at < DISCORD_CSS_TTL) {
    return discordCss.text;
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch(DISCORD_CSS_URL, { signal: ctrl.signal });
    clearTimeout(timer);
    if (r.ok) {
      discordCss = { text: await r.text(), at: Date.now() };
    }
  } catch {
    /* offline / upstream down — serve stale cache if we have it, else "" */
  }
  return discordCss.text;
}

// ---- Ad/tracker blocklist (live-fetched, cached, with fallback) -----------
// The SW does DNS-style hostname matching against this list. Instead of a stale
// bundled snapshot, we refresh it from the source(s) on a TTL and cache it; if
// the fetch ever fails we fall back to the bundled public/blocklist.txt so
// blocking never goes dark. Any hosts/ABP/wildcard/plain-domain source works —
// the normalizer reduces every line to a bare domain (what the SW expects).
// HALCYON_BLOCKLIST_URL may be a COMMA-SEPARATED list; all sources are fetched
// and unioned. Defaults: HaGeZi Multi PRO (ads/tracking/metrics/telemetry +
// phishing/malware, © HaGeZi) + FMHY's anti-scam sitelist (fake/malicious site
// clones, © FMHY: https://github.com/fmhy/FMHYFilterlist) + durablenapkin's
// scamblocklist (scam/phishing, © durablenapkin) + HaGeZi TIF mini (threat-intel:
// malware/phishing/scam/cryptojacking/C2 — the "Malwarebytes" layer; the mini
// variant is HaGeZi's browser-recommended size, ~178k vs full's 2.4M).
const BLOCKLIST_URLS = (
  process.env.HALCYON_BLOCKLIST_URL ||
  "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/pro.txt," +
    "https://raw.githubusercontent.com/fmhy/FMHYFilterlist/main/sitelist.txt," +
    "https://raw.githubusercontent.com/durablenapkin/scamblocklist/master/hosts.txt," +
    "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/tif.mini.txt"
)
  .split(",")
  .map((u) => u.trim())
  .filter(Boolean);
const BLOCKLIST_TTL = 12 * 60 * 60 * 1000; // 12h on success
const BLOCKLIST_RETRY = 30 * 60 * 1000; //   30m after a failure
let blocklist = { text: "", at: 0, ok: false };

function normalizeBlocklist(text) {
  const out = new Set();
  for (let line of text.split("\n")) {
    line = line.trim();
    if (!line || line[0] === "#" || line[0] === "!") continue;
    line = line
      .replace(/^(?:0\.0\.0\.0|127\.0\.0\.1|::1?)\s+/, "") // hosts format
      .replace(/^\|\|/, "") //                                ABP  ||domain^
      .replace(/[\^$].*$/, "") //                             ABP options / anchor
      .replace(/^\*\./, "") //                                wildcard *.domain
      .trim()
      .replace(/\.$/, "")
      .toLowerCase();
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(line)) out.add(line);
  }
  return [...out].join("\n");
}

async function fetchList(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    return r.ok ? normalizeBlocklist(await r.text()) : "";
  } catch {
    clearTimeout(timer);
    return ""; // this source is down — others may still succeed
  }
}

async function getBlocklist() {
  const ttl = blocklist.ok ? BLOCKLIST_TTL : BLOCKLIST_RETRY;
  if (blocklist.text && Date.now() - blocklist.at < ttl) return blocklist.text;
  const results = await Promise.all(BLOCKLIST_URLS.map(fetchList));
  const domains = new Set();
  for (const text of results) {
    if (!text) continue;
    for (const d of text.split("\n")) if (d) domains.add(d);
  }
  // Sanity: a real union, not just error pages / a lone tiny source. (>10k so a
  // partial failure of the big list falls back to the bundled snapshot instead.)
  if (domains.size > 10000) {
    blocklist = { text: [...domains].join("\n"), at: Date.now(), ok: true };
    console.log(
      `  Blocklist refreshed: ${domains.size} domains from ` +
        `${results.filter(Boolean).length}/${BLOCKLIST_URLS.length} sources`
    );
    return blocklist.text;
  }
  // All (or the big) source(s) failed — fall back to the bundled snapshot.
  let text = blocklist.text;
  if (!text) {
    try {
      text = readFileSync(join(publicDir, "blocklist.txt"), "utf8");
    } catch {
      text = "";
    }
  }
  blocklist = { text, at: Date.now(), ok: false }; // retry sooner (BLOCKLIST_RETRY)
  return text;
}

// ---- Allowlist (live-fetched) — exempt known-good domains from blocking -----
// Aggressive blocklists (like HaGeZi PRO) occasionally block a domain a service
// genuinely needs — CDNs, auth, push, app APIs (Tubi, Xbox, Twitch, Instagram
// Graph, …). This curated allowlist un-blocks them: the SW never blocks a host
// on this list even when the blocklist matches it. Default = anudeepND's
// whitelist; override with HALCYON_ALLOWLIST_URL. Same normalizer → bare domains.
// List © anudeepND: https://github.com/anudeepND/whitelist
const ALLOWLIST_URL =
  process.env.HALCYON_ALLOWLIST_URL ||
  "https://raw.githubusercontent.com/anudeepND/whitelist/master/domains/whitelist.txt";
const ALLOWLIST_TTL = 12 * 60 * 60 * 1000;
const ALLOWLIST_RETRY = 30 * 60 * 1000;
let allowlist = { text: "", at: 0, ok: false };

async function getAllowlist() {
  const ttl = allowlist.ok ? ALLOWLIST_TTL : ALLOWLIST_RETRY;
  if (allowlist.text && Date.now() - allowlist.at < ttl) return allowlist.text;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    const r = await fetch(ALLOWLIST_URL, { signal: ctrl.signal });
    clearTimeout(timer);
    if (r.ok) {
      const norm = normalizeBlocklist(await r.text()); // reuse bare-domain normalizer
      if (norm.split("\n").length > 20) {
        allowlist = { text: norm, at: Date.now(), ok: true };
        console.log(`  Allowlist refreshed: ${norm.split("\n").length} domains`);
        return norm;
      }
    }
  } catch {
    /* offline / upstream down — fall back to bundled snapshot below */
  }
  let text = allowlist.text;
  if (!text) {
    try {
      text = readFileSync(join(publicDir, "allowlist.txt"), "utf8");
    } catch {
      text = "";
    }
  }
  allowlist = { text, at: Date.now(), ok: false };
  return text;
}

// ---- AI content-farm blocklist (optional, live-fetched) -------------------
// alvi-se's uBlock list of AI "slop" content farms. Opinionated (blocks whole
// domains judged AI-generated, a few of them borderline-legit), so it's its own
// opt-in toggle, kept separate from the objective ad/security blocklist. Same
// normalizer (||domain^$… → bare domain). The SW only fetches this when its
// toggle is on. Override with HALCYON_AIBLOCKLIST_URL.
// List © alvi-se: https://github.com/alvi-se/ai-ublock-blacklist
const AIBLOCKLIST_URL =
  process.env.HALCYON_AIBLOCKLIST_URL ||
  "https://raw.githubusercontent.com/alvi-se/ai-ublock-blacklist/master/list.txt";
const AIBLOCKLIST_TTL = 12 * 60 * 60 * 1000;
const AIBLOCKLIST_RETRY = 30 * 60 * 1000;
let aiBlocklist = { text: "", at: 0, ok: false };

async function getAiBlocklist() {
  const ttl = aiBlocklist.ok ? AIBLOCKLIST_TTL : AIBLOCKLIST_RETRY;
  if (aiBlocklist.text && Date.now() - aiBlocklist.at < ttl) return aiBlocklist.text;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    const r = await fetch(AIBLOCKLIST_URL, { signal: ctrl.signal });
    clearTimeout(timer);
    if (r.ok) {
      const norm = normalizeBlocklist(await r.text());
      if (norm.split("\n").length > 100) {
        aiBlocklist = { text: norm, at: Date.now(), ok: true };
        console.log(`  AI content-farm blocklist refreshed: ${norm.split("\n").length} domains`);
        return norm;
      }
    }
  } catch {
    /* offline / upstream down — fall back to bundled snapshot below */
  }
  let text = aiBlocklist.text;
  if (!text) {
    try {
      text = readFileSync(join(publicDir, "ai-blocklist.txt"), "utf8");
    } catch {
      text = "";
    }
  }
  aiBlocklist = { text, at: Date.now(), ok: false };
  return text;
}

// ---- Tracking-param stripping (DandelionSprout LegitimateURLShortener) -----
// A live-fetched AdGuard $removeparam list of tracking query params (utm_*,
// fbclid, gclid, …). We parse the GLOBAL rules — plain param names + global
// /regex/ rules — into JSON and serve them; proxy.js strips these params from
// URLs you navigate to. Domain-scoped and value-pattern rules are skipped for
// now. Override the source with HALCYON_REMOVEPARAMS_URL.
// List © DandelionSprout: https://github.com/DandelionSprout/adfilt
const REMOVEPARAMS_URL =
  process.env.HALCYON_REMOVEPARAMS_URL ||
  "https://raw.githubusercontent.com/DandelionSprout/adfilt/refs/heads/master/LegitimateURLShortener.txt";
const REMOVEPARAMS_TTL = 12 * 60 * 60 * 1000; // 12h (list expires 12h)
const REMOVEPARAMS_RETRY = 30 * 60 * 1000;
let removeparams = { json: "", at: 0, ok: false };

function parseRemoveparams(text) {
  const plain = new Set();
  const regex = [];
  for (let line of text.split("\n")) {
    line = line.trim();
    if (!line || line[0] === "!") continue;
    // Only lines starting with "$" are global option-only rules; anything with
    // a domain/URL-pattern prefix (||foo^…, /?r=…, &uclick=…) is scoped — skip.
    if (line[0] !== "$") continue;
    const opts = line.slice(1);
    const i = opts.indexOf("removeparam=");
    if (i === -1) continue;
    const before = opts.slice(0, i); // options before, e.g. "doc,"
    const tail = opts.slice(i + "removeparam=".length);
    let value, after; // value = string (plain) or {re,flags}; after = trailing options
    if (tail[0] === "/") {
      // regex value: /re/flags, greedy to the last "/" (domains carry no "/")
      const m = tail.match(/^\/(.+)\/([a-z]*)(?:,(.*))?$/);
      if (!m) continue;
      value = { re: m[1], flags: m[2] };
      after = m[3] || "";
    } else {
      const c = tail.indexOf(",");
      value = c === -1 ? tail : tail.slice(0, c);
      after = c === -1 ? "" : tail.slice(c + 1);
    }
    // Skip positively-scoped rules — a domain= (before or after) that isn't
    // all-negation ("everywhere except…", which we treat as global).
    const dom = (before + "," + after).match(/domain=([^,]+)/);
    if (dom && !dom[1].split("|").every((d) => d.startsWith("~"))) continue;
    if (typeof value === "string") {
      if (value && value[0] !== "~" && /^[\w.%-]+$/.test(value)) plain.add(value);
    } else {
      try {
        new RegExp(value.re, value.flags); // validate
        regex.push({ source: value.re, flags: value.flags });
      } catch {}
    }
  }
  return JSON.stringify({ plain: [...plain], regex });
}

async function getRemoveparams() {
  const ttl = removeparams.ok ? REMOVEPARAMS_TTL : REMOVEPARAMS_RETRY;
  if (removeparams.json && Date.now() - removeparams.at < ttl) return removeparams.json;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    const r = await fetch(REMOVEPARAMS_URL, { signal: ctrl.signal });
    clearTimeout(timer);
    if (r.ok) {
      const json = parseRemoveparams(await r.text());
      const n = JSON.parse(json).plain.length;
      if (n > 100) {
        removeparams = { json, at: Date.now(), ok: true };
        console.log(`  URL-cleaner rules refreshed: ${n} params + regexes`);
        return json;
      }
    }
  } catch {
    /* offline / upstream down — serve last-known or empty (cleaning no-ops) */
  }
  if (!removeparams.json) removeparams.json = '{"plain":[],"regex":[]}';
  removeparams.at = Date.now();
  removeparams.ok = false;
  return removeparams.json;
}

// Baseline hardening headers for everything WE serve (the shell + runtime).
// Proxied page content is produced by the service worker, not here.
function baseHeaders(res) {
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Allow our own origin and the studybuddy.website reachability prober to frame
  // the shell — the prober loads it hidden and reads the postMessage beacon below
  // to confirm a link is really Halcyon (not a filter block page). frame-ancestors
  // is the ONLY CSP directive, so it doesn't touch Scramjet's eval/wasm/blob needs.
  // (Replaces X-Frame-Options: SAMEORIGIN, which can't allow a specific cross-origin.)
  res.setHeader("Content-Security-Policy", "frame-ancestors 'self' https://studybuddy.website");
  // Everything we serve here is public, non-credentialed static content (shell,
  // runtime, live lists). Allow cross-origin reads so front links on other hosts
  // can pull the runtime + lists from this origin. The tunnel stays gated.
  res.setHeader("Access-Control-Allow-Origin", "*");
}

function sendFile(res, filePath, { immutable = false } = {}) {
  const type = MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
  baseHeaders(res);
  res.setHeader("Content-Type", type);
  if (immutable) {
    // The runtime is deployed as a versioned set of files, but the URLs stay
    // stable. Caching those URLs as immutable can permanently leave a browser
    // with old controller/WASM/transport files after a proxy upgrade, causing
    // mixed engine versions and failures to load every proxied site.
    res.setHeader("Cache-Control", "no-cache");
  }
  createReadStream(filePath).pipe(res);
}

// ---- Auth helpers ---------------------------------------------------------
// A signed, stateless session token: "<expMs>.<hmac>". No server storage — the
// HMAC proves we issued it and the expiry bounds it. Used as a cookie (same-origin)
// or a ?t= query param (cross-origin fronts) to authorize the wisp tunnel.
function signSession(ttlMs = SESSION_TTL_MS) {
  const exp = String(Date.now() + ttlMs);
  const sig = createHmac("sha256", SESSION_SECRET).update(exp).digest("base64url");
  return `${exp}.${sig}`;
}
function verifySession(token) {
  if (!token || typeof token !== "string") return false;
  const dot = token.indexOf(".");
  if (dot < 1) return false;
  const exp = token.slice(0, dot);
  const expect = createHmac("sha256", SESSION_SECRET).update(exp).digest("base64url");
  const a = Buffer.from(token.slice(dot + 1));
  const b = Buffer.from(expect);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  return Number(exp) > Date.now();
}
// ---- Proof-of-work challenge ----------------------------------------------
// Signed, stateless challenge: the client must find `number` in [0,POW_DIFFICULTY)
// with sha256(salt + number) === challenge. We sign (salt.challenge.exp) so the
// solution can be verified later without storing anything, and track spent tokens
// briefly to stop replay. Verify is O(1) — one hash + one HMAC.
const powSha = (s) => createHash("sha256").update(s).digest("hex");
function makeChallenge() {
  const salt = randomBytes(12).toString("hex");
  const number = randomInt(0, POW_DIFFICULTY);
  const challenge = powSha(salt + number);
  const exp = Date.now() + POW_TTL_MS;
  const payload = `${salt}.${challenge}.${exp}`;
  const sig = createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  return { salt, challenge, max: POW_DIFFICULTY, token: `${payload}.${sig}` };
}
const usedChallenges = new Map(); // token -> exp (one-time use; evicted on expiry)
const MAX_USED_CHALLENGES = 5_000;
function verifyPow(token, number) {
  if (!token || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 4) return false;
  const [salt, challenge, exp, sig] = parts;
  const expect = createHmac("sha256", SESSION_SECRET)
    .update(`${salt}.${challenge}.${exp}`)
    .digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false; // not ours
  if (!(Number(exp) > Date.now())) return false; //                    expired
  if (usedChallenges.has(token)) return false; //                      replay
  if (!Number.isInteger(number) || powSha(salt + String(number)) !== challenge) return false;
  if (usedChallenges.size >= MAX_USED_CHALLENGES) {
    const now = Date.now();
    for (const [k, e] of usedChallenges) if (e <= now) usedChallenges.delete(k);
    // Keep unexpired replay records; temporarily reject additional solves at capacity.
    if (usedChallenges.size >= MAX_USED_CHALLENGES) return false;
  }
  usedChallenges.set(token, Number(exp));
  return true;
}

function isAuthed(req) {
  if (!GATE_ON) return true;
  // Legacy passphrase cookie.
  if (AUTH_TOKEN) {
    const m = (req.headers.cookie || "").match(/(?:^|;\s*)halcyon_auth=([a-f0-9]{64})/);
    if (m) {
      const a = Buffer.from(m[1]);
      const b = Buffer.from(AUTH_TOKEN);
      if (a.length === b.length && timingSafeEqual(a, b)) return true;
    }
  }
  // PoW session — cookie (same-origin) or ?t= token (cross-origin front).
  if (POW_ON) {
    const c = (req.headers.cookie || "").match(/(?:^|;\s*)halcyon_sess=([^;]+)/);
    if (c && verifySession(decodeURIComponent(c[1]))) return true;
    try {
      const t = new URL(req.url, "http://x").searchParams.get("t");
      if (t && verifySession(t)) return true;
    } catch {}
  }
  return false;
}

function wispTicketSessionIdentity(req) {
  const cookieHeader = req.headers.cookie || "";
  if (AUTH_TOKEN) {
    const passwordCookie = cookieHeader.match(/(?:^|;\s*)halcyon_auth=([a-f0-9]{64})/);
    if (passwordCookie) return { subject: "password-session", identity: "password:" + passwordCookie[1] };
  }
  if (POW_ON) {
    const cookie = cookieHeader.match(/(?:^|;\s*)halcyon_sess=([^;]+)/);
    if (cookie) {
      const token = decodeURIComponent(cookie[1]);
      if (verifySession(token)) return { subject: "pow-session", identity: "pow:" + token };
    }
    try {
      const token = new URL(req.url, "http://local").searchParams.get("t");
      if (token && verifySession(token)) return { subject: "pow-session", identity: "pow:" + token };
    } catch {}
  }
  return null;
}

const BODY_TOO_LARGE = Symbol("body too large");

function readBody(req, cap = 4096) {
  return new Promise((resolve) => {
    let chunks = [];
    let size = 0;
    let tooLarge = false;
    let done = false;
    const finish = (value) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };

    req.on("data", (c) => {
      if (tooLarge) return;
      size += c.length;
      if (size > cap) {
        tooLarge = true;
        chunks = [];
        finish(BODY_TOO_LARGE);
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    req.on("close", () => finish(tooLarge ? BODY_TOO_LARGE : null));
    req.on("error", () => finish(null));
  });
}

function loginPage(error = false) {
  return `<!doctype html><html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="robots" content="noindex"/><title>Halcyon</title>
<style>
  :root{color-scheme:dark}
  *{box-sizing:border-box}
  body{margin:0;height:100vh;display:grid;place-items:center;
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
    color:#f4eee1;background:radial-gradient(1000px 600px at 20% 0%,rgba(31,209,163,.16),transparent 60%),
    radial-gradient(900px 500px at 100% 20%,rgba(255,138,76,.12),transparent 55%),#040b09}
  form{width:320px;padding:34px 30px;border-radius:22px;text-align:center;
    background:rgba(255,250,240,.05);border:1px solid rgba(255,250,240,.12);
    backdrop-filter:blur(20px);box-shadow:0 24px 60px rgba(0,0,0,.5)}
  .orb{width:44px;height:44px;border-radius:50%;margin:0 auto 16px;
    background:linear-gradient(118deg,#1fd1a3,#ffd27a,#ff8a4c);
    box-shadow:0 0 18px rgba(31,209,163,.5)}
  h1{font-size:22px;margin:0 0 4px;letter-spacing:-.5px}
  p{color:#9ba79a;font-size:13px;margin:0 0 22px}
  input{width:100%;padding:13px 15px;border-radius:11px;font-size:15px;
    background:rgba(0,0,0,.3);border:1px solid rgba(255,250,240,.14);color:#f4eee1;outline:none}
  input:focus{border-color:rgba(31,209,163,.7)}
  button{width:100%;margin-top:12px;padding:13px;border:0;border-radius:11px;
    font-size:15px;font-weight:700;color:#0a1a14;cursor:pointer;
    background:linear-gradient(118deg,#1fd1a3,#ffd27a,#ff8a4c)}
  .err{color:#ff8f8f;font-size:12.5px;margin-top:12px;min-height:1em}
</style></head><body>
<form method="POST" action="/login">
  <div class="orb"></div>
  <h1>Halcyon</h1>
  <p>This proxy is private. Enter the passphrase.</p>
  <input type="password" name="password" placeholder="Passphrase" autofocus autocomplete="current-password"/>
  <button type="submit">Unlock</button>
  <div class="err">${error ? "Incorrect passphrase." : ""}</div>
</form></body></html>`;
}

// The proof-of-work gate page. It fetches a signed challenge, solves it in the
// browser (chunked so the tab stays responsive), POSTs the solution to /auth to
// mint the session cookie, then reloads into the app. Fully self-contained — no
// external scripts, no gated app assets — so it renders on any front host.
function gatePage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="robots" content="noindex"/><title>Halcyon</title>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
<link href="https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,900;1,9..144,500&family=Hanken+Grotesk:wght@400;500&display=swap" rel="stylesheet"/>
<style>
  :root{color-scheme:dark}*{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;
    font-family:"Hanken Grotesk",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#f4eee1;
    background:
      radial-gradient(1100px 680px at 16% -8%,rgba(31,209,163,.18),transparent 58%),
      radial-gradient(980px 560px at 112% 10%,rgba(255,138,76,.14),transparent 55%),
      radial-gradient(760px 700px at 50% 122%,rgba(255,210,122,.08),transparent 60%),
      #050d0b}
  .card{position:relative;width:min(92vw,352px);padding:46px 40px 40px;border-radius:26px;text-align:center;
    background:linear-gradient(180deg,rgba(255,250,240,.055),rgba(255,250,240,.018));
    border:1px solid rgba(255,250,240,.1);
    box-shadow:0 30px 80px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.06);
    animation:rise .7s cubic-bezier(.22,1,.36,1) both}
  @keyframes rise{from{opacity:0;transform:translateY(14px) scale(.98)}to{opacity:1;transform:none}}
  .gorb{width:64px;height:64px;border-radius:18px;margin:0 auto 20px;display:grid;place-items:center;
    background:linear-gradient(135deg,#2bd9ad,#ffd27a 52%,#ff8a4c);
    box-shadow:0 12px 30px rgba(31,209,163,.32),0 8px 20px rgba(255,138,76,.22);
    animation:float 3.4s ease-in-out infinite}
  .gorb svg{width:76%;height:76%;display:block}
  @keyframes float{0%,100%{transform:translateY(0)}50%{transform:translateY(-5px)}}
  h1{font-family:"Fraunces",Georgia,serif;font-weight:900;font-size:36px;line-height:1;margin:0 0 9px;
    letter-spacing:-.02em;background:linear-gradient(108deg,#34f0be,#ffd27a 52%,#ff8a4c);
    -webkit-background-clip:text;background-clip:text;color:transparent}
  .tag{font-family:"Fraunces",Georgia,serif;font-style:italic;font-weight:500;font-size:14.5px;color:#9ba79a;margin:0 0 24px}
  p#s{color:#8b988c;font-size:12.5px;letter-spacing:.02em;margin:0;min-height:1.2em}
  .bar{position:relative;width:128px;height:3px;margin:18px auto 0;border-radius:3px;background:rgba(255,250,240,.08);overflow:hidden}
  .bar::after{content:"";position:absolute;top:0;bottom:0;left:0;width:42%;border-radius:3px;
    background:linear-gradient(90deg,transparent,#34f0be,#ffd27a,transparent);animation:slide 1.5s ease-in-out infinite}
  @keyframes slide{0%{transform:translateX(-120%)}100%{transform:translateX(320%)}}
  @media (prefers-reduced-motion:reduce){.card,.gorb,.bar::after{animation:none}}
</style></head><body>
<div class="card">
  <div class="gorb"><svg viewBox="0 0 64 64"><circle cx="32" cy="26" r="9" fill="#0b2620"/><g stroke="#0b2620" stroke-width="4" stroke-linecap="round" fill="none"><path d="M12 42 C 18 37 24 37 32 42 S 46 47 52 42"/><path d="M18 50 C 22 46.5 27 46.5 32 50 S 42 53.5 46 50"/></g></svg></div>
  <h1>Halcyon</h1>
  <p class="tag">A calm window on the open web.</p>
  <p id="s">Checking your browser…</p>
  <div class="bar"></div>
</div>
<script>
(function(){
  var s=document.getElementById('s');
  function fail(m){s.textContent=m;}
  function sha256hex(a){
    function R(n,x){return (x>>>n)|(x<<(32-n));}
    var K=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    var h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a,h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19;
    var by=[],i; for(i=0;i<a.length;i++)by.push(a.charCodeAt(i)&0xff);
    var bl=by.length*8; by.push(0x80); while(by.length%64!==56)by.push(0);
    by.push(0,0,0,0,(bl>>>24)&0xff,(bl>>>16)&0xff,(bl>>>8)&0xff,bl&0xff);
    var w=new Array(64),j;
    for(j=0;j<by.length;j+=64){
      for(i=0;i<16;i++)w[i]=(by[j+i*4]<<24)|(by[j+i*4+1]<<16)|(by[j+i*4+2]<<8)|(by[j+i*4+3]);
      for(i=16;i<64;i++){var x1=w[i-15],x2=w[i-2];var s0=R(7,x1)^R(18,x1)^(x1>>>3);var s1=R(17,x2)^R(19,x2)^(x2>>>10);w[i]=(w[i-16]+s0+w[i-7]+s1)|0;}
      var A=h0,B=h1,C=h2,D=h3,E=h4,F=h5,G=h6,H=h7;
      for(i=0;i<64;i++){var S1=R(6,E)^R(11,E)^R(25,E);var ch=(E&F)^(~E&G);var t1=(H+S1+ch+K[i]+w[i])|0;var S0=R(2,A)^R(13,A)^R(22,A);var mj=(A&B)^(A&C)^(B&C);var t2=(S0+mj)|0;H=G;G=F;F=E;E=(D+t1)|0;D=C;C=B;B=A;A=(t1+t2)|0;}
      h0=(h0+A)|0;h1=(h1+B)|0;h2=(h2+C)|0;h3=(h3+D)|0;h4=(h4+E)|0;h5=(h5+F)|0;h6=(h6+G)|0;h7=(h7+H)|0;
    }
    function hx(x){return ((x>>>0).toString(16)).padStart(8,'0');}
    return hx(h0)+hx(h1)+hx(h2)+hx(h3)+hx(h4)+hx(h5)+hx(h6)+hx(h7);
  }
  fetch('/challenge',{cache:'no-store'}).then(function(r){return r.json()}).then(function(c){
    var n=0,CHUNK=25000;
    function submit(num){
      s.textContent='Almost there…';
      fetch('/auth',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({token:c.token,number:num})})
        .then(function(r){return r.json()}).then(function(d){
          if(d&&d.ok){location.reload()} else {fail('Could not verify — reload to retry.');}
        }).catch(function(){fail('Network error — reload to retry.');});
    }
    function step(){
      var end=Math.min(n+CHUNK,c.max);
      for(;n<end;n++){ if(sha256hex(c.salt+n)===c.challenge){return submit(n);} }
      if(n<c.max){ setTimeout(step,0); } else { fail('Could not verify — reload to retry.'); }
    }
    step();
  }).catch(function(){fail('Network error — reload to retry.');});
})();
</script>
</body></html>`;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    let path = decodeURIComponent(url.pathname);

    // Caddy on-demand-TLS allowlist check (internal; Caddy 404s it publicly).
    // Answered before rate-limit/auth so onboarding a batch of domains isn't
    // throttled and doesn't need a passphrase.
    if (path === "/_tls-check") {
      const ok = allowedDomain(url.searchParams.get("domain") || "");
      res.writeHead(ok ? 200 : 403, { "Content-Type": "text/plain" });
      return res.end(ok ? "ok" : "no");
    }

    if (req.method === "GET" && path === "/healthz") {
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      return res.end("ok\n");
    }

    const ip = clientIp(req);

    // General per-IP request ceiling (stops runaway scripts; generous for NATs).
    if (!httpLimiter(ip)) {
      res.writeHead(429, { "Content-Type": "text/plain", "Retry-After": "60" });
      return res.end("Too many requests — slow down.");
    }

    // ---- Short-lived Cloudflare Wisp ticket --------------------------------
    // The browser asks Halcyon for a ticket only after its existing access gate
    // succeeds. The Worker verifies the ticket with a public key and never
    // calls Render for the browsing data plane.
    if (path === "/wisp-ticket") {
      const origin = req.headers.origin;
      if (!origin || !requestOriginAllowed(req, { requireOrigin: true })) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        return res.end("Origin not allowed");
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Vary", "Origin");
      res.setHeader("Cache-Control", "no-store");
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
      }
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("POST only");
      }
      const ticketBody = await readBody(req, 1024);
      if (ticketBody === BODY_TOO_LARGE) {
        res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: "Request too large." }));
      }
      if (ticketBody === null) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: "Bad request." }));
      }
      if (!wispTicketLimiter(ip)) {
        res.writeHead(429, { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60" });
        return res.end("Too many ticket requests.");
      }
      if (WISP_TICKET_REQUIRE_AUTH && !GATE_ON) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: "Enable HALCYON_POW or HALCYON_PASSWORD before issuing Wisp tickets." }));
      }
      if (GATE_ON && !isAuthed(req)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: "Authentication required." }));
      }
      const privateKeyB64 = process.env.HALCYON_WISP_SIGNING_PRIVATE_KEY_B64 || "";
      const workerUrl = process.env.HALCYON_WISP_URL || "";
      if (!privateKeyB64 || !workerUrl) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: "Cloudflare Wisp ticket signing is not configured." }));
      }
      const identity = wispTicketSessionIdentity(req) || {
        subject: "ungated-client",
        identity: "ungated:" + ip
      };
      try {
        const result = createWispTicketUrl({
          baseUrl: workerUrl,
          privateKeyB64,
          origin,
          subject: identity.subject,
          sessionId: identity.identity,
          issuer: process.env.HALCYON_WISP_ISSUER || "halcyon",
          audience: process.env.HALCYON_WISP_AUDIENCE || "wispcloud",
          ttlSeconds: num("HALCYON_WISP_TICKET_TTL_S", 300),
        });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify(result));
      } catch (error) {
        console.error("[Halcyon] Wisp ticket issuance failed:", error instanceof Error ? error.message : "unknown error");
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: "Wisp ticket service is unavailable." }));
      }
    }

    // ---- Accounts & profiles. Reachable without the proxy gate (logging in
    // syncs your data; it doesn't authorize the tunnel). Does its own
    // rate-limiting + CORS so cross-origin mirror fronts can use it. ----
    if (accounts.match(path)) {
      const secure = req.headers["x-forwarded-proto"] === "https";
      return accounts.handle(req, res, { ip, secure });
    }

    // ---- PoW gate endpoints (public + CORS so cross-origin front links can use
    // them). GET /challenge hands out a signed puzzle; POST /auth takes the
    // solution and mints the session — a cookie (same-origin) + a token in the
    // JSON body (for the ?t= cross-origin tunnel). ----
    if (path === "/challenge" || path === "/auth") {
      const origin = req.headers.origin;
      if (origin && !requestOriginAllowed(req)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        return res.end("Origin not allowed");
      }
      if (origin) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
      }
      if (!POW_ON) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        return res.end("Not found");
      }
      if (path === "/challenge") {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        return res.end(JSON.stringify(makeChallenge()));
      }
      // path === "/auth"
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "text/plain" });
        return res.end("POST only");
      }
      if (!loginLimiter(ip)) {
        res.writeHead(429, { "Content-Type": "text/plain", "Retry-After": "60" });
        return res.end("Too many attempts — wait a minute.");
      }
      const raw = await readBody(req);
      if (raw === BODY_TOO_LARGE) {
        res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
        return res.end('{"ok":false,"error":"request too large"}');
      }
      if (raw === null) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        return res.end('{"ok":false,"error":"bad request"}');
      }
      let token = "";
      let number = NaN;
      try {
        const j = JSON.parse(raw);
        token = j.token || "";
        number = Number(j.number);
      } catch {
        const p = new URLSearchParams(raw);
        token = p.get("token") || "";
        number = Number(p.get("number"));
      }
      if (!verifyPow(token, number)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        return res.end('{"ok":false}');
      }
      const session = signSession();
      const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": `halcyon_sess=${session}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(
          SESSION_TTL_MS / 1000
        )}${secure}`,
      });
      return res.end(JSON.stringify({ ok: true, token: session }));
    }

    // Public assets — served even when not authed (with the permissive CORS from
    // baseHeaders) so a cross-origin front link can pull the runtime + live lists
    // from this origin. The app shell (index.html etc.) stays gated below.
    const PUBLIC_ASSET =
      Object.prototype.hasOwnProperty.call(runtimeFiles, path) ||
      path === "/blocklist.txt" ||
      path === "/allowlist.txt" ||
      path === "/ai-blocklist.txt" ||
      path === "/removeparams.json" ||
      path === "/discord-adblock.css" ||
      isPublicStatic(path);

    // ---- Access gate ----
    if (GATE_ON) {
      // Legacy passphrase login (only when a passphrase is configured).
      if (AUTH_TOKEN && path === "/login") {
        if (req.method === "POST") {
          // Strict limit on login attempts — brute-force defense.
          if (!loginLimiter(ip)) {
            res.writeHead(429, { "Content-Type": "text/plain", "Retry-After": "60" });
            return res.end("Too many attempts — wait a minute.");
          }
          const body = await readBody(req);
          if (body === BODY_TOO_LARGE) {
            res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" });
            return res.end("Request too large.");
          }
          if (body === null) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            return res.end("Bad request.");
          }
          const pw = new URLSearchParams(body).get("password") || "";
          const submitted = createHash("sha256").update(pw + "::halcyon-auth").digest();
          const expected = Buffer.from(AUTH_TOKEN, "hex");
          const ok =
            submitted.length === expected.length && timingSafeEqual(submitted, expected);
          if (ok) {
            const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
            res.writeHead(303, {
              Location: "/",
              "Set-Cookie": `halcyon_auth=${AUTH_TOKEN}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${secure}`,
            });
            return res.end();
          }
          res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
          return res.end(loginPage(true));
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(loginPage(false));
      }

      if (!PUBLIC_ASSET && !isAuthed(req)) {
        const wantsHtml = (req.headers.accept || "").includes("text/html");
        if (wantsHtml) {
          // PoW mode shows the challenge page; passphrase mode redirects to /login.
          if (POW_ON) {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            return res.end(gatePage());
          }
          res.writeHead(303, { Location: "/login" });
          return res.end();
        }
        res.writeHead(401, { "Content-Type": "text/plain" });
        return res.end("Unauthorized");
      }
    }

    // Runtime files (scramjet / controller / transport).
    if (Object.prototype.hasOwnProperty.call(runtimeFiles, path)) {
      return sendFile(res, runtimeFiles[path], { immutable: true });
    }

    // Discord cosmetic ad-block stylesheet (live-fetched upstream, cached).
    if (path === "/discord-adblock.css") {
      const css = await getDiscordCss();
      baseHeaders(res);
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=21600"); // 6h, matches TTL
      return res.end(css);
    }

    // Ad/tracker blocklist — live-refreshed from OISD (cached), bundled fallback.
    // Served here (before the static handler) so it self-updates instead of
    // being the frozen public/blocklist.txt snapshot.
    if (path === "/blocklist.txt") {
      const list = await getBlocklist();
      baseHeaders(res);
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=3600"); // 1h browser cache
      return res.end(list);
    }

    // Allowlist — domains the SW must never block (overrides the blocklist).
    if (path === "/allowlist.txt") {
      const list = await getAllowlist();
      baseHeaders(res);
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=3600");
      return res.end(list);
    }

    // AI content-farm blocklist (its own opt-in toggle, separate from adblock).
    if (path === "/ai-blocklist.txt") {
      const list = await getAiBlocklist();
      baseHeaders(res);
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=3600");
      return res.end(list);
    }

    // Tracking-param rules (parsed from LegitimateURLShortener, live-refreshed).
    if (path === "/removeparams.json") {
      const json = await getRemoveparams();
      baseHeaders(res);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=3600");
      return res.end(json);
    }

    // Static site.
    if (path === "/") path = "/index.html";
    const safe = normalize(path).replace(/^(\.\.[/\\])+/, "");
    const filePath = join(frontDir, safe);
    if (filePath.startsWith(frontDir) && existsSync(filePath) && statSync(filePath).isFile()) {
      // (/blocklist.txt is handled dynamically above; this serves the rest.)
      return sendFile(res, filePath);
    }

    // Proxy-prefixed paths belong to the service worker. If one reaches the
    // server, the SW missed it — 404 rather than leaking the app shell.
    if (path.startsWith("/~/") || path.startsWith("/scram/")) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not found");
    }

    // SPA fallback for unknown non-asset routes.
    if (!extname(path)) {
      return sendFile(res, join(frontDir, "index.html"));
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  } catch (err) {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Server error");
    console.error(err);
  }
});

// Bound incomplete HTTP requests without limiting upgraded WebSocket lifetimes.
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;

// Wisp websocket upgrade — the tunnel the proxy rides on. Gated by the session
// (passphrase cookie, Turnstile cookie, or ?t= token) so an exposed instance
// can't be used as an anonymous relay.
server.on("upgrade", (req, socket, head) => {
  const pathOnly = req.url.split("?")[0];
  // Same-origin uses the cookie at /wisp/. Cross-origin FRONT links can't use a
  // ?t= query (the wisp transport requires the WS URL to end with "/"), so they
  // pass the session token as a path segment: /wisp/<token>/.
  // Accept the tunnel on BOTH the random same-origin path (WISP_SEG) and the
  // stable "/wisp/" — cross-origin fronts/relays translate their own random path
  // to "/wisp/" server-side (the filter never sees it), so the backend must keep
  // honoring "/wisp/" or every cross-origin mirror breaks.
  const SEGS = WISP_SEG === "wisp" ? "wisp" : "(?:wisp|" + WISP_SEG + ")";
  const tok = pathOnly.match(new RegExp("^/" + SEGS + "/([^/]+)/?$"));
  const pathToken = tok ? tok[1] : null;
  if (!(pathOnly.endsWith("/wisp/") || pathOnly.endsWith("/" + WISP_SEG + "/") || pathToken)) {
    socket.end();
    return;
  }
  // Browser WebSocket handshakes must originate from this app or a configured mirror.
  if (!requestOriginAllowed(req, { requireOrigin: true })) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const authed = isAuthed(req) || (pathToken ? verifySession(pathToken) : false);
  if (GATE_ON && !authed) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  if (pathToken) req.url = "/wisp/"; // normalize the path for the wisp server
  // Per-IP tunnel guardrails: new-connection rate + concurrent-connection cap,
  // so one client can't open unbounded tunnels (egress blow-up / DoS).
  const ip = clientIp(req);
  if (!wispLimiter(ip) || (wispConns.get(ip) || 0) >= MAX_WISP_CONCURRENT) {
    socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n");
    socket.destroy();
    return;
  }
  if (wispSockets.size >= MAX_WISP_TOTAL) {
    socket.write("HTTP/1.1 503 Service Unavailable\r\nRetry-After: 5\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  wispConns.set(ip, (wispConns.get(ip) || 0) + 1);
  wispSockets.add(socket);
  socket.on("close", () => {
    wispSockets.delete(socket);
    const n = (wispConns.get(ip) || 1) - 1;
    if (n <= 0) wispConns.delete(ip);
    else wispConns.set(ip, n);
    if (shuttingDown && wispSockets.size === 0 && shutdownTimer) {
      clearTimeout(shutdownTimer);
      shutdownTimer = undefined;
    }
  });
  wisp.routeRequest(req, socket, head);
});

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  ${signal} received; stopping new requests.`);
  server.close((err) => {
    if (err) {
      process.exitCode = 1;
      console.error("  HTTP server shutdown failed:", err);
    }
  });
  if (wispSockets.size > 0) {
    shutdownTimer = setTimeout(() => {
      console.warn(`  Closing ${wispSockets.size} remaining Wisp connection(s).`);
      for (const socket of wispSockets) socket.destroy();
    }, 15_000);
  }
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

server.listen(PORT, HOST, () => {
  console.log(`\n  Halcyon → http://localhost:${PORT}  (bound to ${HOST})`);
  console.log(`  Transport: end-to-end encrypted (libcurl). Relay sees no plaintext.`);
  console.log(`  DNS resolver: ${DNS_SERVERS.join(", ")}`);
  console.log(
    `  Guardrails: ports ${ALLOWED_PORTS.join("/")}, UDP off, ` +
      `${DENY_HOSTS.length} host denies; ≤${MAX_WISP_CONCURRENT} tunnels/IP + rate limits.`
  );
  if (POW_ON) {
    console.log(`  Access gate: ON (proof-of-work, difficulty ${POW_DIFFICULTY}).`);
  } else if (AUTH_TOKEN) {
    console.log(`  Access gate: ON (passphrase required).`);
  } else if (HOST !== "127.0.0.1" && HOST !== "localhost") {
    console.log(
      `  ⚠  WARNING: exposed on ${HOST} with NO passphrase — this is an open proxy.\n` +
        `     Set HALCYON_PASSWORD before exposing it to anyone else.`
    );
  }
  console.log("");
});
