import assert from "node:assert/strict";
import test from "node:test";
import { pairBrowserArguments, pairBrowserOptionsSchema } from "../pair-browser.js";

test("pair browser options map one exact private host and accept only a SHA-256 SPKI pin", () => {
  const spki = Buffer.alloc(32, 3).toString("base64");
  const options = pairBrowserOptionsSchema.parse({ host: "App.Dev.HOME.ARPA", spki });
  assert.deepEqual(pairBrowserArguments(options), [
    "--host-resolver-rules=MAP app.dev.home.arpa 127.0.0.1",
    `--ignore-certificate-errors-spki-list=${spki}`
  ]);
  for (const host of ["*.home.arpa", "x.internal:443", "127.0.0.1", "x.internal,MAP * localhost", "x-.test", "example.com"]) {
    assert.equal(pairBrowserOptionsSchema.safeParse({ host }).success, false, host);
  }
  assert.equal(pairBrowserOptionsSchema.safeParse({ spki: "sha256/" + spki }).success, false);
  assert.equal(pairBrowserOptionsSchema.safeParse({ spki: Buffer.alloc(31).toString("base64") }).success, false);
  assert.equal(pairBrowserOptionsSchema.safeParse({ spki, args: ["--ignore-certificate-errors"] }).success, false);
  assert.equal(pairBrowserOptionsSchema.safeParse({}).success, false);
});
