// Queued payment withdrawal: stall the worker's FIFO queue with a held
// on-chain sync (> 60s), submit a payment, wait for the worker to withdraw it
// before it starts, release the queue and prove nothing moved, then retry and
// verify exactly one payment lands.
import assert from "node:assert/strict";
import {
  launch,
  newWallet,
  fundAndBoard,
  arkAddress,
  startSend,
  waitForSendDone,
  waitForBalance,
  waitForText,
  assertStays,
  failOnPageProblems,
  debugDump,
  balanceSats,
  sync,
} from "./lib.mjs";

const sats = (n) => new RegExp(`(?:^ ?|Máš )${n.toLocaleString("cs-CZ").replace(/\s/g, " ")} sats`);
const esploraOrigin = process.env.REGTEST_ESPLORA_URL ? new URL(process.env.REGTEST_ESPLORA_URL).origin : null;

const browser = await launch();
let current;
const t0 = Date.now();
const step = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

try {
  assert.ok(esploraOrigin, "REGTEST_ESPLORA_URL must be set (run via e2e/run.sh)");
  const a = await newWallet(browser, "A");
  const b = await newWallet(browser, "B");
  current = a.page;
  await fundAndBoard(a.page, 50_000);
  const base = await balanceSats(a.page);
  assert.ok(base !== null && base >= 40_000, `expected funded balance, got ${base}`);
  const bAddr = await arkAddress(b.page);
  step(`A boarded ${base} sats`);

  // Prepare the send confirmation screen while the queue is still free.
  await startSend(a.page, bAddr, 5_000);
  const payButton = a.page.getByRole("button", { name: /Potvrdit a odeslat/ });

  // Hold esplora requests so the 2s regtest onchainWallet.sync() poll (which
  // runs under the 20-minute watchdog override) keeps the worker queue busy.
  let holding = true;
  let held = 0;
  let waiters = [];
  await a.context.route(
    (url) => url.origin === esploraOrigin,
    async (route) => {
      if (holding) {
        held++;
        await new Promise((r) => waiters.push(r));
      }
      await route.continue().catch(() => {});
    },
  );
  const releaseQueue = () => {
    holding = false;
    const w = waiters;
    waiters = [];
    for (const r of w) r();
  };

  // Wait until an onchain sync request is actively held in the worker queue.
  const waitUntil = Date.now() + 20_000;
  while (held === 0 && Date.now() < waitUntil) {
    await sync(a.page);
    await a.page.waitForTimeout(250);
  }
  assert.ok(held >= 1, "expected at least one held esplora request to stall the queue");
  step(`queue stalled (${held} esplora request(s) held), submitting payment`);

  await payButton.click();

  // After 60s without starting, the worker withdraws the queued payment.
  await waitForText(
    a.page,
    /Platba se neodeslala\. Peněženka byla zaneprázdněná, zkus to znovu\./,
    90_000,
  );
  step("withdrawn message shown after queue wait");

  // Release the queue and prove the withdrawn payment never ran.
  releaseQueue();
  await assertStays(b.page, /^ ?0 sats/, 5_000);
  assert.equal(await payButton.count(), 1, "confirm sheet must stay filled for retry");
  step("queue drained, nothing sent");

  // Retry from the still-filled confirm sheet: exactly one payment lands.
  await payButton.click();
  await waitForBalance(b.page, /^ ?5 000 sats/);
  await waitForSendDone(a.page);
  await waitForBalance(a.page, sats(base - 5_000));
  await assertStays(b.page, /^ ?5 000 sats/, 4_000);
  await assertStays(a.page, sats(base - 5_000), 2_000);
  step("retry sent exactly one 5 000 sats payment");

  failOnPageProblems();
  console.log("PASS");
} catch (e) {
  console.error("FAIL", e);
  if (current) await debugDump(current, "fail");
  process.exitCode = 1;
} finally {
  await browser.close();
}
