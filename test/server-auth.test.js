import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createConnection, createServer as createNetServer } from "node:net";
import { createHash, generateKeyPairSync, verify as verifySignature } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PASSWORD = "test-only-password";
const { publicKey: workerPublicKey, privateKey: workerPrivateKey } = generateKeyPairSync("ed25519");
const workerPrivateKeyB64 = workerPrivateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
let authCookie = "";
let child;
let baseUrl;
let output = "";

async function availablePort() {
  const server = createNetServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

before(async () => {
  const port = await availablePort();
  baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH || "",
      HOME: process.env.HOME || "",
      NODE_ENV: "test",
      PORT: String(port),
      HOST: "127.0.0.1",
      HALCYON_PASSWORD: PASSWORD,
      HALCYON_SESSION_SECRET: "test-only-session-secret-not-for-production",
      HALCYON_WISP_URL: "wss://wispcloud.example.workers.dev/wisp/",
      HALCYON_WISP_SIGNING_PRIVATE_KEY_B64: workerPrivateKeyB64,
      HALCYON_WISP_TICKET_TTL_S: "300",
      HALCYON_WISP_TICKET_REQUIRE_AUTH: "1",
      HALCYON_CLIENT_IP: "xff-last",
      HALCYON_DOMAINS: "127.0.0.1",
      HALCYON_ALLOWED_ORIGINS: "https://front.example",
      HALCYON_RL_MAX_KEYS: "128",
      HALCYON_RL_LOGIN: "4",
      HALCYON_FS_PROJECT: "",
      HALCYON_FS_SA_JSON: "",
      HALCYON_FS_SA_FILE: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Test server exited early:\n${output}`);
    try {
      const response = await fetch(`${baseUrl}/login`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.status === 200) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Test server did not start:\n${output}`);
});

after(async () => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await once(child, "exit");
  assert.equal(child.exitCode, 0, `Test server did not shut down cleanly:\n${output}`);
});

test("password gate handles oversized requests, authenticates, and throttles attempts", async () => {
  const oversized = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: "x".repeat(4200) }),
    redirect: "manual",
  });
  assert.equal(oversized.status, 413);

  const wrong = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: "incorrect" }),
    redirect: "manual",
  });
  assert.equal(wrong.status, 401);

  const correct = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: PASSWORD }),
    redirect: "manual",
  });
  assert.equal(correct.status, 303);
  assert.equal(correct.headers.get("location"), "/");
  const cookie = correct.headers.get("set-cookie");
  assert.match(cookie || "", /^halcyon_auth=.*; HttpOnly; SameSite=Lax/);
  authCookie = cookie.split(";")[0];

  const protectedPage = await fetch(`${baseUrl}/`, {
    headers: { Cookie: cookie.split(";")[0] },
    redirect: "manual",
  });
  assert.equal(protectedPage.status, 200);

  const lastAllowedAttempt = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: "incorrect" }),
    redirect: "manual",
  });
  assert.equal(lastAllowedAttempt.status, 401);

  const throttled = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: "incorrect" }),
    redirect: "manual",
  });
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers.get("retry-after"), "60");
});

