// Halcyon Discord bot — "links via Discord only" distribution + self-serve BYOD.
//
// Slash commands:
//   (member)
//   [🎲 button] → the link dispenser: members tap a button in a dedicated channel
//                  and privately get ONE random, currently-live mirror (not the
//                  whole list). Posted with the staff /dispenser command.
//   /check <url> → which network content checks block/clear a link, via the Filter Fleet
//                  (public reply; runs the full 13-checker fleet)
//   /byod add    → a verified member turns a domain THEY own into a Halcyon mirror
//   (staff — ManageGuild)
//   /dispenser   → post the dispenser button panel in the current channel
//   /links       → the full working-links list (staff audit; was member-facing)
//   /status      → live reachability of every mirror (staff audit; was member-facing)
//   /addlink, /removelink → manage the gate-KV link set
//
// It also runs an auto-updating #status board (STATUS_CHANNEL_ID) with a
// "Check a link" button → a modal where anyone pastes a URL and privately gets back
// whether it's a live Halcyon mirror, or whether an arbitrary site works through
// Halcyon (best-effort: reachability + a known-incompatible list). The checker has
// an SSRF guard so it can't be used to probe the server's internal network.
//
// /byod is the automated version of the staff `deploy/add-domain.sh` flow: it only
// works for verified members, only accepts a domain that ALREADY resolves to this
// server (so nobody can allowlist a domain they don't control), is rate-limited per
// user, and appends the domain to domains.txt — which Caddy re-reads live to issue
// the on-demand TLS cert. No restart, no staff step.
import {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  MessageFlags,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { resolve4 } from "node:dns/promises";
import { readFile, appendFile, writeFile } from "node:fs/promises";
import { probe, StatusMonitor, formatAlert, STATE_EMOJI, UP, DEGRADED, DOWN } from "./health.js";

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const GUILD_ID = process.env.DISCORD_GUILD_ID || ""; // set = instant command updates
const LINKS_URL =
  process.env.LINKS_URL || "https://novaro1.github.io/halcyon/links.json";
const PASSPHRASE = process.env.HALCYON_PASSPHRASE || "";
const BRAND = 0x1fd1a3;

// --- BYOD config ---
const MEMBER_ROLE_ID = process.env.MEMBER_ROLE_ID || "";          // require this role
const DOMAINS_FILE = process.env.HALCYON_DOMAINS_FILE || "/data/domains.txt";
const CNAME_TARGET = process.env.HALCYON_CNAME_TARGET || "vps-aef380a6.vps.ovh.us";
const MAX_PER_DAY = Number(process.env.BYOD_MAX_PER_DAY || 3);
let SERVER_IP = process.env.HALCYON_SERVER_IP || "";

// --- #status board + link checker ---
const STATUS_CHANNEL_ID = process.env.STATUS_CHANNEL_ID || "";
const STATUS_INTERVAL_MIN = Number(process.env.STATUS_INTERVAL_MIN || 5);
// Optional ops channel: the bot posts here only when a mirror's health CHANGES
// (up↔degraded↔down), so staff hear about outages without watching #status.
const STATUS_ALERT_CHANNEL_ID = process.env.STATUS_ALERT_CHANNEL_ID || "";
// Optional role to @mention on an outage (not on recovery). Blank = no ping.
const STATUS_ALERT_ROLE_ID = process.env.STATUS_ALERT_ROLE_ID || "";
// How many polls in a row a new state must hold before it's alerted (anti-flap).
const STATUS_CONFIRM = Number(process.env.STATUS_CONFIRM_THRESHOLD || 2);

// --- Weekly heartbeat ---
// A once-a-week community "check-in" post (links up, member count, a friendly
// nudge) so the server keeps a visible pulse. Unlike the live #status board,
// this is a NEW message each week. Defaults to the #status channel because the
// bot can always post there; point HEARTBEAT_CHANNEL_ID elsewhere for more reach.
const HEARTBEAT_CHANNEL_ID = process.env.HEARTBEAT_CHANNEL_ID || STATUS_CHANNEL_ID;
const HEARTBEAT_DAY = Number(process.env.HEARTBEAT_DAY ?? 0);    // 0=Sun .. 6=Sat (UTC)
const HEARTBEAT_HOUR = Number(process.env.HEARTBEAT_HOUR ?? 21); // hour of day, UTC
const HEARTBEAT_ROLE_ID = process.env.HEARTBEAT_ROLE_ID || "";   // optional @mention; blank = no ping
const HEARTBEAT_FILE = process.env.HALCYON_HEARTBEAT_FILE || "/data/state/heartbeat.json";
const HEARTBEAT_ENABLED = String(process.env.HEARTBEAT_ENABLED ?? "1") !== "0";
const HEARTBEAT_TEST = String(process.env.HEARTBEAT_TEST ?? "0") === "1"; // fire once on boot (verify)
let heartbeatLastDate = null; // "YYYY-MM-DD" (UTC) of the last fire, persisted
// Dispenser weekly quota — a LADDER, never unlimited (except staff, an admin
// convenience). Base for everyone, a bump for boosters, and higher caps the more
// invites you've earned (the invite-reward roles). Highest matching tier wins.
const DISPENSE_WEEKLY_LIMIT = Number(process.env.HALCYON_DISPENSE_WEEKLY || 3); // base, no role
const DISPENSE_BOOSTER_LIMIT = Number(process.env.HALCYON_DISPENSE_BOOSTER || 8); // server boosters
const DISPENSE_FILE = process.env.HALCYON_DISPENSE_FILE || "/data/state/dispense.json";
const STAFF_UNLIMITED = (process.env.HALCYON_STAFF_UNLIMITED || "1") !== "0"; // staff are exempt from the cap
// Invite-reward tiers: "RoleName:weeklyLimit" pairs. Role names resolved to IDs on
// ready. Climbing tiers (more invites) = more weekly links.
const DISPENSE_TIERS = (process.env.HALCYON_DISPENSE_TIERS || "Recruiter:5,Connector:8,Ambassador:12,Booster:8")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .reduce((map, pair) => {
    const i = pair.lastIndexOf(":");
    const n = i > 0 ? Number(pair.slice(i + 1)) : NaN;
    if (i > 0 && n > 0) map[pair.slice(0, i).trim().toLowerCase()] = n;
    return map;
  }, {});
const GATE_URL =
  process.env.HALCYON_GATE_URL ||
  (() => { try { return new URL(LINKS_URL).origin; } catch { return ""; } })();
// --- Filter Fleet /check ---
// /check <url> queries the user's own filter-checker fleet (the Filter Fleet API)
// and shows which network content checks block vs clear the domain — the in-house
// of running Solar's `/check all`. The fleet is keyed + quota-limited, so the key
// lives here server-side (never exposed to members) and should be a DEDICATED fleet
// key so its usage is attributable and revocable on its own.
const FLEET_URL = process.env.FLEET_URL || "";   // e.g. https://filter-fleet-xxxx.run.app
const FLEET_KEY = process.env.FLEET_KEY || "";    // a dedicated fleet API key
// /check runs the fleet's whole default set — all 13 non-opt-in checkers
// (Tier-1 vendor-global + Linewize + the Tier-3 single-district ones). paloalto
// is never requested (opt-in, slow, needs Okta creds). ~13 quota runs per fresh
// check; the fleet's 10-min cache makes repeat checks of the same link free.
// Optional: restrict /check to one channel (e.g. #filter-check). Blank = anywhere.
const CHECK_CHANNEL_ID = process.env.CHECK_CHANNEL_ID || "";
// Per-user throttle so a few members can't drain the fleet's hourly quota. The
// fleet's own 10-min verdict cache makes repeat checks of the same link free.
const CHECK_COOLDOWN_MS = Number(process.env.CHECK_COOLDOWN_SEC || 15) * 1000;
const CHECK_MAX_PER_HOUR = Number(process.env.CHECK_MAX_PER_HOUR || 8);
// Pretty names for the fleet's checker ids.
const FLEET_NAMES = {
  fortiguard: "FortiGuard", cisco: "Cisco Umbrella", deledao: "Deledao", senso: "Senso",
  "blocksi-web": "Blocksi", "blocksi-ai": "Blocksi AI", goguardian: "GoGuardian",
  lightspeed: "Lightspeed", securly: "Securly", linewize: "Linewize", paloalto: "Palo Alto",
  iboss: "iBoss", lanschool: "LanSchool", aristotle: "AristotleK12",
};
const fleetName = (id) => FLEET_NAMES[id] || id;

// Sites known to not (fully) work through the Scramjet proxy.
const KNOWN_BROKEN = [
  { rx: /(^|\.)youtube\.com$/, note: "YouTube video playback is unreliable through the proxy (SABR streaming)" },
  { rx: /(^|\.)youtu\.be$/, note: "YouTube video playback is unreliable through the proxy (SABR streaming)" },
  { rx: /(^|\.)googlevideo\.com$/, note: "YouTube's video CDN doesn't play through the proxy" },
];

if (!TOKEN || !CLIENT_ID) {
  console.error("Missing DISCORD_TOKEN and/or DISCORD_CLIENT_ID — see bot/README.md");
  process.exit(1);
}

async function detectServerIp() {
  if (SERVER_IP) return;
  try {
    const r = await fetch("https://api.ipify.org", { signal: AbortSignal.timeout(5000) });
    SERVER_IP = (await r.text()).trim();
  } catch {
    /* leave blank — /byod will skip the points-here check if we never learn it */
  }
}

async function fetchMirrors() {
  try {
    const r = await fetch(LINKS_URL, { cache: "no-store" });
    if (!r.ok) return [];
    const d = await r.json();
    return Array.isArray(d.mirrors) ? d.mirrors : [];
  } catch {
    return [];
  }
}

// Add/remove a link by POSTing to the gate's /bot/links (same URL + ?key= as
// LINKS_URL). The gate writes it to KV, read live — so no redeploy, no VPS.
async function writeLink(op, payload) {
  if (!/\/bot\/links/.test(LINKS_URL))
    return { ok: false, error: "LINKS_URL isn't the gate /bot/links endpoint — can't write" };
  try {
    const r = await fetch(LINKS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op, ...payload }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: d.error || `HTTP ${r.status}` };
    return { ok: true, ...d };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Reachable = the server answers with ANY HTTP response (incl. the 401 gate).
async function ping(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6000);
  try {
    await fetch(url, { redirect: "manual", signal: ctrl.signal });
    clearTimeout(t);
    return true;
  } catch {
    clearTimeout(t);
    return false;
  }
}

// ---------------------------------------------------------------- BYOD utils ---

function normalizeDomain(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.$/, "")
    .replace(/\s+/g, "");
}

