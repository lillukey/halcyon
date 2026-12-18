import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash, verify } from "node:crypto";
import { createWispTicket, buildWispTicketUrl } from "../lib/wisp-ticket.js";

test("Halcyon issues a verifiable Ed25519 ticket bound to Origin and session", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privateKeyB64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const origin = "https://halcyon.example";
  const sessionToken = "valid-session-cookie";
  const ticket = createWispTicket({ privateKeyB64, origin, sessionToken });
  const [header, payload, signature] = ticket.split(".");
  assert.equal(verify(null, Buffer.from(header + "." + payload), publicKey, Buffer.from(signature, "base64url")), true);
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  assert.equal(claims.sid, createHash("sha256").update(sessionToken).digest("hex"));
  assert.equal(claims.sub, claims.sid);
  assert.equal(claims.origin, origin);
  assert.ok(claims.exp - claims.iat <= 120);
});

test("Wisp ticket URLs retain the Worker /wisp/<ticket>/ endpoint shape", () => {
  const url = buildWispTicketUrl("https://wispcloud.example.workers.dev/wisp/", "abc.def.ghi");
  assert.equal(url, "wss://wispcloud.example.workers.dev/wisp/abc.def.ghi/");
  assert.throws(() => buildWispTicketUrl("https://wispcloud.example.workers.dev/", "token"));
});
