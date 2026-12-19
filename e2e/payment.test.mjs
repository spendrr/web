// Payments from a wallet restored out of its seed: small (no password), large
// (password required by the spend policy, wrong password refused).
import assert from "node:assert/strict";
import {
  launch, newWallet, restoreWallet, fundAndBoard, arkAddress, startSend, waitForSendDone, waitForBalance, waitForText, balanceText, assertStays, failOnPageProblems, debugDump, PASSWORD, balanceSats,
} from "./lib.mjs";

// The headline: the balance at the start of the page text.
const sats = (n) => new RegExp(`(?:^ ?|Máš )${n.toLocaleString("cs-CZ").replace(/\s/g, " ")} sats`);

const browser = await launch();
let current;
const t0 = Date.now();
const step = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

try {
  const a = await newWallet(browser, "A");
  const b = await newWallet(browser, "B");
  await fundAndBoard(a.page, 600_000);
  const base = await balanceSats(a.page);
  const bAddr = await arkAddress(b.page);
  step(`A boarded ${base} sats`);

  // From here on only the restored wallet spends. A is closed first: two live
  // instances of one seed never happen (one open wallet per profile) and A's
  // own background work could interfere.
  await a.context.close();
  const r = await restoreWallet(browser, a.mnemonic, "R");
  current = r.page;
  await waitForBalance(r.page, sats(base));
  step("R restored");

  // Small send: below the threshold, no password.
  await startSend(r.page, bAddr, 5_000);
  await r.page.getByRole("button", { name: /Potvrdit a odeslat/ }).click();
  await waitForBalance(b.page, /^ ?5 000 sats/);
  await waitForSendDone(r.page);
  await waitForBalance(r.page, sats(base - 5_000));
  step("R sent 5 000 sats without a password");

  // Large send: at or above 250 000 sats a password is required.
  await startSend(r.page, bAddr, 300_000);
  assert.match(await balanceText(r.page), /Heslo pro velkou částku/, "large send must ask for the password");
  const pay = r.page.getByRole("button", { name: /Potvrdit a odeslat/ });
  await r.page.locator("input[type=password]").first().fill("wrong-password-123");
  await pay.click();
  await waitForText(r.page, /Nesprávné heslo/, 30_000);
  // An Ark payment settles in a second, so give B (and R) time to show it
  // if it had gone out; a single read right after the error proves nothing.
  await assertStays(b.page, /^ ?5 000 sats/, 5_000);
  await assertStays(r.page, sats(base - 5_000), 1_500);
  step("large send refused with a wrong password");

  await r.page.locator("input[type=password]").first().fill(PASSWORD);
  await pay.click();
  await waitForBalance(b.page, sats(305_000));
  await waitForBalance(r.page, sats(base - 305_000));
  step("large send went through with the password");
  failOnPageProblems();
  console.log("PASS");
} catch (e) {
  console.error("FAIL", e);
  if (current) await debugDump(current, "fail");
  process.exitCode = 1;
} finally {
  await browser.close();
}