function isValidDomain(d) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(d)) return false; // not a bare IP
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d);
}

function memberHasRole(member, roleId) {
  const roles = member?.roles;
  if (!roles) return false;
  if (roles.cache) return roles.cache.has(roleId);
  if (Array.isArray(roles)) return roles.includes(roleId);
  return false;
}

async function readAllowlist() {
  try {
    const txt = await readFile(DOMAINS_FILE, "utf8");
    return txt
      .split("\n")
      .map((l) => l.trim().toLowerCase())
      .filter((l) => l && !l.startsWith("#"));
  } catch {
    return [];
  }
}

async function appendDomain(domain) {
  let prefix = "";
  try {
    const txt = await readFile(DOMAINS_FILE, "utf8");
    if (txt.length && !txt.endsWith("\n")) prefix = "\n";
  } catch {
    /* file may not exist yet */
  }
  await appendFile(DOMAINS_FILE, prefix + domain + "\n");
}

// simple in-memory per-user rate limiter (resets on restart; that's fine)
const rl = new Map(); // userId -> [timestamps ms]
function rateCheck(userId) {
  const now = Date.now();
  const day = 24 * 3600 * 1000;
  const hits = (rl.get(userId) || []).filter((t) => now - t < day);
  rl.set(userId, hits);
  if (hits.length >= MAX_PER_DAY) {
    return { ok: false, retryHrs: Math.max(1, Math.ceil((day - (now - hits[0])) / 3600000)) };
  }
  return { ok: true };
}
function rateRecord(userId) {
  const hits = rl.get(userId) || [];
  hits.push(Date.now());
  rl.set(userId, hits);
}

