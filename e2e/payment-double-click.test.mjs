// Two synchronous clicks on the confirm button (el.click(); el.click()) must
// send exactly one payment, never two.
import assert from "node:assert/strict";
import {
  launch,
  newWallet,
  fundAndBoard,
  arkAddress,
  startSend,
  waitForSendDone,
  waitForBalance,
  assertStays,
  failOnPageProblems,
  debugDump,
  balanceSats,
} from "./lib.mjs";

const sats = (n) => new RegExp(`(?:^ ?|Máš )${n.toLocaleString("cs-CZ").replace(/\s/g, " ")} sats`);

const browser = await launch();
let current;
const t0 = Date.now();
const step = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

try {
  const a = await newWallet(browser, "A");
  const b = await newWallet(browser, "B");
  current = a.page;
  await fundAndBoard(a.page, 50_000);
  const base = await balanceSats(a.page);
  assert.ok(base !== null && base >= 40_000, `expected funded balance, got ${base}`);
  const bAddr = await arkAddress(b.page);
  step(`A boarded ${base} sats`);

  let cosignRequests = 0;
  await a.context.route(/RequestArkoorCosign/, async (route) => {
    cosignRequests++;
    await route.continue().catch(() => {});
  });

  await startSend(a.page, bAddr, 5_000);
  const payButton = a.page.getByRole("button", { name: /Potvrdit a odeslat/ });

  // Wait for the confirm button arm delay to finish so both clicks fire on an enabled button.
  const armDeadline = Date.now() + 10_000;
  while (await payButton.isDisabled()) {
    assert.ok(Date.now() < armDeadline, "confirm button never armed");
    await a.page.waitForTimeout(50);
  }
  step("confirm button armed, firing two synchronous clicks");

  await payButton.evaluate((el) => {
    el.click();
    el.click();
  });

  await waitForBalance(b.page, /^ ?5 000 sats/);
  await waitForSendDone(a.page);
  await waitForBalance(a.page, sats(base - 5_000));
  await assertStays(b.page, /^ ?5 000 sats/, 5_000);
  await assertStays(a.page, sats(base - 5_000), 3_000);
  assert.equal(cosignRequests, 1, `expected 1 RequestArkoorCosign call, got ${cosignRequests}`);
  step("double click sent exactly one 5 000 sats payment");

  failOnPageProblems();
  console.log("PASS");
} catch (e) {
  console.error("FAIL", e);
  if (current) await debugDump(current, "fail");
  process.exitCode = 1;
} finally {
  await browser.close();
}
