// Running payment hangs inside the SDK: the screen reports unknown outcome at
// 3 min (SEND_WATCHDOG_MS), the worker watchdog hits the fixed 4-min ceiling
// (despite background 20-min overrides) and forces unlock, and after unlocking
// the payment has occurred at most once.
import assert from "node:assert/strict";
import {
  launch,
  newWallet,
  fundAndBoard,
  arkAddress,
  startSend,
  waitForText,
  assertStays,
  failOnPageProblems,
  debugDump,
  PASSWORD,
  balanceSats,
  sync,
} from "./lib.mjs";

const arkOrigin = process.env.REGTEST_ARK_URL ? new URL(process.env.REGTEST_ARK_URL).origin : null;

const browser = await launch();
let current;
const t0 = Date.now();
const step = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

try {
  assert.ok(arkOrigin, "REGTEST_ARK_URL must be set (run via e2e/run.sh)");
  const a = await newWallet(browser, "A");
  const b = await newWallet(browser, "B");
  current = a.page;
  await fundAndBoard(a.page, 50_000);
  const base = await balanceSats(a.page);
  assert.ok(base !== null && base >= 40_000, `expected funded balance, got ${base}`);
  const bAddr = await arkAddress(b.page);
  step(`A boarded ${base} sats`);

  const sendSats = 7_000;
  await startSend(a.page, bAddr, sendSats);

  // Hold only the Arkoor cosign RPC so the payment genuinely starts in the
  // worker while connectivity probes (GetArkInfo, esplora) still pass.
  let cosignHits = 0;
  let releaseCosign = () => {};
  let holdCosign = true;
  await a.context.route(
    (url) => url.origin === arkOrigin && url.pathname.includes("RequestArkoorCosign"),
    async (route) => {
      if (!holdCosign) {
        await route.continue().catch(() => {});
        return;
      }
      cosignHits++;
      await new Promise((resolve) => {
        const prev = releaseCosign;
        releaseCosign = () => {
          prev();
          resolve();
        };
      });
      await route.abort().catch(() => {});
    },
  );

  await a.page.getByRole("button", { name: /Potvrdit a odeslat/ }).click();
  const waitHit = Date.now() + 30_000;
  while (cosignHits === 0 && Date.now() < waitHit) await a.page.waitForTimeout(200);
  assert.ok(cosignHits >= 1, "expected RequestArkoorCosign to be sent once payment started");
  step("payment started and hung on RequestArkoorCosign");

  // 3 min from start: screen shows unknown outcome.
  await waitForText(a.page, /Nevíme, jestli platba prošla/, 210_000);
  step("screen showed indeterminate outcome at ~3 min");

  // 4 min from start: worker watchdog resets worker and forces unlock screen
  // (never stretched to 20 min by background sync overrides).
  const pw = a.page.locator("input[type=password]").first();
  await pw.waitFor({ timeout: 100_000 });
  step("worker restarted at ~4 min and returned to unlock screen");

  holdCosign = false;
  releaseCosign();

  await pw.fill(PASSWORD);
  await a.page.getByRole("button", { name: /^Odemknout$/ }).click();
  await a.page.getByRole("button", { name: /^Odeslat$/ }).waitFor({ timeout: 90_000 });
  await a.page.getByRole("button", { name: /^Rozumím$/ }).click({ timeout: 3_000 }).catch(() => {});
  step("A unlocked after worker restart");

  // Wait for both wallets to settle after unlock, then verify the payment
  // happened at most once (0 or 1 times, never twice) and both sides agree.
  const settleUntil = Date.now() + 30_000;
  let aAfter = null;
  let bAfter = null;
  while (Date.now() < settleUntil) {
    await sync(a.page);
    await sync(b.page);
    await a.page.waitForTimeout(700);
    aAfter = await balanceSats(a.page);
    bAfter = await balanceSats(b.page);
    if (bAfter !== null && aAfter !== null && (bAfter === 0 || bAfter === sendSats) && aAfter === base - bAfter) {
      break;
    }
  }
  assert.ok(bAfter === 0 || bAfter === sendSats, `expected B to have 0 or ${sendSats} sats, got ${bAfter}`);
  assert.ok(aAfter === base - bAfter, `expected A balance ${base - bAfter}, got ${aAfter}`);
  await assertStays(
    b.page,
    new RegExp(`^ ?${bAfter.toLocaleString("cs-CZ").replace(/\s/g, " ")} sats`),
    4_000,
  );
  step(`verified at-most-once payment: B=${bAfter} sats, A=${aAfter} sats`);

  failOnPageProblems();
  console.log("PASS");
} catch (e) {
  console.error("FAIL", e);
  if (current) await debugDump(current, "fail");
  process.exitCode = 1;
} finally {
  await browser.close();
}