async function handleByodAdd(i) {
  if (!i.inGuild()) {
    return i.reply({ content: "Run this in the server, not a DM.", flags: MessageFlags.Ephemeral });
  }
  if (MEMBER_ROLE_ID && !memberHasRole(i.member, MEMBER_ROLE_ID)) {
    return i.reply({
      content: "🔒 You need to be a **verified member** to add a domain. Verify in the server first, then try again.",
      flags: MessageFlags.Ephemeral,
    });
  }

  const raw = i.options.getString("domain") || "";
  const domain = normalizeDomain(raw);

  if (!isValidDomain(domain)) {
    return i.reply({
      content: `❌ \`${raw}\` doesn't look like a valid domain. Example: \`unblock.example.com\``,
      flags: MessageFlags.Ephemeral,
    });
  }

  const rate = rateCheck(i.user.id);
  if (!rate.ok) {
    return i.reply({
      content: `⏳ You've hit the limit of **${MAX_PER_DAY} domains/day**. Try again in ~${rate.retryHrs}h, or ask staff in the BYOD channel.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  await i.deferReply({ flags: MessageFlags.Ephemeral });

  const allow = await readAllowlist();
  if (allow.includes(domain)) {
    return i.editReply(`✅ \`${domain}\` is already set up — just open it and log in as usual.`);
  }

  let ips = [];
  try {
    ips = await resolve4(domain);
  } catch {
    ips = [];
  }
  if (!ips.length) {
    return i.editReply(
      `❌ \`${domain}\` doesn't resolve yet. Point it at Halcyon, wait a few minutes, then run this again:\n` +
        `• Subdomain → **CNAME** → \`${CNAME_TARGET}\`\n` +
        (SERVER_IP ? `• Root/apex domain → **A record** → \`${SERVER_IP}\`` : "")
    );
  }
  if (SERVER_IP && !ips.includes(SERVER_IP)) {
    return i.editReply(
      `❌ \`${domain}\` points to \`${ips.join(", ")}\`, not Halcyon (\`${SERVER_IP}\`). Fix the DNS record and try again:\n` +
        `• Subdomain → **CNAME** → \`${CNAME_TARGET}\`\n` +
        `• Root/apex domain → **A record** → \`${SERVER_IP}\``
    );
  }

  rateRecord(i.user.id);
  try {
    await appendDomain(domain);
  } catch (e) {
    console.error("[byod] append failed:", e);
    return i.editReply("⚠️ Couldn't save the domain right now — please ping staff in the BYOD channel.");
  }
  console.log(`[byod] ${i.user.tag} (${i.user.id}) added ${domain}`);

  const msg =
    `✅ **\`${domain}\`** is now a working Halcyon mirror!\n` +
    `Give it ~30 seconds for the HTTPS certificate, then open it and log in like normal. 🌿`;

  return i.editReply(msg);
}

// -------------------------------------------------------- link checker + status ---

function isPrivateIp(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return true; // unparseable = treat as unsafe
  return (
    p[0] === 0 || p[0] === 10 || p[0] === 127 ||
    (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 169 && p[1] === 254) ||
    (p[0] === 192 && p[1] === 168) ||
    p[0] >= 224 // multicast / reserved
  );
}

// Guard so the checker can't be used to probe internal / cloud-metadata addresses.
async function resolvesToPrivate(host) {
  const literal = /^\d+\.\d+\.\d+\.\d+$/.test(host);
  const ips = literal ? [host] : await resolve4(host).catch(() => []);
  return ips.length > 0 && ips.some(isPrivateIp);
}

// Combined: is this one of OUR mirrors (uptime), or does an arbitrary site work?
async function checkLink(raw) {
  const t = String(raw || "").trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) && !/^https?:\/\//i.test(t)) {
    return "❌ I can only check http/https links.";
  }
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(t) ? t : "https://" + t);
  } catch {
    return "❌ That doesn't look like a valid link. Try something like `https://example.com`.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "❌ I can only check http/https links.";
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") ||
    (await resolvesToPrivate(host))
  ) {
    return "❌ I can't check internal or private addresses.";
  }

  const mirrors = await fetchMirrors();
  const mirrorHosts = new Set(
    mirrors.map((m) => { try { return new URL(m.url).hostname.toLowerCase(); } catch { return ""; } })
  );

  // (a) One of our mirrors → real health (serving the Halcyon page, not just
  // answering with some error/parked/block page).
  if (mirrorHosts.has(host)) {
    const r = await probe("https://" + host + "/");
    if (r.state === UP) {
      return `🟢 **${host}** is an official Halcyon mirror and it's **up** — open it and log in as usual.`;
    }
    if (r.state === DEGRADED) {
      return `🟠 **${host}** is an official Halcyon mirror but it's **having trouble** right now (${r.reason}). Try another from **/links**.`;
    }
    return `🔴 **${host}** is an official Halcyon mirror but it's **not responding right now**. Try another from **/links**.`;
  }

  // (b) Any other site → reachability + known-incompatibility hint.
  const reachable = await ping(url.href);
  if (!reachable) {
    return `🔴 **${host}** looks **down or unreachable** right now — Halcyon can only open sites that are actually online.`;
  }
  const broken = KNOWN_BROKEN.find((b) => b.rx.test(host));
  if (broken) {
    return `⚠️ **${host}** is online, but it's **known to have issues** through Halcyon — ${broken.note}. You can try it, but it may not fully work.`;
  }
  return `✅ **${host}** is online and should **work through Halcyon**. Open a mirror from **/links**, log in, and paste the link into the address bar.`;
}

// ---- /check: query the Filter Fleet for a domain's filter verdicts -----------
// Per-user throttle: a short cooldown + an hourly cap, independent of BYOD.
const checkRl = new Map(); // userId -> [timestamps ms]
function checkRate(userId) {
  const now = Date.now();
  const hits = (checkRl.get(userId) || []).filter((t) => now - t < 3600_000);
  checkRl.set(userId, hits);
  const last = hits[hits.length - 1];
  if (last && now - last < CHECK_COOLDOWN_MS) {
    return { ok: false, msg: `⏳ One sec — try again in ${Math.ceil((CHECK_COOLDOWN_MS - (now - last)) / 1000)}s.` };
  }
  if (hits.length >= CHECK_MAX_PER_HOUR) {
    const mins = Math.max(1, Math.ceil((3600_000 - (now - hits[0])) / 60_000));
    return { ok: false, msg: `⏳ You've used your ${CHECK_MAX_PER_HOUR} checks this hour. Try again in ~${mins}m.` };
  }
  return { ok: true };
}
function checkRecord(userId) {
  const hits = checkRl.get(userId) || [];
  hits.push(Date.now());
  checkRl.set(userId, hits);
}

// Call the fleet for all 13 default checkers (no checker= param).
async function fleetCheck(domain) {
  if (!FLEET_URL || !FLEET_KEY) return { ok: false, error: "not_configured" };
  let u;
  try {
    u = new URL("/api/check", FLEET_URL);
  } catch {
    return { ok: false, error: "bad_fleet_url" };
  }
  u.searchParams.set("url", domain);
  // no checker param → the fleet's full default set (all 13 non-opt-in checkers)
  try {
    const r = await fetch(u, { headers: { "x-api-key": FLEET_KEY }, signal: AbortSignal.timeout(45000) });
    const d = await r.json().catch(() => ({}));
    if (r.status === 429) return { ok: false, error: "quota" };
    if (r.status === 401) return { ok: false, error: "unauthorized" };
    if (!r.ok) return { ok: false, error: d.error || `HTTP ${r.status}` };
    return { ok: true, data: d };
  } catch (e) {
    return { ok: false, error: e.name === "TimeoutError" ? "timeout" : e.message };
  }
}

// Turn a fleet response into an embed: clears / blocked / couldn't-check, grouped.
// Keep category labels short enough to stay on one line in the embed.
function shorten(s, n = 46) {
  s = String(s || "").trim();
  return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s;
}

