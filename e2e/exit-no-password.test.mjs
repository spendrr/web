// Emergency exit of a wallet WITHOUT a password, with the Ark server STOPPED. Such a wallet confirms each step with a
// second press on a button that says what it will do, instead of typing a password. First wallet: confirmation rules,
// a reload in the middle, the claim and the coins on the chain. Second wallet: cancel right after the start.
import assert from "node:assert/strict";
import {
  launch, newWallet, fundAndBoard, onchainAddress, control, mineDirect, mineUntil, onchainUtxoSats,
  killArkServer, failOnPageProblems, waitForText, waitForBalance, balanceText, assertStays, dismissSetupSheet, debugDump,
} from "./lib.mjs";

const browser = await launch();
let current;
const t0 = Date.now();
const step = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
// Longer than CONFIRM_GUARD_MS in ExitSheet.tsx.
const PAST_GUARD_MS = 800;
const RUNNING = /Posílám na blockchain|Potvrzeno \d+ z \d+ transakc|Běží časový zámek|Připraveno k vyzvednutí/;

async function wallet(label) {
  const w = await newWallet(browser, label, { noPassword: true });
  current = w.page;
  const vaults = await w.page.evaluate(() => ({
    pw: localStorage.getItem("btc-wallet-vault"),
    device: localStorage.getItem("btc-wallet-device-vault"),
  }));
  assert.equal(vaults.pw, null, "no password vault");
  assert.ok(vaults.device, "a device vault holds the seed");
  await fundAndBoard(w.page, 200_000);
  // Confirmed on-chain sats that stay unboarded: the exit pays its fees from them.
  await control(`/fund_address?address=${await onchainAddress(w.page)}&sats=60000`);
  step(`${label}: no password, boarded, 60 000 on-chain for fees`);
  return w.page;
}

async function openExitSheet(p) {
  await p.getByRole("button", { name: /^Nastavení$/ }).click();
  await p.getByRole("button", { name: /Nebezpečná zóna/ }).click();
  await p.getByRole("button", { name: /Nouzový exit z Ark/ }).click();
}

const noPasswordField = async (p, where) =>
  assert.equal(await p.locator("input[type=password]").count(), 0, `a password field on ${where}`);

// Every click that lands on a button of the exit sheet, so a "nothing happened" check cannot pass on a missed click.
const watchClicks = (p) =>
  p.evaluate(() => {
    window.__clicks = [];
    document.addEventListener("click", (e) => {
      const b = e.target.closest?.("button");
      if (b) window.__clicks.push(b.innerText.trim());
    }, true);
  });

