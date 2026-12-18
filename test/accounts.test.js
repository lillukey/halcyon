import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, scryptSync } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import { createAccounts } from "../lib/accounts.js";

const ENV_KEYS = [
  "HALCYON_FS_PROJECT",
  "HALCYON_FS_SA_JSON",
  "HALCYON_FS_SA_FILE",
  "HALCYON_PUBLIC_PROFILES",
  "HALCYON_ADMIN_USERNAME",
];

function makeResponse() {
  return {
    headers: {},
    statusCode: 0,
    body: "",
    setHeader(name, value) {
      this.headers[name] = value;
    },
    writeHead(statusCode, headers = {}) {
      this.statusCode = statusCode;
      Object.assign(this.headers, headers);
    },
    end(body = "") {
      this.body = body;
    },
  };
}

async function getProfile(accounts) {
  const res = makeResponse();
  await accounts.handle(
    { method: "GET", url: "/h/acct/u/alice", headers: {} },
    res,
    { ip: "127.0.0.1", secure: false }
  );
  return { ...res, json: JSON.parse(res.body) };
}

function makeRequest(method, url, body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
  req.method = method;
  req.url = url;
  req.headers = headers;
  return req;
}

function accountCookie(uid, secret) {
  const payload = Buffer.from(
    JSON.stringify({ u: uid, e: Date.now() + 30 * 24 * 60 * 60 * 1000 })
  ).toString("base64url");
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `halcyon_acct=${payload}.${signature}`;
}

