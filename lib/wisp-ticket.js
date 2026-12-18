import { createHash, createPrivateKey, randomBytes, sign } from "node:crypto";

const b64url = (value) => Buffer.from(value).toString("base64url");

export function createWispTicket({
  privateKeyB64,
  origin,
  sessionToken,
  nowMs = Date.now(),
  ttlSeconds = 120,
}) {
  if (typeof privateKeyB64 !== "string" || !privateKeyB64.trim()) {
    throw new Error("Wisp signing key is not configured.");
  }
  if (typeof sessionToken !== "string" || !sessionToken) {
    throw new Error("An authenticated Halcyon session is required.");
  }
  const parsedOrigin = new URL(origin);
  const localHttp = parsedOrigin.protocol === "http:" &&
    ["localhost", "127.0.0.1"].includes(parsedOrigin.hostname);
  if (parsedOrigin.origin !== origin || (parsedOrigin.protocol !== "https:" && !localHttp)) {
    throw new Error("A valid exact HTTPS browser Origin is required.");
  }

  const ttl = Math.min(120, Math.max(30, Math.floor(Number(ttlSeconds) || 120)));
  const now = Math.floor(nowMs / 1000);
  const sid = createHash("sha256").update(sessionToken).digest("hex");
  const header = { alg: "EdDSA", typ: "JWT" };
  const claims = {
    iss: "halcyon",
    aud: "wispcloud",
    sub: sid,
    sid,
    origin,
    iat: now,
    exp: now + ttl,
    jti: randomBytes(18).toString("base64url"),
  };
  const signingInput = b64url(JSON.stringify(header)) + "." + b64url(JSON.stringify(claims));
  const key = createPrivateKey({
    key: Buffer.from(privateKeyB64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  return signingInput + "." + sign(null, Buffer.from(signingInput), key).toString("base64url");
}

export function buildWispTicketUrl(baseUrl, ticket) {
  if (typeof baseUrl !== "string" || !baseUrl.trim() || typeof ticket !== "string" || !ticket) {
    throw new Error("Wisp Worker URL and ticket are required.");
  }
  const url = new URL(baseUrl);
  if (!["https:", "wss:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("HALCYON_WISP_URL must be an HTTPS or WSS URL without credentials or query parameters.");
  }
  if (!url.pathname.endsWith("/wisp/")) {
    throw new Error("HALCYON_WISP_URL must end in /wisp/.");
  }
  url.protocol = "wss:";
  url.pathname += encodeURIComponent(ticket) + "/";
  return url.toString();
}