try {
  const p = await wallet("W");
  const c = await wallet("C");
  current = p;
  const dest = (await control("/get_new_address")).trim();
  await killArkServer();
  step("Ark server stopped");

  // --- start ---------------------------------------------------------------
  await openExitSheet(p);
  const address = p.getByPlaceholder(/bitcoinová adresa/);
  const start = p.getByRole("button", { name: "Spustit nouzový exit", exact: true });
  const yes = p.getByRole("button", { name: "Ano, spustit exit", exact: true });
  await address.fill(dest);
  await noPasswordField(p, "the start screen");

  await start.click();
  await yes.waitFor({ timeout: 5_000 });
  await noPasswordField(p, "the start question");
  await p.waitForTimeout(5_000);
  assert.ok(await yes.isVisible(), "the first press must only ask");
  assert.doesNotMatch(await balanceText(p), RUNNING, "the first press started the exit");
  step("first press only asks");

  await p.getByRole("button", { name: "Zpět", exact: true }).last().click();
  await start.waitFor({ timeout: 5_000 });
  await watchClicks(p);
  await start.dblclick();
  await p.waitForTimeout(5_000);
  const clicks = await p.evaluate(() => window.__clicks);
  assert.deepEqual(clicks, ["Spustit nouzový exit", "Ano, spustit exit"], "both clicks of the double click hit the button");
  assert.ok(await yes.isVisible(), "a double click must not start the exit");
  assert.doesNotMatch(await balanceText(p), RUNNING, "a double click started the exit");
  step("double click starts nothing");

  await p.waitForTimeout(PAST_GUARD_MS);
  await yes.click();
  await waitForText(p, RUNNING, 60_000);
  await noPasswordField(p, "the progress screen");
  step("second press started the exit");

  // --- reload in the middle ------------------------------------------------
  await mineDirect(2);
  await p.getByRole("button", { name: /Zkontrolovat teď/ }).click();
  await p.waitForTimeout(3_000);
  await p.reload();
  await p.getByRole("button", { name: /^Odeslat$/ }).waitFor({ timeout: 90_000 });
  await dismissSetupSheet(p);
  // The exiting coins are still locked after the reopen: they are not back in the balance.
  await assertStays(p, /^ ?0 sats/, 5_000);
  await openExitSheet(p);
  await waitForText(p, RUNNING, 60_000);
  assert.doesNotMatch(await balanceText(p), /Připraveno k vyzvednutí/, "the reload was not in the middle of the exit");
  assert.match(await balanceText(p), /Na adresu/, "the destination is shown after the reload");
  assert.doesNotMatch(await balanceText(p), /nepotvrzená|Chybí cílová adresa/, "the destination was not accepted");
  await noPasswordField(p, "the progress screen after reload");
  step("reloaded mid-exit, it carries on with the destination");

  const poke = () => p.getByRole("button", { name: /Zkontrolovat teď/ }).click({ timeout: 2_000 }).catch(() => {});
  const send = p.getByRole("button", { name: /^Poslat [\d\s]+ sats na moji adresu$/ });
  await mineUntil(p, /Poslat [\d ]+ sats na moji adresu/, { poke, mineFn: mineDirect });
  step("claimable after the tree and the timelock");

  // --- claim ---------------------------------------------------------------
  await noPasswordField(p, "the claim");
  const full = p.locator(".ex-readback--ask");
  assert.equal(await full.count(), 0, "the whole address before the first press");
  await send.click();
  const yesSend = p.getByRole("button", { name: /^Ano, poslat [\d\s]+ sats$/ });
  await yesSend.waitFor({ timeout: 5_000 });
  assert.equal((await full.innerText()).replace(/\s/g, ""), dest, "the first press shows the whole address");
  await noPasswordField(p, "the claim question");
  await p.waitForTimeout(5_000);
  assert.ok(await yesSend.isVisible(), "the first press must only ask");
  assert.equal(await onchainUtxoSats(dest), 0, "the first press sent money");
  step("claim: first press only asks and shows the whole address");

  await yesSend.click();
  await mineUntil(p, /Nouzový exit dokončen/, { max: 15, poke, mineFn: mineDirect });
  const onchain = await onchainUtxoSats(dest);
  assert.ok(onchain > 199_000 && onchain < 199_888, `destination got ${onchain} sats`);
  step(`exit complete, destination holds ${onchain} sats on chain`);

  // --- cancel right after the start ------------------------------------------
  current = c;
  await openExitSheet(c);
  await c.getByPlaceholder(/bitcoinová adresa/).fill((await control("/get_new_address")).trim());
  await c.getByRole("button", { name: "Spustit nouzový exit", exact: true }).click();
  await c.waitForTimeout(PAST_GUARD_MS);
  await c.getByRole("button", { name: "Ano, spustit exit", exact: true }).click();
  await waitForText(c, RUNNING, 60_000);
  await c.getByRole("button", { name: "Zrušit", exact: true }).click();
  const cancel = c.getByRole("button", { name: "Zrušit exit těchto mincí", exact: true });
  await cancel.click();
  const yesCancel = c.getByRole("button", { name: "Ano, zrušit exit", exact: true });
  await yesCancel.waitFor({ timeout: 5_000 });
  await noPasswordField(c, "the cancel question");
  await c.waitForTimeout(PAST_GUARD_MS);
  assert.ok(await yesCancel.isVisible(), "the first press must only ask");
  await yesCancel.click();
  // With nothing left exiting the sheet goes back to the start face.
  await c.getByRole("button", { name: "Spustit nouzový exit", exact: true }).waitFor({ timeout: 90_000 });
  assert.doesNotMatch(await balanceText(c), /Některé mince zrušit nešlo/);
  await c.getByRole("button", { name: "Zavřít", exact: true }).click();
  await c.getByRole("button", { name: /^Zpět$/ }).click({ timeout: 3_000 }).catch(() => {});
  await waitForBalance(c, /^ ?199 888 sats/);
  step("canceled right after the start, the balance is back in Ark");

  failOnPageProblems();
  console.log("PASS");
} catch (e) {
  console.error("FAIL", e);
  if (current) await debugDump(current, "fail");
  process.exitCode = 1;
} finally {
  await browser.close();
}
