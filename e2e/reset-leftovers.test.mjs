// Delete the wallet in this browser and create another one: the next wallet is not offered whom the last one paid, no
// chat database or paid address in the call log is left, and preferences stay.
import assert from "node:assert/strict";
import { launch, newWallet, fundAndBoard, startSend, waitForSendDone, arkAddress, waitForText, debugDump, lockWallet, dismissSetupSheet, failOnPageProblems, PASSWORD } from "./lib.mjs";

const browser = await launch();
let current;
const t0 = Date.now();
const step = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

// What a payment to a @name and to a Lightning address leaves behind (no registry or Lightning node here), plus one
// database per kind.
const seed = () => {
  localStorage.setItem("btc-wallet-name-pins", JSON.stringify({ alice: "ark1alice" }));
  localStorage.setItem("btc-wallet-name-payments", JSON.stringify([{ name: "alice", sats: 1234, at: Date.now() }]));
  localStorage.setItem("btc-wallet-recent-ln", JSON.stringify([{ address: "bob@example.com", at: Date.now() }]));
  localStorage.setItem("btc-wallet-theme", "dark");
  const open = (name) =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore("x");
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  return Promise.all([open("spendrr-chat-0123456789abcdef"), open("btc-wallet-gifts-probe")]);
};

const callLogArgs = () =>
  new Promise((resolve, reject) => {
    const req = indexedDB.open("btc-wallet-call-log");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const all = req.result.transaction("entries").objectStore("entries").getAll();
      all.onsuccess = () => {
        req.result.close();
        resolve(JSON.stringify(all.result));
      };
    };
  });

// The sheet's two steps: read, then hold for two seconds.
async function confirmDelete(page) {
  await page.getByRole("button", { name: /^Pokračovat$/ }).click();
  const hold = page.getByRole("button", { name: /^Podrž pro smazání$/ });
  await hold.waitFor();
  // The sheet slides between its steps.
  await page.waitForTimeout(600);
  const box = await hold.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(2_400);
  await page.mouse.up();
  await page.getByRole("button", { name: /^Vytvořit peněženku/i }).waitFor({ timeout: 15_000 });
  await page.waitForTimeout(1_500);
}

try {
  const b = await newWallet(browser, "B");
  const to = await arkAddress(b.page);
  await b.context.close();

  const a = await newWallet(browser, "A");
  const page = (current = a.page);
  await fundAndBoard(page, 200_000);
  await waitForText(page, /^ ?199 888 sats/);
  await startSend(page, to, 5_000);
  await page.getByRole("button", { name: /Potvrdit a odeslat/ }).click();
  await waitForSendDone(page);
  await page.waitForTimeout(1_500);
  assert.ok((await page.evaluate(callLogArgs)).includes(to.slice(0, 40)), "the call log knew the paid address");
  await page.evaluate(seed);
  step("A paid, leftovers in place");

  await lockWallet(page);
  await page.getByRole("button", { name: /^Zapomenuté heslo\?$/ }).click();
  await confirmDelete(page);
  step("A deleted");

  const left = await page.evaluate(async () => ({ keys: Object.keys(localStorage), dbs: (await indexedDB.databases()).map((d) => d.name) }));
  console.log("left:", JSON.stringify(left));
  for (const k of ["btc-wallet-name-pins", "btc-wallet-name-payments", "btc-wallet-recent-ln", "btc-wallet-vault"]) assert.ok(!left.keys.includes(k), `${k} survived`);
  assert.ok(left.keys.includes("btc-wallet-theme"), "a preference was lost");
  for (const d of ["btc-wallet-mainnet", "btc-wallet-mainnet-onchain", "spendrr-chat-0123456789abcdef"]) assert.ok(!left.dbs.includes(d), `${d} survived`);
  assert.ok(left.dbs.includes("btc-wallet-gifts-probe"), "an unrelated database was deleted");
  assert.ok(!(await page.evaluate(callLogArgs)).includes(to.slice(0, 40)), "the call log still knows the paid address");

  await page.getByRole("button", { name: /^Vytvořit peněženku/i }).click();
  await page.getByPlaceholder("Heslo", { exact: true }).fill(PASSWORD);
  await page.getByPlaceholder("Heslo znovu").fill(PASSWORD);
  await page.getByRole("button", { name: /^Vytvořit peněženku/i }).click();
  await page.getByRole("button", { name: /^Ukázat slova$/i }).waitFor({ timeout: 60_000 });
  assert.ok(await page.evaluate(() => localStorage.getItem("btc-wallet-vault") !== null), "the new wallet has no vault");
  step("a new wallet opens in the same browser");

  // The same from Settings of an open wallet, with the chat running: it must not write its data back.
  await page.evaluate(() => localStorage.setItem("spendrr-chat-used-v1", "1"));
  await page.reload();
  await page.locator("input[type=password]").first().fill(PASSWORD);
  await page.getByRole("button", { name: /^Odemknout$/ }).click();
  await page.getByRole("button", { name: /^Odeslat$/ }).waitFor({ timeout: 60_000 });
  await dismissSetupSheet(page);
  const chatData = () =>
    page.evaluate(async () => ({
      keys: Object.keys(localStorage).filter((k) => k.startsWith("spendrr-chat-")),
      dbs: (await indexedDB.databases()).map((d) => d.name).filter((n) => n.startsWith("spendrr-chat-")),
    }));
  for (let i = 0; i < 40 && (await chatData()).dbs.length === 0; i++) await page.waitForTimeout(250);
  assert.equal((await chatData()).dbs.length, 1, "the chat did not start");
  await page.getByRole("button", { name: /^Nastavení$/ }).first().click();
  await page.getByRole("button", { name: /Nouzový exit a smazání|Nebezpečná zóna/ }).first().click();
  await page.getByRole("button", { name: /^Smazat peněženku z prohlížeče/ }).click();
  await confirmDelete(page);
  await page.waitForTimeout(3_000);
  assert.deepEqual(await chatData(), { keys: [], dbs: [] }, "the running chat left data behind");
  step("deleted while open, the chat left nothing");
  failOnPageProblems();
  console.log("PASS");
} catch (e) {
  console.error("FAIL", e);
  if (current) await debugDump(current, "fail");
  process.exitCode = 1;
} finally {
  await browser.close();
}