test("Wisp ticket endpoint requires authentication and signs an Origin-bound short-lived ticket", async () => {
  const origin = "https://front.example";
  const denied = await fetch(`${baseUrl}/wisp-ticket`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(denied.status, 401);

  const blockedOrigin = await fetch(`${baseUrl}/wisp-ticket`, {
    method: "POST",
    headers: { Origin: "https://untrusted.example", Cookie: authCookie },
    body: "{}",
  });
  assert.equal(blockedOrigin.status, 403);

  const preflight = await fetch(`${baseUrl}/wisp-ticket`, {
    method: "OPTIONS",
    headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), origin);

  const issued = await fetch(`${baseUrl}/wisp-ticket`, {
    method: "POST",
    headers: { Origin: origin, Cookie: authCookie, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(issued.status, 200);
  assert.equal(issued.headers.get("cache-control"), "no-store");
  const result = await issued.json();
  const workerUrl = new URL(result.url);
  assert.equal(workerUrl.protocol, "wss:");
  assert.equal(workerUrl.origin, "wss://wispcloud.example.workers.dev");
  const pathParts = workerUrl.pathname.split("/");
  assert.equal(pathParts[1], "wisp");
  assert.equal(pathParts[3], "");
  const token = pathParts[2];
  assert.ok(token, "ticket URL should include its token path segment");

  const [header, payload, signature] = token.split(".");
  const signingInput = header + "." + payload;
  assert.equal(
    verifySignature(null, Buffer.from(signingInput), workerPublicKey, Buffer.from(signature, "base64url")),
    true,
  );
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  assert.equal(claims.iss, "halcyon");
  assert.equal(claims.aud, "wispcloud");
  assert.equal(claims.origin, origin);
  assert.equal(claims.sub, "password-session");
  assert.equal(typeof claims.sid, "string");
  assert.equal(claims.sid.length, 64);
  assert.ok(claims.exp > Math.floor(Date.now() / 1000));
  assert.ok(claims.exp - claims.iat <= 300);
  assert.equal(result.expiresAt, claims.exp);
});

test("health endpoint reports status without requiring authentication", async () => {
  const response = await fetch(`${baseUrl}/healthz`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), "ok\n");
});

async function websocketUpgrade(origin) {
  const port = Number(new URL(baseUrl).port);
  const authToken = createHash("sha256")
    .update(PASSWORD + "::halcyon-auth")
    .digest("hex");
  const socket = createConnection(port, "127.0.0.1");
  return new Promise((resolve, reject) => {
    let data = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Wisp websocket upgrade timed out"));
    }, 5000);
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (data.includes("\r\n\r\n")) {
        clearTimeout(timer);
        socket.destroy();
        resolve(data);
      }
    });
    socket.once("connect", () => {
      socket.write(
        "GET /wisp/ HTTP/1.1\r\n" +
          `Host: 127.0.0.1:${port}\r\n` +
          `Origin: ${origin}\r\n` +
          "Connection: Upgrade\r\n" +
          "Upgrade: websocket\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          "Sec-WebSocket-Version: 13\r\n" +
          `Cookie: halcyon_auth=${authToken}\r\n\r\n`
      );
    });
  });
}

test("Wisp websocket endpoint upgrades for a same-origin browser", async () => {
  const origin = `http://127.0.0.1:${new URL(baseUrl).port}`;
  const response = await websocketUpgrade(origin);
  assert.ok(response.includes("HTTP/1.1 101 Switching Protocols"));
});

test("Wisp websocket accepts a configured mirror Origin", async () => {
  const response = await websocketUpgrade("https://front.example");
  assert.ok(response.includes("HTTP/1.1 101 Switching Protocols"));
});

test("Wisp websocket rejects an untrusted frontend Origin", async () => {
  const response = await websocketUpgrade("https://untrusted.example");
  assert.ok(response.includes("HTTP/1.1 403 Forbidden"));
});

test("credentialed account API does not reflect an untrusted Origin", async () => {
  const blocked = await fetch(`${baseUrl}/h/acct/me`, {
    headers: { Origin: "https://untrusted.example" },
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get("access-control-allow-origin"), null);

  const origin = `http://127.0.0.1:${new URL(baseUrl).port}`;
  const sameOrigin = await fetch(`${baseUrl}/h/acct/me`, {
    headers: { Origin: origin },
  });
  assert.equal(sameOrigin.status, 503); // accounts intentionally disabled in this test
  assert.equal(sameOrigin.headers.get("access-control-allow-origin"), origin);

  const mirror = await fetch(`${baseUrl}/h/acct/me`, {
    headers: { Origin: "https://front.example" },
  });
  assert.equal(mirror.status, 503);
  assert.equal(mirror.headers.get("access-control-allow-origin"), "https://front.example");
});

test("PoW gate CORS allows configured mirrors and rejects unrelated origins", async () => {
  const blocked = await fetch(`${baseUrl}/challenge`, {
    headers: { Origin: "https://untrusted.example" },
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get("access-control-allow-origin"), null);

  const allowed = await fetch(`${baseUrl}/challenge`, {
    headers: { Origin: "https://front.example" },
  });
  assert.equal(allowed.status, 404); // PoW deliberately disabled in this test
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://front.example");
});

test("HTTP rate-limit key table remains bounded under many distinct IPs", async () => {
  for (let i = 1; i <= 127; i++) {
    const response = await fetch(`${baseUrl}/`, {
      headers: { "X-Forwarded-For": `198.51.100.${i}` },
      redirect: "manual",
    });
    assert.notEqual(response.status, 429, `unexpected throttle at test IP ${i}`);
  }
  const overflow = await fetch(`${baseUrl}/`, {
    headers: { "X-Forwarded-For": "203.0.113.200" },
    redirect: "manual",
  });
  assert.equal(overflow.status, 429);
});
