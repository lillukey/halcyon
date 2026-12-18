import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash, webcrypto } from "node:crypto";
import { createWispTicket, buildWispTicketUrl } from "../lib/wisp-ticket.js";
import { verifyWispTicket } from "../../wispcloud/src/auth.js";

test("Halcyon issues a Worker-verifiable Ed25519 ticket bound to Origin and session", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privateKeyB64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const publicKeyB64 = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const origin = "https://halcyon.example";
  const sessionToken = "valid-session-cookie";
  const ticket = createWispTicket({ privateKeyB64, origin, sessionToken });
  const claims = await verifyWispTicket(ticket, { publicKey: publicKeyB64, origin, cryptoImpl: webcrypto });
  assert.equal(claims.sid, createHash("sha256").update(sessionToken).digest("hex"));
  assert.equal(claims.sub, claims.sid);
  assert.equal(await verifyWispTicket(ticket, { publicKey: publicKeyB64, origin: "https://attacker.example", cryptoImpl: webcrypto }), null);
});

test("Wisp ticket URLs retain the Worker /wisp/<ticket>/ endpoint shape", () => {
  const url = buildWispTicketUrl("https://wispcloud.example.workers.dev/wisp/", "abc.def.ghi");
  assert.equal(url, "wss://wispcloud.example.workers.dev/wisp/abc.def.ghi/");
  assert.throws(() => buildWispTicketUrl("https://wispcloud.example.workers.dev/", "token"));
});
