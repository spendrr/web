// scripts/ln-watch/ln-watch.sh signs its poke with a bash HMAC (the key never on
// a command line); the Worker checks it with hookSignature. Both must agree.
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { hookSignature } from "../worker/pushRelay";

function bashHmac(key: string, msg: string): string {
  return execFileSync("bash", ["-c", 'source scripts/ln-watch/ln-watch.sh; hmac_sha256_hex "$1" "$2"', "_", key, msg], {
    encoding: "utf8",
  }).trim();
}

describe("ln-watch HMAC", () => {
  const body = JSON.stringify({ hashes: ["a".repeat(64), "b".repeat(64)] });
  for (const [label, key] of [
    ["a 64-digit hex key", Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0")).join("")],
    ["bytes equal to the pads (NUL after XOR)", "66666666\\\\"],
    ["a key longer than the block", "k".repeat(100)],
    ["a short key", "x"],
  ]) {
    it(`matches hookSignature for ${label}`, async () => {
      expect(bashHmac(key, `1800000000.${body}`)).toBe(await hookSignature(key, "1800000000", body));
    });
  }
});
