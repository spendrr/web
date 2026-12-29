// Diagnostic: does the person paid see who paid them, and what does our server hear of it? Two wallets, the real name
// registry code answering in the browser, and the real public relays (chat/payerNote.ts), so it needs the internet:
//   sh e2e/run.sh e2e/probe-payer-names.mjs
import assert from "node:assert/strict";
import { build } from "esbuild";
import { launch, newWallet, fundAndBoard, arkAddress, waitForSendDone, waitForBalance, sync, debugDump, failOnPageProblems } from "./lib.mjs";

const root = new URL("..", import.meta.url).pathname;
const { outputFiles } = await build({ entryPoints: [`${root}worker/names.ts`], bundle: true, format: "esm", platform: "neutral", write: false, external: ["cloudflare:workers"] });
const { NameRegistryCore } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);

const data = new Map();
const registry = new NameRegistryCore({
  get: async (k) => data.get(k),
  put: async (k, v) => void data.set(k, structuredClone(v)),
  delete: async (k) => data.delete(k),
  list: async ({ prefix }) => new Map([...data].filter(([k]) => k.startsWith(prefix)).sort()),
});

// The registry takes mainnet addresses only: it gets a stand-in, the app its own address back.
const real = new Map();
const standIn = (address) => {
  const a = `ark1${address.replace(/^[a-z]+1/, "")}`;
  real.set(a, address);
  return a;
};
const own = (r) => ({ ...r, address: real.get(r.address) ?? r.address });

const t0 = Date.now();
const step = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
const heard = { A: [], B: [] };

async function names(wallet, label) {
  // The list of registered names in production knows neither of the two: no list, so the app asks for the name.
  // The key to check names with is ours too, and reading it counts as something our servers hear.
  await wallet.context.route("https://data.spendrr.app/name*", async (route) => {
    const headers = { "access-control-allow-origin": "*" };
    if (!route.request().url().endsWith("/name-key.json")) return route.fulfill({ status: 200, headers, body: "none" });
    heard[label].push("GET name-key.json");
    return route.fulfill({ status: 200, headers, contentType: "application/json", body: JSON.stringify({ key: await registry.certPublicKey() }) });
  });
  await wallet.context.route("**/api/names/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace("/api/names/", "");
    const json = (status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    heard[label].push(`${req.method()} ${path}`);
    if (req.method() === "GET") {
      const r = await registry.lookup(decodeURIComponent(path));
      return r.status === "taken" ? json(200, own(r)) : json(404, r);
    }
    const b = req.postDataJSON();
    if (path === "set") {
      const r = await registry.set({ name: b.name, mailboxId: b.mailboxId, address: standIn(b.address), allowNewName: true });
      if (!r.ok) step(`${label}: name refused, ${r.error}`);
      return r.ok ? json(200, own(r)) : json(409, r);
    }
    if (path === "mine") {
      const r = await registry.mine(b.mailboxId);
      return r ? json(200, own(r)) : json(404, {});
    }
    if (path === "chat") {
      const r = await registry.setChatPubkey(b.mailboxId, b.chatPubkey);
      return r.ok ? json(200, r) : json(404, r);
    }
    if (path === "ln") {
      const r = await registry.setLnAddress(b.mailboxId, b.enabled);
      return r.ok ? json(200, r) : json(404, r);
    }
    return json(404, {});
  });
  // What the app asks by itself about its Lightning address, for messages. None here.
  await wallet.context.route("**/api/lnaddr/receipts", async (route) => {
    heard[label].push("POST receipts");
    return route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });
}

async function claim(page, name) {
  await page.locator(".header-me").click();
  // The first screen offers a suggested name; one's own is a step further.
  await page.getByRole("button", { name: /Vlastní jméno|Zvolit vlastní|Vlastní/ }).first().click({ timeout: 15_000 });
  await page.getByPlaceholder("@jmeno").fill(name);
  await page.getByText("Jméno je volné.").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Uložit jméno" }).click();
  await page.getByText(`${name}@spendrr.app`).first().waitFor({ timeout: 15_000 });
  // With the Lightning address on, as most have it: the app then asks us for messages by itself.
  const on = page.getByRole("button", { name: "Zapnout", exact: true });
  await page.waitForTimeout(600);
  if (!(await on.isVisible())) await page.getByRole("switch", { name: "Lightning adresa" }).click();
  await on.click();
  await on.waitFor({ state: "detached", timeout: 10_000 });
  // The weekly check of the own name comes 30 s after opening, by the clock: done, so that it does not meet a payment.
  await page.evaluate((k) => localStorage.setItem(k, String(Date.now())), "btc-wallet-handle-touched-v5");
  await page.getByRole("button", { name: "Zavřít" }).first().click();
  await page.locator(".sht-backdrop").waitFor({ state: "detached", timeout: 5_000 });
}

