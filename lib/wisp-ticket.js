import {
  createHash,
  createPrivateKey,
  randomBytes,
  sign as signBytes,
} from "node:crypto";

function encodePart(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function createWispTicketUrl(options) {
  const {
    baseUrl,
    privateKeyB64,
    origin,
    subject,
    sessionId,
    issuer = "halcyon",
    audience = "wispcloud",
    ttlSeconds = 300,
    nowMs = Date.now(),
  } = options || {};

  if (!privateKeyB64 || !origin || !subject || !sessionId) {
    throw new Error("Wisp ticket configuration is incomplete.");
  }

  const originUrl = new URL(origin);
  if (originUrl.origin !== origin || originUrl.protocol !== "https:" ||
      originUrl.username || originUrl.password) {
    throw new Error("Wisp ticket Origin must be a canonical HTTPS origin.");
  }

  const endpoint = new URL(baseUrl);
  if (endpoint.protocol !== "wss:" || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || !endpoint.pathname.endsWith("/wisp/")) {
    throw new Error("HALCYON_WISP_URL must be a wss:// URL ending in /wisp/.");
  }

  const ttl = Math.min(600, Math.max(30, Number(ttlSeconds) || 300));
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + ttl;
  const claims = {
    iss: String(issuer),
    aud: String(audience),
    sub: String(subject).slice(0, 128),
    sid: createHash("sha256").update(String(sessionId)).digest("hex"),
    origin,
    iat,
    exp,
    jti: randomBytes(16).toString("base64url"),
  };

  const header = encodePart({ alg: "EdDSA", typ: "JWT" });
  const payload = encodePart(claims);
  const signingInput = header + "." + payload;
  const keyBytes = Buffer.from(String(privateKeyB64).trim(), "base64");
  const privateKey = createPrivateKey({
    key: keyBytes,
    format: "der",
    type: "pkcs8",
  });
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("The Wisp ticket signing key must be Ed25519.");
  }
  const signature = signBytes(null, Buffer.from(signingInput), privateKey).toString("base64url");
  const token = signingInput + "." + signature;

  endpoint.pathname = endpoint.pathname + token + "/";
  return {
    url: endpoint.toString(),
    expiresAt: exp,
  };
}