function fleetEmbed(domain, data) {
  const rows = Array.isArray(data.results) ? data.results : [];
  const okRows = rows.filter((r) => r.ok);
  const clears = okRows.filter((r) => !r.blocked);
  const blocked = okRows.filter((r) => r.blocked);
  const errored = rows.filter((r) => !r.ok);
  const anyCached = rows.some((r) => r.cached);
  const n = okRows.length;

  const color =
    n === 0 ? BRAND : blocked.length === 0 ? 0x57f287 : clears.length === 0 ? 0xed4245 : 0xfee75c;

  // Headline verdict.
  const header =
    n === 0
      ? "### ⚠️ No verdict available"
      : blocked.length === 0
      ? `### 🟢 Clears all ${n} filters`
      : clears.length === 0
      ? `### 🔴 Blocked on all ${n} filters`
      : `### 🟡 Clears ${clears.length} of ${n} filters`;

  // At-a-glance ratio bar: one square per checker, in the fleet's order.
  const square = (r) => (!r.ok ? "🟨" : r.blocked ? "🟥" : "🟩");
  const bar = rows.map(square).join("");

  // Per-checker line: status dot · bold name · category chip.
  const dot = (r) => (!r.ok ? "🟡" : r.blocked ? "🔴" : "🟢");
  const label = (r) =>
    r.ok ? shorten(r.category || "—") : shorten(r.error || "couldn't reach checker");
  const line = (r) => `${dot(r)} **${fleetName(r.checker)}**  \`${label(r)}\``;

  const parts = [header, `\`${domain}\`  ${bar}`];
  if (blocked.length) parts.push("", "**🚫 Blocked**", ...blocked.map(line));
  if (clears.length) parts.push("", "**✅ Clears**", ...clears.map(line));
  if (errored.length) parts.push("", "**⚠️ Couldn't check**", ...errored.map(line));

  const foot =
    "Full fleet · Tier-3 (iBoss/LanSchool/Aristotle) read one district and can drift";

  return new EmbedBuilder()
    .setColor(color)
    .setAuthor({ name: "Filter check" })
    .setDescription(parts.join("\n"))
    .setFooter({ text: foot + (anyCached ? " · 🔁 cached" : "") });
}

async function handleCheck(i) {
  if (CHECK_CHANNEL_ID && i.channelId !== CHECK_CHANNEL_ID) {
    return i.reply({ content: `Use this in <#${CHECK_CHANNEL_ID}>.`, flags: MessageFlags.Ephemeral });
  }
  if (MEMBER_ROLE_ID && i.inGuild() && !memberHasRole(i.member, MEMBER_ROLE_ID)) {
    return i.reply({
      content: "🔒 Verify as a member first, then you can check links.",
      flags: MessageFlags.Ephemeral,
    });
  }
  if (!FLEET_URL || !FLEET_KEY) {
    return i.reply({ content: "⚠️ The link checker isn't set up yet — ping staff.", flags: MessageFlags.Ephemeral });
  }

  const domain = normalizeDomain(i.options.getString("url") || "");
  if (!isValidDomain(domain)) {
    return i.reply({
      content: `❌ \`${i.options.getString("url")}\` doesn't look like a domain. Try \`example.com\`.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  const rate = checkRate(i.user.id);
  if (!rate.ok) return i.reply({ content: rate.msg, flags: MessageFlags.Ephemeral });

  checkRecord(i.user.id);
  await i.deferReply(); // public — seeing each other's checks keeps the channel active

  const res = await fleetCheck(domain);
  if (!res.ok) {
    const msg =
      res.error === "quota"
        ? "⏳ The checker's at its limit for now — give it a few minutes and try again."
        : res.error === "timeout"
        ? "⚠️ The checker took too long to answer — try again in a moment."
        : res.error === "unauthorized" || res.error === "not_configured" || res.error === "bad_fleet_url"
        ? "⚠️ The link checker isn't set up right — ping staff."
        : `⚠️ Couldn't check that right now (${res.error}).`;
    return i.editReply(msg);
  }
  await i.editReply({ embeds: [fleetEmbed(domain, res.data)] });
}

function buildCheckModal() {
  return new ModalBuilder()
    .setCustomId("halcyon_check_modal")
    .setTitle("Check a link")
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId("url")
          .setLabel("Paste a link (a Halcyon mirror or any site)")
          .setPlaceholder("https://example.com")
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(300)
      )
    );
}

async function handleCheckSubmit(i) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await checkLink(i.fields.getTextInputValue("url"));
  await i.editReply(result);
}

// The auto-updating #status board, with the Check-a-link button.
let statusMessage = null;
const monitor = new StatusMonitor({ confirmThreshold: STATUS_CONFIRM });

function hostLabel(url) {
  try { return new URL(url).hostname; } catch { return url; }
}

// One probe sweep of everything we watch — each mirror gets the deep Halcyon
// health check; the login gate gets a plain reachability ping (it's not a
// Halcyon app, so there's no page signature to match). We hit the network once
// per cycle and hand the same results to both the board and the alerter.
async function probeAll() {
  const mirrors = await fetchMirrors();
  const results = await Promise.all(mirrors.map((m) => probe(m.url)));
  let gate = null;
  if (GATE_URL) {
    const up = await ping(GATE_URL);
    gate = { url: GATE_URL, state: up ? UP : DOWN, reason: up ? "ok" : "unreachable", gate: true };
  }
  return { results, gate };
}

// Public board content — an honest summary. A mirror counts as healthy only if
// it's actually serving the Halcyon page; per-host detail is kept for the ops
// channel rather than shown to everyone.
function statusPayload({ results, gate }) {
  const total = results.length;
  const up = results.filter((r) => r.state === UP).length;
  const gateBad = gate && gate.state !== UP;

  const header =
    total === 0
      ? "⚪ **No mirrors configured**"
      : up === total && !gateBad
      ? "🟢 **All systems operational**"
      : up === 0
      ? "🔴 **All mirrors are having trouble**" + (gateBad ? " · login gate issue" : "")
      : `🟠 **${up}/${total} mirrors healthy**` + (gateBad ? " · login gate issue" : "");

  const content =
    "## 🌿 Halcyon — Status\n" +
    `${header} · updated <t:${Math.floor(Date.now() / 1000)}:R>\n\n` +
    "Not sure if a link works? Click **Check a link** and paste it — I'll tell you if it's a live Halcyon " +
    "mirror, or whether a site works through Halcyon. Only you see the result.";

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("halcyon_check").setEmoji("🔎").setLabel("Check a link").setStyle(ButtonStyle.Primary)
  );
  return { content, components: [row] };
}

async function ensureStatusMessage(payload) {
  if (!STATUS_CHANNEL_ID) return;
  const ch = await client.channels.fetch(STATUS_CHANNEL_ID).catch(() => null);
  if (!ch || !ch.isTextBased?.()) {
    return console.error("[status] channel missing or not text — check STATUS_CHANNEL_ID + bot access");
  }
  if (!payload) payload = statusPayload(await probeAll());
  try {
    const recent = await ch.messages.fetch({ limit: 25 });
    statusMessage = recent.find((m) => m.author.id === client.user.id && m.components?.length) || null;
  } catch { /* no read history — just post a fresh one */ }
  if (statusMessage) {
    await statusMessage.edit(payload).catch(async () => { statusMessage = await ch.send(payload); });
  } else {
    statusMessage = await ch.send(payload).catch((e) => { console.error("[status] post failed:", e.message); return null; });
  }
  if (statusMessage) console.log(`[status] board live in #${ch.name}`);
}