// startSend of lib.mjs takes an address with Enter; a name is picked from the results.
async function payName(page, name, sats) {
  await page.getByRole("button", { name: /^Odeslat$/ }).click();
  await page.getByPlaceholder("Jméno, adresa nebo faktura").fill(name);
  await page.getByRole("button", { name: new RegExp(`^${name}`) }).first().click();
  await page.locator(".sht-amount-input").fill(String(sats));
  await page.getByRole("button", { name: /^(Odeslat|Pokračovat)$/ }).last().click();
  await page.getByRole("button", { name: /Potvrdit a odeslat/ }).click();
  await waitForSendDone(page);
}

const rows = (page) => page.locator(".history-list .history-item").allInnerTexts().then((r) => r.map((x) => x.replace(/\s+/g, " ")));
async function until(page, ok, ms) {
  const end = Date.now() + ms;
  let last = [];
  while (Date.now() < end) {
    last = await rows(page);
    if (ok(last)) return last;
    await page.waitForTimeout(400);
  }
  return last;
}

const browser = await launch();
let current;
// Nothing here should take half a minute; a stuck click says so sooner.
const quick = (w) => w.page.setDefaultTimeout(12_000);
try {
  const [a, b] = await Promise.all([newWallet(browser, "A"), newWallet(browser, "B")]);
  quick(a);
  quick(b);
  await names(a, "A");
  await names(b, "B");
  current = a.page;
  await fundAndBoard(a.page, 100_000);
  step("A has money");
  await arkAddress(b.page);
  await Promise.all([claim(a.page, "alice"), claim(b.page, "bobby")]);
  const end = Date.now() + 30_000;
  while (Date.now() < end && ![...data].every(([k, v]) => !k.startsWith("n:") || v.chatPubkey)) await a.page.waitForTimeout(300);
  await a.page.waitForTimeout(1_000);
  step(`names: ${[...data].filter(([k]) => k.startsWith("n:")).map(([k, v]) => `${k.slice(2)} ${v.chatPubkey ? "with a chat key" : "WITHOUT a chat key"}`).join(", ")}`);

  current = a.page;
  // So that its absence below means something.
  assert(heard.A.includes("GET name-key.json") && heard.B.includes("GET name-key.json"), "the key is read at the start");
  while (Date.now() < end && ![heard.A, heard.B].every((h) => h.includes("POST receipts"))) await a.page.waitForTimeout(300);
  assert(heard.A.includes("POST receipts") && heard.B.includes("POST receipts"), "messages are asked for at the start");
  heard.B.length = 0;
  heard.A.length = 0;
  await payName(a.page, "@bobby", 5_000);
  const paid = Date.now();
  current = b.page;
  await waitForBalance(b.page, /^ ?5 000 sats/);
  step("B has the money");
  const named = await until(b.page, (r) => r.some((x) => x.includes("@alice")), 45_000);
  step(`B sees: ${named.join(" | ")} (${((Date.now() - paid) / 1000).toFixed(1)} s after the payment)`);
  assert(named.some((x) => x.includes("@alice") && x.includes("5 000")), "B must see who paid");
  if (process.env.SHOT) await b.page.screenshot({ path: `${process.env.SHOT}-row.png` });
  step(`our server heard, A: ${heard.A.join(", ") || "nothing"}; B: ${heard.B.join(", ") || "nothing"}`);
  // The name to pay is looked up; nothing else around a payment may reach us, or the two could be lined up by time.
  assert(heard.A.every((h) => h === "GET bobby") && heard.B.length === 0, "a payment must be quiet");
  assert([...data].every(([k, v]) => !k.startsWith("n:") || v.lnAddress), "with the Lightning address on, or the above means less");

  // Off in Settings: the next payment comes without a name.
  current = a.page;
  await a.page.getByRole("button", { name: /^Nastavení$/ }).click();
  await a.page.getByRole("button", { name: /Vzhled a chování/ }).click();
  await a.page.getByRole("switch", { name: "Moje jméno u plateb" }).click();
  if (process.env.SHOT) await a.page.screenshot({ path: `${process.env.SHOT}-switch.png` });
  await a.page.getByRole("button", { name: /^Zpět$/ }).last().click();
  await a.page.getByRole("button", { name: "Zpět do peněženky" }).click();
  await a.page.waitForTimeout(400);
  await payName(a.page, "@bobby", 7_000);
  current = b.page;
  await waitForBalance(b.page, /^ ?12 000 sats/);
  // As long as it took the first name, and then some.
  await b.page.waitForTimeout(10_000);
  await sync(b.page);
  const after = await rows(b.page);
  step(`B sees: ${after.join(" | ")}`);
  assert(after.some((x) => x.includes("7 000") && x.includes("Přijato")), "switched off, the payment has no name");
  assert(after.some((x) => x.includes("5 000") && x.includes("@alice")), "the earlier name stays");
  // Ten seconds after a payment with no name to it, which may have come over the Lightning address.
  step(`our server heard since, B: ${heard.B.join(", ") || "nothing"}`);
  assert(heard.B.length === 0, "a payment without a name must be quiet too");
  failOnPageProblems();
  console.log("PASS");
} catch (e) {
  console.error("FAIL", e);
  if (current) await debugDump(current).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
