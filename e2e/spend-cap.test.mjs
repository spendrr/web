// The rolling no-password budget (UNAUTHORIZED_SPEND_CAP_SATS, 100 000 sats per
// 24 h): sends under the 100 000 threshold go through without a password until
// their sum would pass the cap. The next one is refused by the worker, the UI
// asks for the password, and only the right password sends it.
import assert from "node:assert/strict";
import {
  launch, newWallet, fundAndBoard, arkAddress, startSend, waitForSendDone, waitForBalance, waitForText, balanceText, assertStays, failOnPageProblems, debugDump, PASSWORD, waitForBalanceBetween,
} from "./lib.mjs";

// The headline: the balance at the start of the page text.
const sats = (n) => new RegExp(`^ ?${n.toLocaleString("cs-CZ").replace(/\s/g, " ")} sats`);

const browser = await launch();
let current;
const t0 = Date.now();
const step = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

try {
  const a = await newWallet(browser, "A");
  const b = await newWallet(browser, "B");
  const p = (current = a.page);
  await fundAndBoard(p, 600_000);
  // The headline updates a moment after the deposit is confirmed.
  const base = await waitForBalanceBetween(p, 500_000, 600_000);
  const bAddr = await arkAddress(b.page);
  step(`A boarded ${base} sats`);

  for (const [i, total] of [[1, 100_000], [2, 200_000]]) {
    await startSend(p, bAddr, 100_000);
    assert.doesNotMatch(await balanceText(p), /Potvrď heslo/, `send ${i} is under the cap, no password`);
    await p.getByRole("button", { name: /Potvrdit a odeslat/ }).click();
    await waitForBalance(b.page, sats(total));
    await waitForSendDone(p);
  }
  step("two sends of 100 000 sats without a password (200 000 of the budget)");

  // 200 000 + 100 000 would pass the 250 000 cap: the worker refuses it.
  await startSend(p, bAddr, 100_000);
  await p.getByRole("button", { name: /Potvrdit a odeslat/ }).click();
  await waitForText(p, /Denní limit plateb bez hesla je vyčerpaný/, 30_000);
  await assertStays(b.page, sats(200_000), 5_000);
  step("third send refused: the daily no-password limit is used up");

  // Now it needs the password; a wrong one still sends nothing.
  const pay = p.getByRole("button", { name: /Potvrdit a odeslat/ });
  await p.locator("input[type=password]").first().fill("wrong-password-123");
  await pay.click();
  await waitForText(p, /Nesprávné heslo/, 30_000);
  await assertStays(b.page, sats(200_000), 5_000);
  step("wrong password: still nothing sent");

  await p.locator("input[type=password]").first().fill(PASSWORD);
  await pay.click();
  await waitForBalance(b.page, sats(300_000));
  await p.getByRole("button", { name: /^Zpět$/ }).first().click().catch(() => {});
  await waitForBalance(p, sats(base - 300_000));
  step("with the password the third send went through");
  failOnPageProblems();
  console.log("PASS");
} catch (e) {
  console.error("FAIL", e);
  if (current) await debugDump(current, "fail");
  process.exitCode = 1;
} finally {
  await browser.close();
}