// Fire a line in the ops channel for each CONFIRMED health change. Outages
// (down/degraded) optionally @mention the alert role; recoveries never ping.
async function postAlerts(transitions) {
  if (!STATUS_ALERT_CHANNEL_ID || !transitions.length) return;
  const ch = await client.channels.fetch(STATUS_ALERT_CHANNEL_ID).catch(() => null);
  if (!ch || !ch.isTextBased?.()) {
    return console.error("[status] alert channel missing/not text — check STATUS_ALERT_CHANNEL_ID + bot access");
  }
  for (const t of transitions) {
    const label = t.result.gate ? "login gate" : hostLabel(t.key);
    const line = formatAlert(t, { label, roleId: STATUS_ALERT_ROLE_ID });
    await ch.send(line).catch((e) => console.error("[status] alert send failed:", e.message));
  }
}

// One full cycle: probe everything, refresh the board, then detect + alert on
// confirmed state changes.
async function pollCycle() {
  if (!STATUS_CHANNEL_ID) return;
  const snap = await probeAll();
  const payload = statusPayload(snap);
  if (!statusMessage) await ensureStatusMessage(payload);
  else await statusMessage.edit(payload).catch(async () => { statusMessage = null; await ensureStatusMessage(payload); });

  const all = [...snap.results, ...(snap.gate ? [snap.gate] : [])];
  const transitions = monitor.update(all);
  if (transitions.length) {
    console.log("[status] " + transitions.map((t) => `${hostLabel(t.key)} ${t.from}→${t.to}`).join(", "));
    await postAlerts(transitions);
  }
}

// ----------------------------------------------------------------- heartbeat ---
// A weekly "we're alive, links are up" digest. Fires once on HEARTBEAT_DAY at or
// after HEARTBEAT_HOUR (UTC). The firing date is persisted so a restart can't
// double-post and a window missed by a short outage still catches up that day.
async function loadHeartbeatDate() {
  try { return JSON.parse(await readFile(HEARTBEAT_FILE, "utf8")).lastDate || ""; }
  catch { return ""; }
}
async function saveHeartbeatDate(d) {
  try { await writeFile(HEARTBEAT_FILE, JSON.stringify({ lastDate: d })); }
  catch (e) { console.error("[heartbeat] couldn't save state:", e.message); }
}
async function postHeartbeat() {
  if (!HEARTBEAT_CHANNEL_ID) return;
  const ch = await client.channels.fetch(HEARTBEAT_CHANNEL_ID).catch(() => null);
  if (!ch || !ch.isTextBased?.()) {
    return console.error("[heartbeat] channel missing/not text — check HEARTBEAT_CHANNEL_ID (defaults to STATUS_CHANNEL_ID)");
  }
  let total = 0, up = 0;
  try { const s = await probeAll(); total = s.results.length; up = s.results.filter((r) => r.state === UP).length; }
  catch { /* network hiccup — counts stay 0, message still goes out */ }
  let members = null;
  if (GUILD_ID) {
    const g = client.guilds.cache.get(GUILD_ID) || (await client.guilds.fetch(GUILD_ID).catch(() => null));
    members = g?.memberCount ?? null;
  }
  const statusLine =
    total === 0
      ? "🟢 links are being set up — check back soon"
      : up >= total
      ? `🟢 **all ${total} links are live** — grab them with \`/links\``
      : `🟠 **${up}/${total} links live right now** — \`/links\` always shows the ones that work`;
  const memberLine = members != null ? `👥 **${members} members** in the crew\n` : "";
  const ping = HEARTBEAT_ROLE_ID ? ` <@&${HEARTBEAT_ROLE_ID}>` : "";
  const content =
    "## 💓 Halcyon weekly check-in\n" +
    statusLine + "\n" +
    memberLine +
    "🛡️ gate and filters running clean\n\n" +
    `blocked somewhere new this week? you've got ${total || "your"} backups in \`/links\`. ` +
    "found a dead link or got an idea? drop it in suggestions and we'll jump on it 🙏" +
    (ping ? `\n${ping}` : "");
  await ch
    .send({
      content,
      allowedMentions: HEARTBEAT_ROLE_ID ? { roles: [HEARTBEAT_ROLE_ID] } : { parse: [] },
    })
    .then(() => console.log(`[heartbeat] posted in #${ch.name}`))
    .catch((e) => console.error("[heartbeat] post failed:", e.message));
}
async function heartbeatTick() {
  if (!HEARTBEAT_ENABLED || !HEARTBEAT_CHANNEL_ID) return;
  const now = new Date();
  if (now.getUTCDay() !== HEARTBEAT_DAY || now.getUTCHours() < HEARTBEAT_HOUR) return;
  const key = now.toISOString().slice(0, 10); // the target day's date (UTC)
  if (heartbeatLastDate === key) return;
  heartbeatLastDate = key;
  await saveHeartbeatDate(key);
  await postHeartbeat();
}

// ------------------------------------------------------------------ commands ---

