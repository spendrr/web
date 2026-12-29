// Real-WASM check of src/lib/wallet/coinSecret.ts: do a payer and the person they paid read the same secret out of
// their own coins? Two wallets pay each other on a local regtest. Needs the environment of e2e/README.md:
//   ARK_CONTROL_URL=... REGTEST_ARK_URL=... REGTEST_ESPLORA_URL=... node scripts/dev/coin-secret-wasm-check.mjs
// Run it on an SDK bump. Every line must say PASS.
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const { ARK_CONTROL_URL: CONTROL, REGTEST_ARK_URL: ARK, REGTEST_ESPLORA_URL: ESPLORA } = process.env;
if (!CONTROL || !ARK || !ESPLORA) throw new Error("set ARK_CONTROL_URL, REGTEST_ARK_URL and REGTEST_ESPLORA_URL");
const root = new URL("../../", import.meta.url);
const { chromium } = createRequire(new URL("package.json", root))("playwright");
// BARK_DIR: another build of the SDK's web/ folder, for a server older than the pinned one.
const bark = process.env.BARK_DIR ? pathToFileURL(`${process.env.BARK_DIR}/`) : new URL("node_modules/@secondts/bark/web/", root);
const secretJs = (
  await build({ entryPoints: [new URL("src/lib/wallet/coinSecret.ts", root).pathname], bundle: true, format: "esm", write: false, target: "es2022" })
).outputFiles[0].text;

const files = {
  "/": ["text/html", "<!doctype html><title>coin</title>"],
  "/bark.js": ["text/javascript", readFileSync(new URL("bark_ffi_wasm.js", bark))],
  "/bark.wasm": ["application/wasm", readFileSync(new URL("bark_ffi_wasm_bg.wasm", bark))],
  "/secret.js": ["text/javascript", secretJs],
};
const server = createServer((req, res) => {
  const f = files[req.url];
  if (!f) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": f[0] }).end(f[1]);
}).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));