test("public profile lookup is private by default and excludes account secrets when enabled", async () => {
  const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

  try {
    process.env.HALCYON_FS_PROJECT = "halcyon-test";
    process.env.HALCYON_FS_SA_JSON = JSON.stringify({
      client_email: "test@example.invalid",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    delete process.env.HALCYON_FS_SA_FILE;
    delete process.env.HALCYON_PUBLIC_PROFILES;

    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error("private profile lookup must not contact Firestore");
    };

    const privateAccounts = createAccounts({ sessionSecret: "test-only-secret" });
    const privateResult = await getProfile(privateAccounts);
    assert.equal(privateResult.statusCode, 404);
    assert.equal(privateResult.json.error, "not found");
    assert.equal(fetchCalls, 0);

    process.env.HALCYON_PUBLIC_PROFILES = "true";
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "test-token", expires_in: 3600 });
      }
      if (url.endsWith("/halcyon_usernames/alice")) {
        return Response.json({ fields: { uid: { stringValue: "user-1" } } });
      }
      if (url.endsWith("/halcyon_users/user-1")) {
        const string = (value) => ({ stringValue: value });
        return Response.json({
          fields: {
            username: string("alice"),
            usernameDisplay: string("Alice"),
            firstName: string("Private"),
            lastName: string("Name"),
            createdAt: string("2025-01-01T00:00:00.000Z"),
            passHash: string("not-for-public"),
            salt: string("not-for-public"),
            settings: { mapValue: { fields: { theme: string("dark") } } },
            profile: {
              mapValue: {
                fields: {
                  displayName: string("Alice"),
                  emoji: string("🐦"),
                  color: string("#1fd1a3"),
                  bio: string("Hello"),
                  badges: { arrayValue: { values: [string("member")] } },
                },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const publicAccounts = createAccounts({ sessionSecret: "test-only-secret" });
    const publicResult = await getProfile(publicAccounts);
    assert.equal(publicResult.statusCode, 200);
    assert.deepEqual(publicResult.json.user, {
      username: "Alice",
      profile: {
        displayName: "Alice",
        emoji: "🐦",
        color: "#1fd1a3",
        bio: "Hello",
        badges: ["member"],
      },
      createdAt: "2025-01-01T00:00:00.000Z",
    });

    process.env.HALCYON_ADMIN_USERNAME = "admin";
    const accounts = createAccounts({ sessionSecret: "test-only-secret" });
    const unauthorized = makeResponse();
    await accounts.handle(
      makeRequest("GET", "/h/acct/admin/users"),
      unauthorized,
      { ip: "127.0.0.1", secure: false }
    );
    assert.equal(unauthorized.statusCode, 401);

    const secret = "test-only-secret";
    const adminUid = "admin-uid";
    const memberUid = "member-uid";
    let listRequests = 0;
    let deleteWrites;
    let loginWriteFields;
    const salt = "test-user-salt";
    const passwordHash = scryptSync("correct-password", salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
    const string = (value) => ({ stringValue: value });
    const userDoc = (username) => ({
      fields: {
        uid: string(username.toLowerCase() === "admin" ? adminUid : memberUid),
        username: string(username.toLowerCase()),
        usernameDisplay: string(username),
        firstName: string("First"),
        lastName: string("Last"),
        createdAt: string("2025-01-01T00:00:00.000Z"),
        lastLoginAt: string("2025-02-01T00:00:00.000Z"),
        passHash: string(username.toLowerCase() === "admin" ? passwordHash : "private-hash"),
        salt: string(salt),
        settings: { mapValue: { fields: { theme: string("dark") } } },
      },
    });
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com")
        return Response.json({ access_token: "test-token", expires_in: 3600 });
      if (url.pathname.endsWith("/documents:commit") && init.method === "POST") {
        deleteWrites = JSON.parse(init.body).writes;
        return Response.json({ writeResults: [], commitTime: "2025-02-01T00:00:00.000Z" });
      }
      if (url.pathname.endsWith(`/halcyon_users/${adminUid}`) && init.method === "PATCH") {
        loginWriteFields = JSON.parse(init.body).fields;
        return Response.json({ fields: loginWriteFields });
      }
      if (url.pathname.endsWith("/halcyon_usernames/admin"))
        return Response.json({ fields: { uid: string(adminUid) } });
      if (url.pathname.endsWith(`/halcyon_users/${adminUid}`))
        return Response.json(userDoc("admin"));
      if (url.pathname.endsWith(`/halcyon_users/${memberUid}`))
        return Response.json(userDoc("member"));
      if (url.pathname.endsWith("/halcyon_users") && url.searchParams.get("pageSize") === "100") {
        listRequests++;
        return Response.json({
          documents: [userDoc("Alice"), userDoc("AnotherUser")],
          nextPageToken: "next-page",
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const adminAccounts = createAccounts({ sessionSecret: secret });
    const adminResponse = makeResponse();
    await adminAccounts.handle(
      makeRequest("GET", "/h/acct/admin/users", undefined, { cookie: accountCookie(adminUid, secret) }),
      adminResponse,
      { ip: "127.0.0.1", secure: false }
    );
    assert.equal(adminResponse.statusCode, 200);
    assert.deepEqual(JSON.parse(adminResponse.body), {
      ok: true,
      users: ["Alice", "AnotherUser"].map((username) => ({
          username,
          firstName: "First",
          lastName: "Last",
          createdAt: "2025-01-01T00:00:00.000Z",
          lastLoginAt: "2025-02-01T00:00:00.000Z",
        })),
      nextPageToken: "next-page",
    });

    const memberResponse = makeResponse();
    await adminAccounts.handle(
      makeRequest("GET", "/h/acct/admin/users", undefined, { cookie: accountCookie(memberUid, secret) }),
      memberResponse,
      { ip: "127.0.0.1", secure: false }
    );
    assert.equal(memberResponse.statusCode, 403);
    assert.equal(listRequests, 1);

    const loginResponse = makeResponse();
    await adminAccounts.handle(
      makeRequest("POST", "/h/acct/login", { username: "admin", password: "correct-password" }),
      loginResponse,
      { ip: "127.0.0.1", secure: false }
    );
    assert.equal(loginResponse.statusCode, 200);
    assert.equal(JSON.parse(loginResponse.body).user.isAdmin, true);
    assert.ok(loginWriteFields.lastLoginAt.stringValue);

    const badDeleteResponse = makeResponse();
    await adminAccounts.handle(
      makeRequest(
        "DELETE",
        "/h/acct/me",
        { password: "wrong-password", confirmUsername: "admin" },
        { cookie: accountCookie(adminUid, secret) }
      ),
      badDeleteResponse,
      { ip: "127.0.0.1", secure: false }
    );
    assert.equal(badDeleteResponse.statusCode, 401);
    assert.equal(deleteWrites, undefined);

    const deleteResponse = makeResponse();
    await adminAccounts.handle(
      makeRequest(
        "DELETE",
        "/h/acct/me",
        { password: "correct-password", confirmUsername: "admin" },
        { cookie: accountCookie(adminUid, secret) }
      ),
      deleteResponse,
      { ip: "127.0.0.1", secure: false }
    );
    assert.equal(deleteResponse.statusCode, 200);
    assert.match(deleteResponse.headers["Set-Cookie"], /Max-Age=0/);
    assert.deepEqual(deleteWrites, [
      { delete: "projects/halcyon-test/databases/(default)/documents/halcyon_users/admin-uid" },
      { delete: "projects/halcyon-test/databases/(default)/documents/halcyon_usernames/admin" },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("account upstream requests time out and return an explicit server error", async () => {
  const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

  try {
    process.env.HALCYON_FS_PROJECT = "halcyon-test";
    process.env.HALCYON_FS_SA_JSON = JSON.stringify({
      client_email: "test@example.invalid",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    delete process.env.HALCYON_FS_SA_FILE;
    process.env.HALCYON_PUBLIC_PROFILES = "true";
    globalThis.fetch = async (_url, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });

    const accounts = createAccounts({
      sessionSecret: "test-only-secret",
      upstreamTimeoutMs: 20,
    });
    const res = makeResponse();
    // AbortSignal.timeout() uses an unref'd timer in Node. Keep this isolated
    // mocked-fetch test alive long enough for the abort event to fire.
    const timeoutKeepAlive = setTimeout(() => {}, 100);
    try {
      await accounts.handle(
        makeRequest("GET", "/h/acct/u/alice"),
        res,
        { ip: "127.0.0.1", secure: false }
      );
    } finally {
      clearTimeout(timeoutKeepAlive);
    }

    assert.equal(res.statusCode, 500);
    assert.deepEqual(JSON.parse(res.body), { ok: false, error: "server error" });
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