const commands = [
  // /links and /status both list the whole mirror set, so they're staff-only now —
  // members get links one-at-a-time through the dispenser button instead.
  new SlashCommandBuilder()
    .setName("links")
    .setDescription("Show the full working-links list (staff)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption((o) =>
      o
        .setName("filters")
        .setDescription("Only show links that clear ALL of these network checks (comma-separated, e.g. Linewize, iBoss)")
        .setRequired(false)
        .setAutocomplete(true)
    ),
  new SlashCommandBuilder()
    .setName("status")
    .setDescription("Check which Halcyon links are reachable right now (staff)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption((o) =>
      o
        .setName("filters")
        .setDescription("Only check links that clear ALL of these network checks (comma-separated, e.g. Linewize, iBoss)")
        .setRequired(false)
        .setAutocomplete(true)
    ),
  new SlashCommandBuilder()
    .setName("check")
    .setDescription("Check which network content checks block or clear a link")
    .addStringOption((o) =>
      o.setName("url").setDescription("A domain or link, e.g. cool-game.io").setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("byod")
    .setDescription("Bring your own domain — turn a domain you own into a Halcyon mirror")
    .addSubcommand((sc) =>
      sc
        .setName("add")
        .setDescription("Add a domain you've already pointed at Halcyon")
        .addStringOption((o) =>
          o.setName("domain").setDescription("e.g. unblock.example.com").setRequired(true)
        )
    ),
  new SlashCommandBuilder()
    .setName("dispenser")
    .setDescription("Post the link-dispenser button panel in this channel (staff)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder()
    .setName("addlink")
    .setDescription("Add a Halcyon link to the list (staff)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption((o) =>
      o.setName("url").setDescription("Full link, e.g. https://storage.googleapis.com/mybucket/index.html").setRequired(true)
    )
    .addStringOption((o) =>
      o
        .setName("filters")
        .setDescription("Filters it beats, comma-separated, e.g. GoGuardian, Linewize")
        .setRequired(false)
    )
    .addStringOption((o) =>
      o.setName("host").setDescription("Override the host shown (auto-detected from the URL if blank)").setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName("removelink")
    .setDescription("Remove a Halcyon link from the list (staff)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption((o) =>
      o.setName("url").setDescription("The link's URL or host to remove").setRequired(true)
    ),
].map((c) => c.toJSON());

async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(TOKEN);
  const route = GUILD_ID
    ? Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID)
    : Routes.applicationCommands(CLIENT_ID);
  await rest.put(route, { body: commands });
  console.log(
    `Registered ${commands.length} commands ${GUILD_ID ? "to guild " + GUILD_ID : "globally (may take ~1h)"}.`
  );
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once("ready", async () => {
  console.log(`Halcyon bot online as ${client.user.tag}`);
  await buildTierRoleLimits().catch(() => {});
  await loadDispenseCounts().catch(() => {});
  console.log(
    `BYOD: ${MEMBER_ROLE_ID ? "verified-member-gated" : "any member"}, ` +
      `server IP ${SERVER_IP || "(unknown)"}, ${MAX_PER_DAY}/user/day → ${DOMAINS_FILE}`
  );
  if (STATUS_CHANNEL_ID) {
    await pollCycle().catch((e) => console.error("[status] first poll failed:", e.message));
    setInterval(() => pollCycle().catch(() => {}), Math.max(1, STATUS_INTERVAL_MIN) * 60000);
    console.log(
      `[status] polling every ${STATUS_INTERVAL_MIN}m, confirm=${STATUS_CONFIRM}, ` +
        (STATUS_ALERT_CHANNEL_ID ? `alerts → channel ${STATUS_ALERT_CHANNEL_ID}` : "alerts off (set STATUS_ALERT_CHANNEL_ID)")
    );
  } else {
    console.log("[status] STATUS_CHANNEL_ID not set — status board + checker disabled");
  }

  console.log(
    FLEET_URL && FLEET_KEY
      ? `[check] /check live → fleet ${new URL(FLEET_URL).host}` +
          (CHECK_CHANNEL_ID ? `, channel ${CHECK_CHANNEL_ID}` : ", any channel") +
          `, ${CHECK_MAX_PER_HOUR}/user/hr`
      : "[check] /check disabled — set FLEET_URL + FLEET_KEY"
  );

  if (HEARTBEAT_ENABLED && HEARTBEAT_CHANNEL_ID) {
    heartbeatLastDate = await loadHeartbeatDate();
    if (HEARTBEAT_TEST) {
      console.log("[heartbeat] HEARTBEAT_TEST=1 — posting one check-in now");
      await postHeartbeat().catch((e) => console.error("[heartbeat] test post failed:", e.message));
    }
    await heartbeatTick().catch(() => {}); // catch up if we booted into the weekly window
    setInterval(() => heartbeatTick().catch(() => {}), 20 * 60000); // re-check every 20m
    console.log(`[heartbeat] weekly check-in → channel ${HEARTBEAT_CHANNEL_ID}, day ${HEARTBEAT_DAY} @ ${HEARTBEAT_HOUR}:00 UTC`);
  } else {
    console.log("[heartbeat] disabled (set HEARTBEAT_CHANNEL_ID or STATUS_CHANNEL_ID)");
  }
});

// --- /links pagination -------------------------------------------------------
// A small embed showing a few links per page + Prev/Next buttons. The page index
// is encoded in the button customId (links_page_<n>) so it's stateless — a press
// just refetches the live list and re-renders, with no collector to time out or
// break across a bot restart.
const LINKS_PER_PAGE = 5;

// Parse the comma-separated "filters" query into a list of lowercased terms.
function parseFilterQuery(q) {
  return String(q || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

// A link "beats" a term if any of its filter tags contains that term (substring,
// case-insensitive — so "blocksi" matches "Blocksi Web"). With several terms the
// link must beat ALL of them (AND).
function linkMatchesTerms(mirror, terms) {
  if (!terms.length) return true;
  const tags = (Array.isArray(mirror.filters) ? mirror.filters : []).map((f) => String(f).toLowerCase());
  return terms.every((t) => tags.some((tag) => tag.includes(t)));
}

// Distinct filter names across all mirrors, for autocomplete suggestions.
function allFilterNames(mirrors) {
  const seen = new Map(); // lower -> original casing
  for (const m of mirrors) {
    for (const f of Array.isArray(m.filters) ? m.filters : []) {
      const k = String(f).toLowerCase();
      if (!seen.has(k)) seen.set(k, String(f));
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

// Autocomplete for the /links "filters" option. Completes the last comma-separated
// segment against the live set of filter names, keeping any already-typed ones.
async function handleLinksAutocomplete(i) {
  const focused = i.options.getFocused() || "";
  const mirrors = await fetchMirrors();
  const names = allFilterNames(mirrors);
  const parts = focused.split(",");
  const last = parts[parts.length - 1].trim().toLowerCase();
  const prefix = parts.slice(0, -1).map((s) => s.trim()).filter(Boolean);
  const prefixLower = prefix.map((s) => s.toLowerCase());
  const choices = names
    .filter((n) => n.toLowerCase().includes(last) && !prefixLower.includes(n.toLowerCase()))
    .slice(0, 25)
    .map((n) => {
      const full = [...prefix, n].join(", ");
      return { name: full.length <= 100 ? full : n, value: full.slice(0, 100) };
    });
  return i.respond(choices).catch(() => {});
}

function buildLinksPage(allMirrors, page, filterQuery = "") {
  const terms = parseFilterQuery(filterQuery);
  const mirrors = allMirrors.filter((m) => linkMatchesTerms(m, terms));
  const total = mirrors.length;
  const pages = Math.max(1, Math.ceil(total / LINKS_PER_PAGE));
  const p = Math.min(Math.max(page, 0), pages - 1);
  const slice = mirrors.slice(p * LINKS_PER_PAGE, p * LINKS_PER_PAGE + LINKS_PER_PAGE);
  const filterLabel = terms.length
    ? ` beating ${filterQuery.split(",").map((s) => s.trim()).filter(Boolean).join(" + ")}`
    : "";
  let desc;
  if (!total) {
    desc = terms.length
      ? `_No links currently clear **${filterQuery.split(",").map((s) => s.trim()).filter(Boolean).join(" + ")}**._\nTry fewer checks, or \`/links\` with no filter to see them all.`
      : "_No links available right now — check back soon._";
  } else {
    desc = slice
      .map((m) => {
        const beats =
          Array.isArray(m.filters) && m.filters.length
            ? `\n   ↳ beats: **${m.filters.join(", ")}**`
            : "";
        return `• ${m.url}${beats}`;
      })
      .join("\n");
  }
  const embed = new EmbedBuilder()
    .setColor(BRAND)
    .setTitle(`🌿 Halcyon — working links${filterLabel}`)
    .setDescription(desc)
    .setFooter({
      text: `Page ${p + 1}/${pages} · ${total} link${total === 1 ? "" : "s"}${terms.length ? " match" : ""} · pick the one that beats your filter`,
    });
  const components = [];
  // Encode the active filter query in the button id so paging keeps it (stateless).
  const q = encodeURIComponent(filterQuery || "");
  const prevId = `links_page_${p - 1}_${q}`;
  const nextId = `links_page_${p + 1}_${q}`;
  // Discord customId cap is 100 chars; only add the pager if it fits and is needed.
  if (pages > 1 && prevId.length <= 100 && nextId.length <= 100) {
    components.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(prevId)
          .setEmoji("◀")
          .setLabel("Prev")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(p === 0),
        new ButtonBuilder()
          .setCustomId(nextId)
          .setEmoji("▶")
          .setLabel("Next")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(p === pages - 1)
      )
    );
  }
  return { embeds: [embed], components };
}

// --- link dispenser ----------------------------------------------------------
// A dedicated channel holds one persistent "Get a working link" button (posted by
// staff with /dispenser). Clicking it hands the member ONE random, currently-live
// mirror, privately (ephemeral). Blocked on their filter? Click again for another.
// This replaces dumping the whole list: links stay gated behind the button, and a
// scraper only ever sees one at a time.
function shuffle(a) {
  for (let k = a.length - 1; k > 0; k--) {
    const j = Math.floor(Math.random() * (k + 1));
    [a[k], a[j]] = [a[j], a[k]];
  }
  return a;
}

// Pick one random, currently-live mirror. Narrows candidates with the poller's
// cached health when it's warm, then confirms the chosen one with a fresh probe
// so we never hand out a link that just went down. Returns {mirror,result} or
// {mirror:null, reason}.
async function pickLiveMirror(terms = []) {
  const mirrors = (await fetchMirrors()).filter((m) => linkMatchesTerms(m, terms));
  if (!mirrors.length) return { mirror: null, reason: "none" };
  // Prefer hosts the background poller last saw UP; fall back to all when the
  // poller is cold/disabled (stateOf → null for every host).
  let pool = mirrors.filter((m) => monitor.stateOf(m.url) === UP);
  if (!pool.length) pool = mirrors.slice();
  // Try candidates in random order, confirming each live — first UP wins, so a
  // click usually costs a single probe while staying random across the live set.
  for (const m of shuffle(pool)) {
    const r = await probe(m.url, { timeoutMs: 6000 });
    if (r.state === UP) return { mirror: m, result: r };
  }
  // None confirmed healthy — offer the least-bad (degraded) one if any.
  for (const m of shuffle(mirrors.slice())) {
    const r = await probe(m.url, { timeoutMs: 6000 });
    if (r.state === DEGRADED) return { mirror: m, result: r, degraded: true };
  }
  return { mirror: null, reason: "all-down" };
}

function buildDispenserPanel() {
  const embed = new EmbedBuilder()
    .setColor(BRAND)
    .setTitle("🌿 Halcyon Link Dispenser")
    .setDescription(
      "Press the button for a **working Halcyon link**, picked live right now — only you can see it.\n\n" +
        `🎟️ **${DISPENSE_WEEKLY_LIMIT} free links a week** — invite friends or boost the server for more.\n` +
        "🔁 **Unavailable on your network?** Press again for a different one.\n" +
        "✅ Every link is health-checked the moment you ask, so you won't get a dead one.\n" +
        "🔒 Keep links in the server — don't repost them publicly, or they get blocked faster."
    );
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("dispense")
      .setEmoji("🎲")
      .setLabel("Get a working link")
      .setStyle(ButtonStyle.Success)
  );
  return { embeds: [embed], components: [row] };
}

// --- dispenser weekly quota -------------------------------------------------
// Per-member count of free links handed out this week, persisted to disk so it
// survives bot restarts. Staff / boosters / invite-reward roles are exempt.
let dispenseCounts = null; // { [userId]: { week: "<Monday ISO date>", count: N } }
async function loadDispenseCounts() {
  if (dispenseCounts) return dispenseCounts;
  try { dispenseCounts = JSON.parse(await readFile(DISPENSE_FILE, "utf8")); }
  catch { dispenseCounts = {}; }
  return dispenseCounts;
}
async function saveDispenseCounts() {
  try { await writeFile(DISPENSE_FILE, JSON.stringify(dispenseCounts)); }
  catch (e) { console.error("[dispense] save failed:", e.message); }
}
// Week key = the Monday (UTC) of the current week, so quotas reset Monday 00:00 UTC.
function weekKey(d = new Date()) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
  return t.toISOString().slice(0, 10);
}
function nextWeekReset(d = new Date()) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7) + 7);
  return t;
}
// Invite-reward role IDs → their weekly limit (resolved from DISPENSE_TIERS names).
let tierRoleLimits = new Map(); // roleId -> weekly limit
async function buildTierRoleLimits() {
  tierRoleLimits = new Map();
  if (!GUILD_ID) return;
  try {
    const guild = await client.guilds.fetch(GUILD_ID);
    const roles = await guild.roles.fetch();
    for (const role of roles.values()) {
      const lim = DISPENSE_TIERS[role.name.trim().toLowerCase()];
      if (lim) tierRoleLimits.set(role.id, lim);
    }
    const ladder = [...tierRoleLimits.values()].sort((a, b) => a - b).join("/") || "none";
    console.log(
      `[dispense] base ${DISPENSE_WEEKLY_LIMIT}/wk · booster ${DISPENSE_BOOSTER_LIMIT} · invite tiers ${ladder} · staff ${STAFF_UNLIMITED ? "unlimited" : "base"}`
    );
  } catch (e) {
    console.error("[dispense] couldn't resolve tier roles:", e.message);
  }
}
// This member's weekly link allowance — the HIGHEST of base / booster / any invite
// tier they hold. Infinity only for staff (admin convenience); never for a tier.
function limitFor(i) {
  if (STAFF_UNLIMITED && i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return Infinity;
  let lim = DISPENSE_WEEKLY_LIMIT;
  if (i.member?.premiumSince || i.member?.premiumSinceTimestamp) lim = Math.max(lim, DISPENSE_BOOSTER_LIMIT);
  for (const [id, n] of tierRoleLimits) if (memberHasRole(i.member, id)) lim = Math.max(lim, n);
  return lim;
}
// Decide whether this member may pull a link now (does NOT consume — we only count
// a dispense once a link is actually handed out).
async function dispenseGate(i) {
  const limit = limitFor(i);
  const unlimited = limit === Infinity;
  const counts = await loadDispenseCounts();
  const wk = weekKey();
  const rec = counts[i.user.id];
  const used = rec && rec.week === wk ? rec.count : 0;
  return {
    allowed: unlimited || used < limit,
    unlimited,
    limit,
    used,
    remaining: unlimited ? Infinity : Math.max(0, limit - used),
    uid: i.user.id,
    wk,
    resetAt: nextWeekReset(),
  };
}
async function consumeDispense(gate) {
  if (gate.unlimited) return;
  const counts = await loadDispenseCounts();
  const rec = counts[gate.uid] && counts[gate.uid].week === gate.wk ? counts[gate.uid] : { week: gate.wk, count: 0 };
  rec.count += 1;
  counts[gate.uid] = rec;
  await saveDispenseCounts();
}

// Build the private reply for one served link. `remaining` = free links left this
// week after this one (null for unlimited members). The "Another" button is hidden
// once the member is out, so a click only ever produces either a link or the quota
// notice, never a dead-end.
function buildDispenseReplyPayload(pick, remaining, limit) {
  const m = pick.mirror;
  const beats =
    Array.isArray(m.filters) && m.filters.length ? `\n↳ beats: **${m.filters.join(", ")}**` : "";
  const warn = pick.degraded ? "\n⚠️ A little slow right now, but it should still work." : "";
  const unlimited = remaining === Infinity;
  const quota = unlimited
    ? "✨ _Unlimited (staff)._"
    : remaining > 0
      ? `_${remaining} of ${limit} links left this week. Blocked? Tap **Another**._`
      : "_That was your last link this week — resets Monday. 📈 Invite friends to raise your weekly limit._";
  const embed = new EmbedBuilder()
    .setColor(BRAND)
    .setTitle("🌿 Here's your link")
    .setDescription(`${m.url}${beats}${warn}\n\nOpen it, then paste what you want into the address bar.\n${quota}`);
  const components = [];
  if (unlimited || remaining > 0) {
    components.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId("dispense")
          .setEmoji("🔁")
          .setLabel("Another")
          .setStyle(ButtonStyle.Secondary)
      )
    );
  }
  return { embeds: [embed], components };
}

