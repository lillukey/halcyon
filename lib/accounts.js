// Halcyon accounts & profiles — backend-mediated, Firestore-backed.
//
// WHY THIS SHAPE: the Halcyon front-end runs on rotating, cloaked mirrors. If
// the browser talked to Firebase/Firestore directly it would call
// firestore.googleapis.com for a single Google project on EVERY mirror — one
// fingerprint that ties the whole fleet back to one project and undoes the
// Linewize cloak. So all account logic lives here on the backend (the one
// origin every mirror relays to) and reaches Firestore server-side via the REST
// API with a service-account token. The browser only ever sees its mirror
// origin. No firebase-admin dependency — node crypto signs the JWT, fetch does
// the rest, keeping the proxy box lean.
//
// Accounts use a username + password, with optional private first/last names.
// The admin view exposes only account identity and last sign-in, never browsing
// or games history.
//
// Two collections in Firestore (project from HALCYON_FS_PROJECT):
//   halcyon_users/{uid}            the account (hash, profile, settings)
//   halcyon_usernames/{lowercase}  -> { uid }   uniqueness index + name lookup
//
// Session is its OWN cookie (halcyon_acct), signed with the same SESSION_SECRET
// as the proxy. It is independent of the PoW access gate: logging in syncs your
// data, it does NOT authorize the tunnel.
import { createHmac, createSign, timingSafeEqual, scrypt, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
const SCOPE = "https://www.googleapis.com/auth/datastore";
const FS_HOST = "https://firestore.googleapis.com/v1";
const ACCT_TTL_MS = 30 * 24 * 3_600_000; // 30 days
const USERNAME_RE = /^[a-z0-9_]{3,20}$/i;
const MAX_SETTINGS_BYTES = 48 * 1024; // cap a synced settings blob
const OVERSIZE = Symbol("oversize"); // readJson result when the body exceeds the cap

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const scryptAsync = (pw, salt) =>
  new Promise((res, rej) =>
    scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? rej(e) : res(k)))
  );

// ---- Firestore typed-value <-> JS conversion ------------------------------
function toFs(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number")
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === "string") return { stringValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFs) } };
  if (typeof v === "object")
    return { mapValue: { fields: mapFields(v) } };
  return { stringValue: String(v) };
}
function fromFs(f) {
  if (!f) return undefined;
  if ("nullValue" in f) return null;
  if ("booleanValue" in f) return f.booleanValue;
  if ("integerValue" in f) return Number(f.integerValue);
  if ("doubleValue" in f) return f.doubleValue;
  if ("stringValue" in f) return f.stringValue;
  if ("timestampValue" in f) return f.timestampValue;
  if ("arrayValue" in f) return (f.arrayValue.values || []).map(fromFs);
  if ("mapValue" in f)
    return Object.fromEntries(
      Object.entries(f.mapValue.fields || {}).map(([k, x]) => [k, fromFs(x)])
    );
  return undefined;
}
const mapFields = (obj) =>
  Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, toFs(v)]));
const readDoc = (doc) =>
  doc && doc.fields ? fromFs({ mapValue: { fields: doc.fields } }) : null;

