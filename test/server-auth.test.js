import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as createNetServer } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PASSWORD = "test-only-password";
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
      HALCYON_CLIENT_IP: "socket",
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