client.on("interactionCreate", async (i) => {
  try {
    if (i.isButton() && i.customId === "halcyon_check") {
      return i.showModal(buildCheckModal());
    }
    if (i.isButton() && i.customId.startsWith("links_page_")) {
      const rest = i.customId.slice("links_page_".length);
      const us = rest.indexOf("_");
      const pageStr = us === -1 ? rest : rest.slice(0, us);
      const q = us === -1 ? "" : decodeURIComponent(rest.slice(us + 1));
      const page = parseInt(pageStr, 10) || 0;
      const mirrors = await fetchMirrors();
      return i.update(buildLinksPage(mirrors, page, q));
    }
    if (i.isButton() && i.customId === "dispense") {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const gate = await dispenseGate(i);
      if (!gate.allowed) {
        const reset = Math.floor(gate.resetAt.getTime() / 1000);
        return i.editReply({
          embeds: [
            new EmbedBuilder()
              .setColor(BRAND)
              .setTitle("🚦 Out of links this week")
              .setDescription(
                `You've used all **${gate.limit}** of your links this week — they reset <t:${reset}:R>.\n\n` +
                  "📈 **Want more each week?** Invite friends to climb the reward tiers " +
                  "(**Recruiter → Connector → Ambassador** — more invites, more weekly links), " +
                  "or 🚀 **boost the server** for a bump."
              ),
          ],
        });
      }
      const pick = await pickLiveMirror([]);
      if (!pick.mirror) {
        // Nothing served → don't spend a weekly link on a miss.
        return i.editReply(
          pick.reason === "none"
            ? "_No links are set up yet — check back soon._"
            : "😕 Every link looks down right now. Give it a minute and try again — this won't count against your weekly links."
        );
      }
      await consumeDispense(gate);
      const remaining = gate.unlimited ? Infinity : Math.max(0, gate.remaining - 1);
      return i.editReply(buildDispenseReplyPayload(pick, remaining, gate.limit));
    }
    if (i.isModalSubmit() && i.customId === "halcyon_check_modal") {
      return handleCheckSubmit(i);
    }
    if (i.isAutocomplete()) {
      if (i.commandName === "links" || i.commandName === "status") return handleLinksAutocomplete(i);
      return i.respond([]).catch(() => {});
    }
    if (!i.isChatInputCommand()) return;

    if (i.commandName === "links") {
      const mirrors = await fetchMirrors();
      const q = i.options.getString("filters") || "";
      await i.reply({ ...buildLinksPage(mirrors, 0, q), flags: MessageFlags.Ephemeral });
    } else if (i.commandName === "status") {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const q = i.options.getString("filters") || "";
      const terms = parseFilterQuery(q);
      const mirrors = (await fetchMirrors()).filter((m) => linkMatchesTerms(m, terms));
      const label = terms.length
        ? ` beating ${q.split(",").map((s) => s.trim()).filter(Boolean).join(" + ")}`
        : "";
      if (!mirrors.length) {
        return i.editReply(
          terms.length
            ? `No links are tagged as beating **${q.split(",").map((s) => s.trim()).filter(Boolean).join(" + ")}**. Try fewer filters, or \`/status\` with no filter.`
            : "_No links configured._"
        );
      }
      const results = await Promise.all(mirrors.map((m) => probe(m.url)));
      const rows = results.map((r) => {
        const emoji = STATE_EMOJI[r.state] || "⚪";
        const detail =
          r.state === UP ? ` _(${r.ms}ms)_` : ` — ${r.reason}${r.status ? ` (HTTP ${r.status})` : ""}`;
        return `${emoji} ${hostLabel(r.url)}${detail}`;
      });
      const up = results.filter((r) => r.state === UP).length;
      const embed = new EmbedBuilder()
        .setColor(BRAND)
        .setTitle(`Halcyon — link status${label} (${up}/${results.length} healthy)`)
        .setDescription(rows.join("\n") || "_No links configured._");
      await i.editReply({ embeds: [embed] });
    } else if (i.commandName === "check") {
      await handleCheck(i);
    } else if (i.commandName === "byod") {
      if (i.options.getSubcommand() === "add") await handleByodAdd(i);
    } else if (i.commandName === "dispenser") {
      // Post the persistent public panel (everyone sees the button), then confirm
      // privately to the staff member who ran it.
      await i.channel.send(buildDispenserPanel());
      await i.reply({
        content: "✅ Dispenser panel posted in this channel. Members tap the button to get a live link.",
        flags: MessageFlags.Ephemeral,
      });
    } else if (i.commandName === "addlink") {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const url = i.options.getString("url").trim();
      if (!/^https?:\/\//i.test(url))
        return i.editReply("❌ That doesn't look like a URL — it must start with `https://`.");
      const host = (i.options.getString("host") || "").trim();
      const filters = (i.options.getString("filters") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const link = { url };
      if (host) link.host = host;
      if (filters.length) link.filters = filters;
      const res = await writeLink("add", { link });
      if (!res.ok) return i.editReply(`❌ Couldn't add it: ${res.error}`);
      await i.editReply(
        `${res.updated ? "✏️ Updated" : "✅ Added"} **${res.link.url}**` +
          (res.link.filters?.length
            ? `\nBeats: **${res.link.filters.join(", ")}**`
            : "\n_No filters set — run /check all in filter-check, then re-run /addlink with the filters it beats._") +
          `\n_${res.count} link(s) total, live now._`
      );
    } else if (i.commandName === "removelink") {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const url = i.options.getString("url").trim();
      const res = await writeLink("remove", { url });
      if (!res.ok) return i.editReply(`❌ Couldn't remove it: ${res.error}`);
      await i.editReply(
        res.removed
          ? `🗑️ Removed **${url}** (${res.count} link(s) left).`
          : `⚠️ No link matched **${url}** — nothing removed.`
      );
    }
  } catch (err) {
    console.error("interaction error:", err);
    const msg = { content: "Something went wrong — try again.", flags: MessageFlags.Ephemeral };
    if (i.deferred || i.replied) i.editReply(msg).catch(() => {});
    else i.reply(msg).catch(() => {});
  }
});

await detectServerIp();
await registerCommands();
await client.login(TOKEN);