export function createAccounts({
  sessionSecret,
  loginLimiter,
  isAllowedOrigin,
  upstreamTimeoutMs = 10_000,
} = {}) {
  const upstreamFetch = (url, options = {}) =>
    fetch(url, { ...options, signal: AbortSignal.timeout(upstreamTimeoutMs) });
  const publicProfilesEnabled = /^(1|true|yes|on)$/i.test(
    process.env.HALCYON_PUBLIC_PROFILES || ""
  );
  const adminUsername = (process.env.HALCYON_ADMIN_USERNAME || "").trim().toLowerCase();

  // ---- service-account config (lazy; feature is disabled if absent) --------
  const PROJECT = process.env.HALCYON_FS_PROJECT || "";
  let sa = null;
  try {
    const raw = process.env.HALCYON_FS_SA_JSON
      ? process.env.HALCYON_FS_SA_JSON
      : process.env.HALCYON_FS_SA_FILE
      ? readFileSync(process.env.HALCYON_FS_SA_FILE, "utf8")
      : "";
    if (raw) sa = JSON.parse(raw);
  } catch (e) {
    console.error("[accounts] could not load service account:", e.message);
  }
  const enabled = Boolean(PROJECT && sa && sa.client_email && sa.private_key);
  if (!enabled) {
    console.warn(
      "[accounts] disabled — set HALCYON_FS_PROJECT and HALCYON_FS_SA_FILE (or _JSON) to enable."
    );
  }
  const BASE = `${FS_HOST}/projects/${PROJECT}/databases/(default)/documents`;
  const docName = (coll, id) =>
    `projects/${PROJECT}/databases/(default)/documents/${coll}/${id}`;

  // ---- OAuth token (RS256 JWT -> access token), cached ---------------------
  let tokCache = { tok: "", exp: 0 };
  async function accessToken() {
    if (tokCache.exp > Date.now() + 60_000) return tokCache.tok;
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claim = b64url(
      JSON.stringify({
        iss: sa.client_email,
        scope: SCOPE,
        aud: sa.token_uri || "https://oauth2.googleapis.com/token",
        iat: now,
        exp: now + 3600,
      })
    );
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${claim}`);
    signer.end();
    const jwt = `${header}.${claim}.${signer.sign(sa.private_key).toString("base64url")}`;
    const r = await upstreamFetch(sa.token_uri || "https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }),
    });
    const j = await r.json();
    if (!j.access_token) throw new Error("token exchange failed: " + JSON.stringify(j).slice(0, 180));
    tokCache = { tok: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
    return tokCache.tok;
  }

  // ---- Firestore ops --------------------------------------------------------
  async function fsGet(coll, id) {
    const t = await accessToken();
    const r = await upstreamFetch(`${BASE}/${coll}/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${t}` },
    });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`fsGet ${coll}/${id} -> ${r.status}`);
    return readDoc(await r.json());
  }
  // Full-document write (read-modify-write callers pass the whole object).
  async function fsSet(coll, id, obj) {
    const t = await accessToken();
    const r = await upstreamFetch(`${BASE}/${coll}/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
      body: JSON.stringify({ fields: mapFields(obj) }),
    });
    if (!r.ok) throw new Error(`fsSet ${coll}/${id} -> ${r.status} ${await r.text()}`);
    return readDoc(await r.json());
  }
  // Atomic create: reserve the username (exists:false) AND write the user in one
  // commit. If the name is taken the precondition fails and nothing is written.
  async function fsCreateUser(unameLower, uid, userObj) {
    const t = await accessToken();
    const r = await upstreamFetch(`${BASE}:commit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        writes: [
          {
            update: { name: docName("halcyon_usernames", unameLower), fields: mapFields({ uid }) },
            currentDocument: { exists: false },
          },
          { update: { name: docName("halcyon_users", uid), fields: mapFields(userObj) } },
        ],
      }),
    });
    if (r.status === 409 || r.status === 400) {
      const txt = await r.text();
      if (/exist|precondition|ALREADY_EXISTS|FAILED_PRECONDITION/i.test(txt))
        return { taken: true };
      throw new Error(`fsCreateUser -> ${r.status} ${txt}`);
    }
    if (!r.ok) throw new Error(`fsCreateUser -> ${r.status} ${await r.text()}`);
    return { taken: false };
  }
  async function fsListUsers(pageToken) {
    const t = await accessToken();
    const url = new URL(`${BASE}/halcyon_users`);
    url.searchParams.set("pageSize", "100");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const r = await upstreamFetch(url, { headers: { Authorization: `Bearer ${t}` } });
    if (!r.ok) throw new Error(`fsListUsers -> ${r.status}`);
    const result = await r.json();
    return {
      users: (result.documents || []).map(readDoc).filter(Boolean),
      nextPageToken: result.nextPageToken || "",
    };
  }
  async function fsDeleteUser(uid, username) {
    const t = await accessToken();
    const r = await upstreamFetch(`${BASE}:commit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        writes: [
          { delete: docName("halcyon_users", uid) },
          { delete: docName("halcyon_usernames", username) },
        ],
      }),
    });
    if (!r.ok) throw new Error(`fsDeleteUser -> ${r.status} ${await r.text()}`);
  }

  // ---- account session cookie (HMAC, like the proxy session) ---------------
  function signAcct(uid, ttl = ACCT_TTL_MS) {
    const payload = b64url(JSON.stringify({ u: uid, e: Date.now() + ttl }));
    const sig = createHmac("sha256", sessionSecret).update(payload).digest("base64url");
    return `${payload}.${sig}`;
  }
  function verifyAcct(tok) {
    const [payload, sig] = String(tok || "").split(".");
    if (!payload || !sig) return null;
    const expect = createHmac("sha256", sessionSecret).update(payload).digest("base64url");
    if (sig.length !== expect.length) return null;
    if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    let d;
    try {
      d = JSON.parse(Buffer.from(payload, "base64url").toString());
    } catch {
      return null;
    }
    if (!d.u || !d.e || d.e < Date.now()) return null;
    return d.u;
  }
  const cookieUid = (req) => {
    const m = (req.headers.cookie || "").match(/(?:^|;\s*)halcyon_acct=([^;]+)/);
    let uid = m ? verifyAcct(m[1]) : null;
    if (!uid) {
      // cross-origin fronts can't rely on the cookie — accept a Bearer token too
      const auth = req.headers.authorization || "";
      if (auth.startsWith("Bearer ")) uid = verifyAcct(auth.slice(7));
    }
    return uid;
  };

  // ---- helpers --------------------------------------------------------------
  const DEFAULT_PROFILE = { displayName: "", emoji: "🐦", color: "#1fd1a3", bio: "", badges: [] };
  const publicProfile = (u) => {
    const profile = { ...DEFAULT_PROFILE, ...(u.profile || {}) };
    return {
      username: u.usernameDisplay || u.username,
      profile: {
        displayName: profile.displayName,
        emoji: profile.emoji,
        color: profile.color,
        bio: profile.bio,
        badges: profile.badges,
      },
      createdAt: u.createdAt || null,
    };
  };
  const privateAccountFields = (u) => ({
    firstName: u.firstName || "",
    lastName: u.lastName || "",
    isAdmin: Boolean(adminUsername && String(u.username || "").toLowerCase() === adminUsername),
  });
  const cleanName = (value) =>
    typeof value === "string"
      ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 50)
      : "";
  function readJson(req, cap = MAX_SETTINGS_BYTES) {
    return new Promise((resolve) => {
      let data = "";
      let over = false;
      let done = false;
      const finish = (v) => {
        if (!done) {
          done = true;
          resolve(v);
        }
      };
      req.on("data", (c) => {
        if (over) return; // over cap: ignore further chunks (drain) — bounded memory
        data += c;
        if (data.length > cap) {
          over = true;
          finish(OVERSIZE); // resolve now so the handler can send a 413 immediately…
          // …but DON'T destroy the socket — that would reset the connection before
          // the 413 is written. We keep draining (the guard above discards it) so
          // the response reaches the client and the socket closes cleanly.
        }
      });
      req.on("end", () => {
        try {
          finish(JSON.parse(data || "{}"));
        } catch {
          finish(null);
        }
      });
      // An aborted/closed request may never emit 'end' — resolve here too so the
      // handler can never hang waiting on the body.
      req.on("close", () => finish(over ? OVERSIZE : null));
      req.on("error", () => finish(null));
    });
  }
  const json = (res, code, obj, extra = {}) => {
    res.writeHead(code, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extra,
    });
    res.end(JSON.stringify(obj));
  };
  const setCors = (req, res) => {
    const origin = req.headers.origin;
    // Same-origin calls need no CORS headers. Cross-origin calls are reflected
    // only after the server's explicit frontend allowlist accepts the Origin.
    if (!origin) return true;
    if (typeof isAllowedOrigin !== "function" || !isAllowedOrigin(req)) return false;
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "DELETE, GET, POST, PUT, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    return true;
  };
  const acctCookie = (session, secure) =>
    `halcyon_acct=${session}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(
      ACCT_TTL_MS / 1000
    )}${secure ? "; Secure" : ""}`;
  const ACTIVITY_FILE = new URL("../data/user-activity.json", import.meta.url);
  const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // Autontries older than 7 days
  const MAX_ITEMS_PER_USER = 50;             // Keep only the latest 50 items per user

  function pruneActivity(all) {
    const cutoff = Date.now() - MAX_AGE_MS;
    for (const uname of Object.keys(all)) {
      all[uname] = (all[uname] || [])
        .filter((entry) => new Date(entry.at).getTime() > cutoff)
        .slice(0, MAX_ITEMS_PER_USER);
      if (all[uname].length === 0) delete all[uname];
    }
    return all;
  }

  function readActivity() {
    try { return pruneActivity(JSON.parse(readFileSync(ACTIVITY_FILE, "utf8"))); } catch { return {}; }
  }
  function writeActivity(all) {
    try {
      mkdirSync(new URL("../data/", import.meta.url), { recursive: true });
      writeFileSync(ACTIVITY_FILE, JSON.stringify(pruneActivity(all), null, 2));
    } catch {}
  }

  const match = (path) => path.startsWith("/h/acct/");

  async function handle(req, res, { ip, secure } = {}) {
    if (!setCors(req, res)) {
      return json(res, 403, { ok: false, error: "origin not allowed" });
    }
    if (req.method === "OPTIONS") {
      if (!req.headers.origin) return json(res, 403, { ok: false, error: "origin required" });
      res.writeHead(204);
      return res.end();
    }
    if (!enabled) return json(res, 503, { ok: false, error: "accounts unavailable" });

    const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const sub = path.slice("/h/acct/".length);

    try {
      // ---- public profile: GET /h/acct/u/<username> ----
      if (req.method === "GET" && sub.startsWith("u/")) {
        if (!publicProfilesEnabled) return json(res, 404, { ok: false, error: "not found" });
        const name = sub.slice(2).toLowerCase();
        if (!USERNAME_RE.test(name)) return json(res, 400, { ok: false, error: "bad username" });
        const idx = await fsGet("halcyon_usernames", name);
        if (!idx || !idx.uid) return json(res, 404, { ok: false, error: "not found" });
        const u = await fsGet("halcyon_users", idx.uid);
        if (!u) return json(res, 404, { ok: false, error: "not found" });
        return json(res, 200, { ok: true, user: publicProfile(u) });
      }

      // ---- who am I: GET /h/acct/me ----
      if (req.method === "GET" && sub === "me") {
        const uid = cookieUid(req);
        if (!uid) return json(res, 200, { ok: true, user: null });
        const u = await fsGet("halcyon_users", uid);
        if (!u) return json(res, 200, { ok: true, user: null });
        return json(res, 200, {
          ok: true,
          user: {
            ...publicProfile(u),
            ...privateAccountFields(u),
            settings: u.settings || {},
          },
        });
      }
      // ---- record user activity (Search / Games / Apps) ----
      if (req.method === "POST" && sub === "activity") {
        const uid = cookieUid(req);
        if (!uid) return json(res, 204, {}); // only track signed-in users
        const u = await fsGet("halcyon_users", uid);
        if (!u) return json(res, 204, {});
        const body = await readJson(req, 2048);
        if (!body || body === OVERSIZE) return json(res, 400, { ok: false });
        const item = String(body.item || "").trim().slice(0, 300);
        const type = ["Search", "Games", "Apps"].includes(body.type) ? body.type : "Search";
        if (item) {
          const uname = String(u.username || "").toLowerCase();
          const all = readActivity();
          if (!Array.isArray(all[uname])) all[uname] = [];
          all[uname].unshift({ item, type, at: new Date().toISOString() });
          all[uname] = all[uname].slice(0, MAX_ITEMS_PER_USER);
          writeActivity(all);
        }
        return json(res, 200, { ok: true });
      }

      // ---- admin-only: get activity for one user ----
      if (req.method === "GET" && sub === "admin/activity") {
        if (!adminUsername) return json(res, 404, { ok: false, error: "not found" });
        const uid = cookieUid(req);
        if (!uid) return json(res, 401, { ok: false, error: "not signed in" });
        const admin = await fsGet("halcyon_users", uid);
        if (!admin || String(admin.username || "").toLowerCase() !== adminUsername)
          return json(res, 403, { ok: false, error: "admin access required" });
        const target = (new URL(req.url, "http://x").searchParams.get("user") || "").trim().toLowerCase();
        const all = readActivity();
        return json(res, 200, { ok: true, items: all[target] || [] });
      }
      if (req.method === "DELETE" && sub === "admin/activity") {
        if (!adminUsername) return json(res, 404, { ok: false, error: "not found" });
        const uid = cookieUid(req);
        if (!uid) return json(res, 401, { ok: false, error: "not signed in" });
        const admin = await fsGet("halcyon_users", uid);
        if (!admin || String(admin.username || "").toLowerCase() !== adminUsername)
          return json(res, 403, { ok: false, error: "admin access required" });
        const target = (new URL(req.url, "http://x").searchParams.get("user") || "").trim().toLowerCase();
        const all = readActivity();
        delete all[target];
        writeActivity(all);
        return json(res, 200, { ok: true });
      }

      // ---- admin-only account summary; never includes settings or history ----
      if (req.method === "GET" && sub === "admin/users") {
        if (!adminUsername) return json(res, 404, { ok: false, error: "not found" });
        const uid = cookieUid(req);
        if (!uid) return json(res, 401, { ok: false, error: "not signed in" });
        const admin = await fsGet("halcyon_users", uid);
        if (!admin) return json(res, 401, { ok: false, error: "not signed in" });
        if (String(admin.username || "").toLowerCase() !== adminUsername)
          return json(res, 403, { ok: false, error: "admin access required" });

        const pageToken = new URL(req.url, "http://x").searchParams.get("pageToken") || "";
        if (pageToken.length > 4096)
          return json(res, 400, { ok: false, error: "invalid page token" });
        const page = await fsListUsers(pageToken);
        const users = page.users.map((u) => ({
            username: u.usernameDisplay || u.username || "",
            firstName: u.firstName || "",
            lastName: u.lastName || "",
            createdAt: u.createdAt || null,
            lastLoginAt: u.lastLoginAt || null,
          }));
        return json(res, 200, { ok: true, users, nextPageToken: page.nextPageToken });
      }

      // Account owners can permanently remove their account and all synced data.
      if (req.method === "DELETE" && sub === "me") {
        if (loginLimiter && !loginLimiter(ip))
          return json(res, 429, { ok: false, error: "too many attempts — wait a minute" }, { "Retry-After": "60" });
        const uid = cookieUid(req);
        if (!uid) return json(res, 401, { ok: false, error: "not signed in" });
        const body = await readJson(req, 4096);
        if (body === OVERSIZE) return json(res, 413, { ok: false, error: "request too large" });
        if (!body || typeof body !== "object")
          return json(res, 400, { ok: false, error: "invalid request" });
        const u = await fsGet("halcyon_users", uid);
        if (!u) return json(res, 401, { ok: false, error: "not signed in" });
        const username = String(u.username || "").toLowerCase();
        if (!USERNAME_RE.test(username) || String(body.confirmUsername || "").trim().toLowerCase() !== username)
          return json(res, 400, { ok: false, error: "type your username to confirm deletion" });
        if (typeof body.password !== "string" || !body.password)
          return json(res, 400, { ok: false, error: "enter your password to confirm deletion" });
        const submitted = await scryptAsync(body.password, u.salt || "0".repeat(32));
        const expected = Buffer.from(u.passHash || "", "hex");
        if (submitted.length !== expected.length || !timingSafeEqual(submitted, expected))
          return json(res, 401, { ok: false, error: "incorrect password" });
        await fsDeleteUser(uid, username);
        const all = readActivity();
        delete all[username];
        writeActivity(all);
        return json(
          res,
          200,
          { ok: true },
          { "Set-Cookie": `halcyon_acct=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? "; Secure" : ""}` }
        );
      }
      // ---- register / login (rate-limited, brute-force defense) ----
      if (req.method === "POST" && (sub === "register" || sub === "login")) {
        if (loginLimiter && !loginLimiter(ip))
          return json(res, 429, { ok: false, error: "too many attempts — wait a minute" }, { "Retry-After": "60" });
        const body = await readJson(req, 4096);
        if (body === OVERSIZE) return json(res, 413, { ok: false, error: "request too large" });
        if (!body) return json(res, 400, { ok: false, error: "bad request" });
        const unameRaw = String(body.username || "").trim();
        const password = String(body.password || "");
        const unameLower = unameRaw.toLowerCase();
        if (!USERNAME_RE.test(unameRaw))
          return json(res, 400, { ok: false, error: "username must be 3–20 letters, digits or _" });
        if (password.length < 8)
          return json(res, 400, { ok: false, error: "password must be at least 8 characters" });

        if (sub === "register") {
          if (adminUsername && unameLower === adminUsername) {
            const existing = await fsGet("halcyon_usernames", unameLower);
            if (!existing || !existing.uid)
              return json(res, 400, { ok: false, error: "register the admin account before configuring HALCYON_ADMIN_USERNAME" });
          }
          const uid = randomBytes(16).toString("hex");
          const salt = randomBytes(16).toString("hex");
          const passHash = (await scryptAsync(password, salt)).toString("hex");
          const now = new Date().toISOString();
          const userObj = {
            uid,
            username: unameLower,
            usernameDisplay: unameRaw,
            passHash,
            salt,
            algo: "scrypt",
            createdAt: now,
            lastLoginAt: now,
            firstName: cleanName(body.firstName),
            lastName: cleanName(body.lastName),
            profile: { ...DEFAULT_PROFILE, displayName: unameRaw },
            settings: {},
          };
          const { taken } = await fsCreateUser(unameLower, uid, userObj);
          if (taken) return json(res, 409, { ok: false, error: "That username is taken. Please choose another one." });
          return json(
            res,
            200,
            {
              ok: true,
              token: signAcct(uid),
              user: { ...publicProfile(userObj), ...privateAccountFields(userObj), settings: {} },
            },
            { "Set-Cookie": acctCookie(signAcct(uid), secure) }
          );
        }

        // login
        const idx = await fsGet("halcyon_usernames", unameLower);
        const u = idx && idx.uid ? await fsGet("halcyon_users", idx.uid) : null;
        // Always run a hash to blunt username-enumeration timing.
        const salt = (u && u.salt) || "0".repeat(32);
        const calc = (await scryptAsync(password, salt)).toString("hex");
        const good =
          u &&
          u.passHash &&
          calc.length === u.passHash.length &&
          timingSafeEqual(Buffer.from(calc), Buffer.from(u.passHash));
        if (!good) return json(res, 401, { ok: false, error: "wrong username or password" });
        try {
          await fsSet("halcyon_users", u.uid, { ...u, lastLoginAt: new Date().toISOString() });
        } catch (e) {
          console.error("[accounts] could not update last sign-in:", e.message);
        }
        return json(
          res,
          200,
          {
            ok: true,
            token: signAcct(u.uid),
            user: { ...publicProfile(u), ...privateAccountFields(u), settings: u.settings || {} },
          },
          { "Set-Cookie": acctCookie(signAcct(u.uid), secure) }
        );
      }

      // ---- logout ----
      if (req.method === "POST" && sub === "logout") {
        return json(res, 200, { ok: true }, {
          "Set-Cookie": `halcyon_acct=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? "; Secure" : ""}`,
        });
      }

      // ---- update settings (whole blob merge) : PUT /h/acct/settings ----
      if (req.method === "PUT" && sub === "settings") {
        const uid = cookieUid(req);
        if (!uid) return json(res, 401, { ok: false, error: "not signed in" });
        const body = await readJson(req);
        if (body === OVERSIZE)
          return json(res, 413, { ok: false, error: "settings too large to sync" });
        if (!body || typeof body !== "object")
          return json(res, 400, { ok: false, error: "invalid settings" });
        const u = await fsGet("halcyon_users", uid);
        if (!u) return json(res, 401, { ok: false, error: "not signed in" });
        const settings = { ...(u.settings || {}), ...body };
        await fsSet("halcyon_users", uid, { ...u, settings });
        return json(res, 200, { ok: true, settings });
      }

      // ---- update profile (whitelisted fields) : PUT /h/acct/profile ----
      if (req.method === "PUT" && sub === "profile") {
        const uid = cookieUid(req);
        if (!uid) return json(res, 401, { ok: false, error: "not signed in" });
        const body = await readJson(req, 8192);
        if (body === OVERSIZE) return json(res, 413, { ok: false, error: "request too large" });
        if (!body) return json(res, 400, { ok: false, error: "bad request" });
        const u = await fsGet("halcyon_users", uid);
        if (!u) return json(res, 401, { ok: false, error: "not signed in" });
        const next = { ...DEFAULT_PROFILE, ...(u.profile || {}) };
        if (typeof body.displayName === "string") next.displayName = body.displayName.slice(0, 40);
        // Cap length (don't split by code point — that mangles multi-codepoint
        // emoji like 🕊️, flags, ZWJ sequences and skin-tone variants).
        if (typeof body.emoji === "string") next.emoji = body.emoji.trim().slice(0, 16) || next.emoji;
        if (typeof body.color === "string" && /^#[0-9a-f]{6}$/i.test(body.color)) next.color = body.color;
        if (typeof body.bio === "string") next.bio = body.bio.slice(0, 200);
        const firstName = typeof body.firstName === "string" ? cleanName(body.firstName) : u.firstName || "";
        const lastName = typeof body.lastName === "string" ? cleanName(body.lastName) : u.lastName || "";
        await fsSet("halcyon_users", uid, { ...u, firstName, lastName, profile: next });
        return json(res, 200, { ok: true, profile: next, firstName, lastName });
      }

      return json(res, 404, { ok: false, error: "no such endpoint" });
    } catch (e) {
      console.error("[accounts] error:", e.message);
      return json(res, 500, { ok: false, error: "server error" });
    }
  }

  return { enabled, match, handle };
}
