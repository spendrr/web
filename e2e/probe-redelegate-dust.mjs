// Probe, not part of the suite (run: sh e2e/run.sh e2e/probe-redelegate-dust.mjs).
// bark 0.9.0: a delegated refresh of a coin plus a sub-dust coin, then a
// payment takes the coin before the round is issued. Expected (the bug): the
// participation stays in Redelegating for good, its refresh movement pending,
// because shrinking to the sub-dust rest errors instead of canceling.
import assert from "node:assert/strict";
import {
  launch, newWallet, fundAndBoard, arkAddress, startSend, waitForSendDone, waitForBalance, mine, triggerRound,
  failOnPageProblems, debugDump, PASSWORD,
} from "./lib.mjs";

const browser = await launch();
let current;
const t0 = Date.now();
const step = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

// bark's own records, straight from its IndexedDB (partitions: 2 vtxo, 5 round state, 6 movement).
async function barkDb(page) {
  return page.evaluate(async () => {
    const name = (await indexedDB.databases()).map((d) => d.name).find((n) => /^btc-wallet-/.test(n) && !/onchain|gift|call-log|vouchers/.test(n));
    const db = await new Promise((ok, err) => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result); r.onerror = () => err(r.error); });
    const all = (n) => new Promise((ok) => {
      if (![...db.objectStoreNames].includes(n)) return ok([]);
      const r = db.transaction(n).objectStore(n).getAll();
      r.onsuccess = () => ok(r.result);
    });
    const dec = (rec) => JSON.parse(new TextDecoder().decode(new Uint8Array(rec.data)));
    const le = (hex) => { let n = 0; for (let i = hex.length - 2; i >= 0; i -= 2) n = n * 256 + parseInt(hex.slice(i, i + 2), 16); return n; };
    const rounds = (await all("bark.v1.5")).map(dec).map((r) => ({
      flow: Object.keys(r.flow ?? {})[0] ?? String(r.flow),
      inputs: (r.participation?.inputs ?? []).map((h) => le(h.slice(4, 20))),
      outputs: (r.participation?.outputs ?? []).map((o) => o.amount),
      done: r.done,
      sentForfeitSigs: r.sent_forfeit_sigs,
      movementId: r.movement_id,
    }));
    const movements = (await all("bark.v1.6")).map(dec)
      .filter((m) => m.subsystem?.kind === "refresh")
      .map((m) => ({ id: m.id, status: m.status, ins: m.input_vtxos.length, fee: m.offchain_fee }));
    const vtxos = (await all("bark.v1.2")).map(dec).map((v) => {
      const last = v.states[v.states.length - 1];
      return { sats: le(v.vtxo.slice(4, 20)), state: typeof last === "string" ? last : Object.keys(last)[0] };
    }).filter((v) => !/spent/i.test(v.state));
    db.close();
    const engineKey = Object.keys(localStorage).find((k) => k.startsWith("btc-wallet-refresh-engine:"));
    const engine = engineKey ? JSON.parse(localStorage[engineKey]) : null;
    return {
      rounds, movements, vtxos,
      batches: engine?.batches.map((b) => ({ ids: b.ids.length, sats: b.amountSats, roundId: b.roundId, released: b.released, dead: b.dead })) ?? [],
      log: engine?.log.filter((e) => e.kind !== "check").map((e) => `${e.kind}${e.note ? `(${e.note})` : ""}`) ?? [],
    };
  });
}

try {
  const w = await newWallet(browser, "W", { v2: true });
  const r = await newWallet(browser, "R");
  current = w.page;
  const barkLogs = [];
  w.page.on("console", (m) => {
    if (/round|deleg|dust|shrink|refresh/i.test(m.text())) barkLogs.push(`${m.type()}: ${m.text().slice(0, 400)}`);
  });
  await fundAndBoard(w.page, 200_000);
  const rAddr = await arkAddress(r.page);
  const wAddr = await arkAddress(w.page);
  step("W boarded 199 888 sats");

  // W pays R all but 65 sats: the 65-sat change is the sub-dust coin.
  await startSend(w.page, rAddr, 199_823);
  const pw = w.page.locator("input[type=password]").first();
  if (await pw.count()) await pw.fill(PASSWORD);
  await w.page.getByRole("button", { name: /Potvrdit a odeslat/ }).click();
  await waitForSendDone(w.page);
  await waitForBalance(w.page, /^(Spendrr )?65 sats /);
  step("W keeps 65 sats change");

  // R pays W the coin that will be refreshed.
  await startSend(r.page, wAddr, 9_198);
  await r.page.getByRole("button", { name: /Potvrdit a odeslat/ }).click();
  await waitForSendDone(r.page);
  await waitForBalance(w.page, /^(Spendrr )?9 263 sats /);
  step("W has 9 198 + 65 sats");
  console.log("coins before:", JSON.stringify((await barkDb(w.page)).vtxos));

  // Both coins under 250 blocks to expiry: the engine submits on its next tick.
  // No round is triggered, so the participation stays pending.
  await mine(200);
  const submitBy = Date.now() + 180_000;
  let s = await barkDb(w.page);
  while (Date.now() < submitBy && s.rounds.length === 0) {
    await w.page.waitForTimeout(3_000);
    s = await barkDb(w.page);
  }
  assert.ok(s.rounds.length > 0, "engine never submitted");
  step(`submitted: ${JSON.stringify(s.rounds)}`);

  // The payment takes the 9 198 coin (3 000 > 65).
  await startSend(w.page, rAddr, 3_000);
  await w.page.getByRole("button", { name: /Potvrdit a odeslat/ }).click();
  await waitForSendDone(w.page);
  step("W paid 3 000 sats with the refresh's coin");

  // Let bark sync (the engine's tick calls progressPendingRounds) and run rounds.
  for (let i = 0; i < 8; i++) {
    await w.page.waitForTimeout(25_000);
    await triggerRound().catch(() => {});
    await mine(1);
    s = await barkDb(w.page);
    step(`look ${i}: rounds=${JSON.stringify(s.rounds)} movements=${JSON.stringify(s.movements)} batches=${JSON.stringify(s.batches)}`);
  }
  console.log("coins after:", JSON.stringify(s.vtxos));
  console.log("engine log:", JSON.stringify(s.log));
  console.log("bark console:", JSON.stringify(barkLogs.slice(-30), null, 1));
  const stuck = s.rounds.find((x) => x.flow === "Redelegating");
  console.log(stuck ? "REPRODUCED: participation stuck in Redelegating" : "NOT REPRODUCED");
  failOnPageProblems();
} catch (e) {
  console.error("FAIL", e);
  if (current) await debugDump(current, "fail");
  process.exitCode = 1;
} finally {
  await browser.close();
}
