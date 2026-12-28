import { test } from "node:test";
import assert from "node:assert/strict";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { Readable } from "node:stream";
import { HttpError, MAX_BODY_BYTES, clientIpOf, readJsonBody, refreshClientIpFromRequest } from "../http/util.js";
import { HttpError as BodyError, readJsonBody as readAdapterBody } from "../transport/requestBody.js";
import { validClientIp } from "../auth/clientIp.js";

test("loopback trusts one CF-Connecting-IP and ignores a spoofed or missing header", () => {
  assert.equal(refreshClientIpFromRequest("127.0.0.1", "203.0.113.10"), "203.0.113.10");
  assert.equal(refreshClientIpFromRequest("::1", "203.0.113.10"), "203.0.113.10");
  assert.equal(refreshClientIpFromRequest("::ffff:127.0.0.1", "203.0.113.10"), "203.0.113.10");
  assert.equal(refreshClientIpFromRequest("127.0.0.1", " 203.0.113.10 "), "203.0.113.10");
  assert.equal(refreshClientIpFromRequest("127.0.0.1", "::ffff:203.0.113.10"), "203.0.113.10");
  assert.equal(refreshClientIpFromRequest("127.0.0.1", undefined), null);
  assert.equal(refreshClientIpFromRequest("127.0.0.1", ""), null);
  assert.equal(refreshClientIpFromRequest("127.0.0.1", "203.0.113.10, 198.51.100.66"), null);
  assert.equal(refreshClientIpFromRequest("127.0.0.1", "not-an-ip"), null);
  assert.equal(refreshClientIpFromRequest("127.0.0.1", "0.0.0.0"), null);
  assert.equal(refreshClientIpFromRequest("127.0.0.1", ["203.0.113.10"]), "203.0.113.10");
  assert.equal(refreshClientIpFromRequest("127.0.0.1", ["203.0.113.10", "198.51.100.66"]), null);
});

test("a non-loopback socket is the client; CF-Connecting-IP cannot override it", () => {
  assert.equal(refreshClientIpFromRequest("203.0.113.8", "198.51.100.9"), "203.0.113.8");
  assert.equal(refreshClientIpFromRequest("::ffff:203.0.113.8", "198.51.100.9"), "203.0.113.8");
  assert.equal(refreshClientIpFromRequest("unknown", "203.0.113.10"), null);
  assert.equal(refreshClientIpFromRequest("", "203.0.113.10"), null);
});

test("validClientIp rejects blanks and wildcards", () => {
  assert.equal(validClientIp(null), null);
  assert.equal(validClientIp(undefined), null);
  assert.equal(validClientIp("  "), null);
  assert.equal(validClientIp("0.0.0.0"), null);
  assert.equal(validClientIp("::"), null);
  assert.equal(validClientIp("::ffff:203.0.113.10"), "203.0.113.10");
});

test("Caddy peer and refresh-client fingerprints trust different headers", () => {
  const req = (remoteAddress: string, forwarded: string, connecting: string) => {
    const request = new IncomingMessage(new Socket());
    Object.defineProperty(request.socket, "remoteAddress", { value: remoteAddress });
    request.headers = { "x-forwarded-for": forwarded, "cf-connecting-ip": connecting };
    return request;
  };
  const edge = "173.245.48.1";
  assert.equal(clientIpOf(req("127.0.0.1", edge, "203.0.113.34")), "203.0.113.34");
  assert.equal(clientIpOf(req("::1", "2606:4700::1", "::ffff:203.0.113.34")), "203.0.113.34");
  assert.equal(clientIpOf(req("::1", edge, "0.0.0.0")), edge);
  assert.equal(clientIpOf(req("::1", "192.0.2.4, 173.245.48.1", "203.0.113.34")), "192.0.2.4");
  assert.equal(clientIpOf(req("::ffff:192.0.2.5", edge, "203.0.113.34")), "192.0.2.5");
  assert.equal(clientIpOf(req("127.0.0.1", "::::", "203.0.113.34")), "127.0.0.1");
});

test("transport and HTTP adapters share one bounded body reader and error constructor", async () => {
  assert.equal(HttpError, BodyError);
  assert.equal(readJsonBody, readAdapterBody);
  assert.equal(MAX_BODY_BYTES, 64 * 1024);
  const body = (n: number) => Readable.from([Buffer.alloc(n - 1, 0x20), Buffer.from("1")]) as IncomingMessage;
  assert.equal(await readAdapterBody(body(MAX_BODY_BYTES)), 1);
  await assert.rejects(readJsonBody(body(MAX_BODY_BYTES + 1)),
    (err: unknown) => err instanceof HttpError && err.status === 413 && err.code === "PAYLOAD_TOO_LARGE");
  assert.equal(await readJsonBody(body(MAX_BODY_BYTES + 1), MAX_BODY_BYTES + 1), 1);
});