const control = async (path) => {
  const r = await fetch(CONTROL + path);
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.text();
};
const browser = await chromium.launch();
let failed = 0;
const fixture = [];
const check = (name, ok, extra = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` (${extra})` : ""}`);
};

async function wallet(name) {
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (e) => console.log(`[${name}]`, e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(
    async ([ark, esplora]) => {
      const m = await import("/bark.js");
      await m.default({ module_or_path: "/bark.wasm" });
      window.s = await import("/secret.js");
      const cfg = { serverAddress: ark, esploraAddress: esplora };
      const words = m.generateMnemonic();
      window.o = await m.OnchainWallet.default({ network: "Regtest", mnemonic: words, config: cfg, dbName: "o" });
      window.w = await m.Wallet.openWithOnchain("Regtest", words, cfg, window.o, { indexedDbName: "w", createIfNotExists: true, runDaemon: false });
    },
    [ARK, ESPLORA],
  );
  return {
    page,
    address: () => page.evaluate(() => window.w.newAddress()),
    sync: () => page.evaluate(() => window.w.sync()),
    spendable: () => page.evaluate(async () => (await window.w.balance()).spendableSats),
    pay: (to, sats) =>
      page.evaluate(
        async ([a, n]) => {
          const id = await window.w.sendArkoorPayment(a, n);
          const mv = (await window.w.history()).find((x) => x.id === id);
          const spent = [];
          for (const c of mv.inputVtxoIds) spent.push(await window.w.vtxoEncoded(c));
          return { inputs: spent.length, change: mv.outputVtxoIds.length, spent, secrets: spent.map(window.s.spentCoinSecret) };
        },
        [to, sats],
      ),
    // The newest receive: each coin's possible secrets.
    received: () =>
      page.evaluate(async () => {
        await window.w.sync();
        const mv = (await window.w.history()).filter((x) => x.effectiveBalanceSats > 0).sort((a, b) => b.id - a.id)[0];
        const got = [];
        for (const c of mv.outputVtxoIds) got.push(await window.w.vtxoEncoded(c));
        return { sats: mv.effectiveBalanceSats, got, coins: got.map(window.s.paidWithSecrets) };
      }),
  };
}

async function board(w, sats) {
  const to = await w.page.evaluate(() => window.o.newAddress());
  await control(`/fund_address?address=${to}&sats=${sats + 20_000}`);
  await control("/generate_blocks?n=1");
  for (let i = 0; i < 30; i++) {
    const have = await w.page.evaluate(async () => (await window.o.sync(), (await window.o.balance()).confirmedSats));
    if (have >= sats) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  await w.page.evaluate((n) => window.w.boardAmount(n), sats);
  for (let i = 0; i < 30; i++) {
    await control("/generate_blocks?n=1");
    await w.sync();
    if ((await w.spendable()) > 0) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("board did not confirm");
}

async function payment(what, from, to, sats) {
  const p = await from.pay(await to.address(), sats);
  let r;
  for (let i = 0; i < 20; i++) {
    r = await to.received();
    if (r.sats === sats) break;
    await new Promise((x) => setTimeout(x, 300));
  }
  const all = new Set(r.coins.flat());
  const every = r.coins.every((c) => c.some((s) => p.secrets.includes(s)));
  check(what, r.sats === sats && p.secrets.length > 0 && p.secrets.every((s) => s && all.has(s)) && every, `inputs ${p.inputs}, change ${p.change}, coins ${r.coins.length}`);
  fixture.push({ what, spent: p.spent, received: r.got });
  return p;
}

// Delegated, as the app does it.
async function refreshed(w) {
  const before = await w.page.evaluate(async () => (await window.w.vtxos()).filter((v) => v.state.type === "spendable").map((v) => v.id));
  const round = w.page.evaluate((ids) => window.w.refreshVtxosDelegated(ids), before);
  for (let i = 0; i < 40; i++) {
    await control("/trigger_round").catch(() => {});
    await control("/generate_blocks?n=1");
    if (await Promise.race([round.then(() => true), new Promise((r) => setTimeout(() => r(false), 700))])) break;
  }
  for (let i = 0; i < 40; i++) {
    await w.sync();
    const now = await w.page.evaluate(async () => (await window.w.vtxos()).filter((v) => v.state.type === "spendable").map((v) => v.id));
    if (now.length > 0 && now.every((id) => !before.includes(id))) return check("refreshed in a round", true, `${before.length} coins into ${now.length}`);
    await control("/generate_blocks?n=1");
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("refresh did not finish");
}

try {
  const [a, b, c] = await Promise.all([wallet("A"), wallet("B"), wallet("C")]);
  await board(a, 100_000);
  const p1 = await payment("payment with change, from a boarded coin", a, b, 21_000);
  const p2 = await payment("second payment, from the change of the first", a, b, 5_000);
  check("each payment has its own secret", !p1.secrets.some((s) => p2.secrets.includes(s)));
  const all = await b.spendable();
  await payment("everything the wallet has: several coins, no change", b, c, all);
  await payment("a dust amount", a, c, 200);
  await payment("back again, a long chain", c, a, 11_000);
  // What the refresh engine leaves behind: a coin made by a round, whose chain has steps of another kind.
  await refreshed(a);
  await payment("from a coin that went through a round", a, c, 9_000);
  await payment("on from there", c, a, 4_000);
} catch (e) {
  failed++;
  console.log("FAIL", e.stack ?? e);
} finally {
  await browser.close();
  server.close();
}
// COIN_FIXTURE=tests/fixtures/coinSecret.json renews what tests/coinSecret.test.ts reads (regtest coins, no owner).
if (failed === 0 && process.env.COIN_FIXTURE) writeFileSync(process.env.COIN_FIXTURE, `${JSON.stringify(fixture, null, 1)}\n`);
console.log(failed === 0 ? "ALL PASS" : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
