# Architecture and invariants

For contributors and coding agents.
This file keeps only what must be true on every change.

## What this is

Non-custodial Bitcoin web wallet on the **Ark protocol** (mainnet, `ark.second.tech`) via the
`@secondts/bark` WASM SDK. React 19 + Vite, static assets + a Cloudflare Worker at `spendrr.app`.
UI copy and errors are **Czech**, keyword-style and short; no em dash character in copy or chat.

**This handles real mainnet funds.** Treat `src/lib/vault/vaultCrypto.ts`, `crypto.ts`, `walletSession.ts`,
`walletSpendPolicy.ts`, `walletWorkerImpl.ts`, `webauthn.ts`, seed handling and the send flow as
security-sensitive. `tests/` covers pure logic only. `npm run e2e` (manual, local regtest, see `e2e/README.md`) drives the real UI for board, send, exit, gifts, refresh, spend limits and restore; it is not part of CI.

## Commands

```bash
npm run dev      # Vite on :5173 (signet: npm run dev -- --mode signet)
npm run build    # typecheck:worker + tsc -b + vite build. Run before claiming anything compiles
npm run lint     # oxlint
npm run test     # vitest
```

The build must stay reproducible (no timestamps or machine values).

## Invariants (do not break)

**WASM bridge**
- Every `wallet.*` call goes through the worker's single FIFO queue (`walletWorkerImpl.ts`). Answered outside
  it, calling no wallet method: `chatKey`, `chatNsec`, `limits`, `receipts`, and `lockHalt` (a lock: no queued call starts, the
  reply waits only for a running call that must finish, `lockDrain.ts`). Do not add concurrency. Keep the `busyRef` style guards in `Dashboard.tsx` (coalescing and UI state, not crash guards).
- One hung call wedges the queue: `bark.ts` watchdog (two phases: queued vs running, `workerWatchdog.ts`)
  resets the worker and forces unlock. Do not remove without an equivalent recovery path. A queued payment that does
  not start within 60 s is withdrawn by the worker (`PAYMENT_NOT_STARTED`) before it runs, and a running payment
  always has a fixed 4 min watchdog ceiling regardless of shared overrides.
- Wrap UI wallet calls in `withTimeout`. A timeout is NOT a failure (the call may still complete): never
  turn it into a fallback that has side effects (see `src/lib/send/arkAddress.ts`, `newAddress()` burns a key index).
- Import runtime values from `@secondts/bark/web`, never the bare package.
- `refresh()` calls both `sync()` and `maintenance*()`; maintenance must not block first render.
- The wallet DB is keyed by name, not mnemonic. The stale-DB wipe retry happens only on the import path and
  only for "incorrect mnemonic"; it now quarantines a copy first (`quarantineWalletDbs`). Never widen it.
- One open wallet per browser profile (`walletTabLock.ts`, Web Lock).

**Seed and spend authority**
- The plaintext mnemonic lives only in the wallet worker (`prepareSession` then `openHeldWallet`). Sentinels
  live in `walletSession.ts` (importing runtime values from `walletWorkerImpl.ts` on the main thread pulls in
  the 7.7 MB SDK). Main-thread callers needing a yes/no use `verifyVaultPassword`; re-encrypt with `*VaultBytes`.
- `walletSpendPolicy.ts` is an ALLOWLIST. A new wallet method must be classified there (a test enumerates the
  interfaces). Sends at or above `PASSWORD_REQUIRED_THRESHOLD_SATS` need a `SpendAuth`; below it the rolling
  no-password cap applies, charged before the call and never refunded. Exit start/cancel/drain/broadcast always
  need auth. One exception: a wallet with no password takes the user's confirmation instead (`exitWithoutPassword`), only
  for these steps and never in a session opened with the password; its destination is tagged with the device key. `progressExits` args are sanitized in the worker.
- The confirm screen renders a frozen `SendPlan`; `send(plan)` uses exactly that. Do not re-derive inside `send()`.
- All user payments go only through `pay()` in `src/lib/send/pay.ts`.
- bark's IndexedDB (`btc-wallet-mainnet`) is input with the same trust as `postMessage`: the main thread shares the origin.
  Pending actions (`bark.v1.5`, `bark.v1.14`) are MAC-sealed in the worker (`recordSeal.ts`), including a check that each
  out-of-line primary key matches `pk`; never add a code path that makes unverified records readable to bark or lets the
  main thread disable verification, and re-check the store names and IndexedDB calls on an SDK bump
  (`node scripts/dev/record-seal-wasm-check.mjs`).
- Everything stored in the browser is listed with its owner in `src/lib/vault/storedKeys.ts`; a wallet reset removes what is marked "wallet" (a test fails on an unlisted key).
- Vault `iterations` is clamped; changing KDF/HKDF info strings or salts silently orphans data (vault, backup
  keys, write token). New derivation = new versioned info string plus migration.

**Network hardening**
- Worker guard (`wallet.worker.ts` bootstrap, `walletWorkerGuard.ts`) and `public/fetch-guard.js` install
  before any other code. Allowlist: Ark + esplora hosts, same-origin GET/HEAD under `/assets/` only. No
  same-origin write from the worker ever. The main thread is same-origin only, except a FIXED list of exact URLs on
  `data.spendrr.app`, GET only (the public price, fees, last block, charts, the registered-name hashes and the key names are signed with: `fetch-guard.js`, `src/lib/publicData.ts`);
  never widen that to a host or a prefix. One agreed exception: the tip page realm (`/tip*`, `/donate`) may GET
  `data.spendrr.app/paid/<64 hex>` (paid markers, `worker/lnPaid.ts`), decided once at load in `fetch-guard.js`;
  the wallet page never gets it. A request to a host someone else chose belongs in the lnurl worker, never in
  the wallet worker's allowlist. Derive the checked URL via `new Request(input, init).url`.
- The till (`pos.spendrr.app`, `pos/`) is a separate static Worker with its own guard and CSP and nothing of the wallet.
  The main Worker answers only the read paths in `worker/posHost.ts` on that host; never add a write there.
- CSP is per realm (`public/_headers`, `tests/cspRealms.test.ts`) and is the only network boundary the browser
  enforces; the JS guards are a second layer. A worker takes its policy from its OWN script's response, never from
  the page, and a worker script without the header is unrestricted. Page and everything under `/*`: same origin +
  the exact `data.spendrr.app` files of `fetch-guard.js`. Wallet worker: the Ark and esplora hosts and the only
  `'wasm-unsafe-eval'`. Lnurl worker: `https:`. Chat worker: exactly `ALL_CHAT_RELAYS`. Cloudflare sends two headers when two rules set one
  and the browser enforces both, so a worker rule detaches the one from `/*` (`! Content-Security-Policy`) and must
  sit BELOW it. A new worker bundle or off-origin host needs its rule; a `_headers` line is capped at 2000
  characters. CSP does not cover navigation, WebRTC or same-origin writes (`/api/backup/*`).
- LNURL (`src/lib/lnurl/`): the lnurl worker is seedless, one request long, and answers only "invoice for this
  destination and amount" and "send this signed login"; never add a request that fetches a given URL. The wallet
  worker pays the invoice and never talks to a recipient's or website's host.
- BIP 353 send (`src/lib/bip353/`, `worker/bip353.ts`): `/api/bip353` is untrusted transport, ALL DNSSEC validation
  is in the client against `ROOT_ANCHORS` (take values only from IANA root-anchors; keep both KSKs during a rollover).
  A record that fails validation never falls back to another destination (not to a Lightning address); only "no
  record" or "could not ask" may. Only the explicit `₿user@domain` form is resolved. Positive answers only (absence is
  not proven), no wildcard expansion, no SHA-1, and the Worker stays dumb (a miss is at most 36 DoH subrequests: 18 queries, each retried once on the fallback; limit 50).
- Chat photos (`src/lib/chat/photo*.ts`): parts of a JPEG in `KIND_PHOTO_PART` rumors (a part must fit the smallest relay cap measured, 32 KiB per wrap). A received image is decoded ONLY by `jpeg-js` (pure JS, size limits) and drawn from pixels; decoded in `photoDecode.worker.ts` with a deadline (`photoDecodeClient.ts`: terminated on timeout, never decoded on the main thread; its CSP rule and the `fetch-guard.js` allowlist entry are tested); a sender has a capped number of photos here (`photoQuotaFull`); never hand a stranger's bytes to the browser's native decoder (`<img>`, `createImageBitmap`, `Image`). `createImageBitmap` is fine on the user's own picked file (`photoEncode.ts`).
- Dependencies are pinned exactly, `.npmrc` has `ignore-scripts=true`; read diffs on bumps. An SDK bump means
  rebuilding the E2E server from the matching bark tag (`e2e/README.md`).
- bark locks an issued delegated round's inputs itself (checked lock): never leave a lock of ours on a
  submitted coin. A name proof (31 d) must outlive any push authorization a shard accepts (30 d), or a push
  one would pass as a fresh name proof (`worker/names.ts`, `PUSH_AUTH_MAX_LIFETIME_SECONDS`).

**Offline start (`public/sw.js`, `swBuild.ts`, `src/lib/offlineCache.ts`)**
- An older build never runs after a newer one touched the wallet: the worker drops its build when a navigation
  returns other HTML, and retires it when a page reports files it does not have (reported as the page starts, only
  to the controlling worker). Only a navigation answered with the build's own shell lifts a retirement, never a report.
  Navigations and the guard are fetched with `no-cache`: a restored tab would otherwise pass old HTML for the server's.
- A new worker never takes a usable build from under a running page: it downloads its own in `install` and waits until
  a page of its build runs or no page is left. It calls `skipWaiting` at once only when there is nothing to take away.
- Cache Storage is untrusted: every file is checked against the SHA-256 in `sw.js` on download and on read, and
  answered with the headers baked from `_headers` (headers set only in the dashboard do not reach it). A new file
  type in `dist/assets` needs `CONTENT_TYPES`. Turn it off with `OFFLINE_CACHE_ALLOWED = false`, never an older `sw.js`.

**Refresh engine, exit, backup**
- Refresh fee ceiling (`refreshFeeCeiling.ts`, applied in the wallet worker's fetch guard, so it also covers bark's own
  scheduling): 1 % of the inputs, never under 300 sats, no override. A fee table over it reaches bark as "rounds
  disabled" (no key is derived); a participation over it, or unreadable, is never sent. It reads the protobuf requests
  and bark's `bark.v1.2` store by hand: re-check both on an SDK bump. Recovery from seed rebuilds a participation
  without a submit request, so it is not covered (bark has its own 5 % cap there). A refused submit is retried by bark
  on every sync, one key each, so the table check must catch everything the request check would.
- Refresh engine thresholds were agreed with the maintainers: do not change one without asking
  (`src/lib/refreshEngine/`). Locks, submit and completion semantics are in the full notes.
- Exit: one model (`exitModel.ts`), locks via `exitLocks.ts`, coins in pending rounds stay out of a new exit,
  claim needs the destination tag. An exit that is still partly off-chain at VTXO expiry loses the coin.
- Cloud backup: one `/api/backup/put` (local decrypt-verify, R2 checksum, etag CAS). The tmp/commit endpoints stay
  server-side for clients on an old bundle; both write one object under one version CAS. sha256 of the UNCOMPRESSED JSON,
  write token, serialized uploads. A failed restore latches uploads off; `liftConflictLatchIfCovered` lifts it (also for failed
  restores) only when nothing on the server is missing locally (a not-yet-run scheduled refresh does not count:
  bark replaces it by itself). Test with realistic data volume.
- Headline balance is `headlineSats` (`spendableSats + pendingInRoundSats`, one balance read, so a refresh round does not make it drop). Sending uses `spendableSats` alone. bark 0.8 fields are disjoint (0.7 overlapped, never sum on 0.7). `needsRefreshSats` is a line of the home status, not in the headline; expired coins stay exitable (ExitSheet gets spendable + needsRefresh).
- Home notices go through `src/lib/home/homeStatus.ts` (one ordered list, one line of fixed height), never as another
  stacked card. An exit in trouble stays first; on-chain money of a running exit is never offered for boarding there.

**Worker**
- A new Worker route also goes into the WAF rule `unknown-worker-paths` (`docs/waf/`, checked by
  `tests/wafAllowlist.test.ts`); the owner pastes the expression into the dashboard before the ship.
- Limiters: per-IP keys go through `bumpRateLimitKey` (IPv6 /64); abuse-sensitive per-source counters use
  `guardPrefix` (IPv6 /48). New-wallet daily caps have a per-source share (`allowNewUnderCaps`). Read bodies
  with `readBodyCapped`; spend the limiter before reading a large body. Every uncaught exception is a 503.
- No log line of the Worker or the relay points at a person: an id goes through `logTag`, an error through `errText`
  (`worker/log.ts`), and `tests/logLines.test.ts` fails on any other value. Requests are not recorded
  (`invocation_logs = false`); watch them live with `wrangler tail`. A daily counter knows a network only by
  `dailySourceTag` (keyed, another key every day, derived from `CHAT_PUSH_SEAL_KEY`). The times on a @name record are
  to the week and written only by `putRecord`.
- Mailbox authorizations are proven by `probeMailboxAuthorization` (status header, not the body). Name writes
  use `proveNameMailbox` (fresh, one-time); `mine` does not count against the KV-backed daily write cap.
- @handles: owner = mailbox key. Reserved names are decided by the registry, not the HTTP handler.
- Avatar (`src/lib/names/avatarAnimals.ts`, v5): the picture of an address must not change. Any other drawing, colour or
  list of animals needs a new `SEED_PREFIX`, `AVATAR_PUBLIC_ENGINE` and `?v=` of the PNG URL. `worker/avatarPng.ts` is a
  second renderer and keeps v3 and v4: their URLs are cached as immutable. The suggested name reads off the same seed.
- Profile photos (`worker/profilePhoto.ts`, beta): belong to a @handle's owner, never to an address (anyone can
  point a name at any address). Dropped on release, takeover and admin removal. Viewing goes past the Worker:
  `photos.spendrr.app` serves them, the only third-host `img-src`. A photo replaces the drawn avatar,
  also when paying, so it is no check of the address: the address row and the changed-address warning are.
- Payment push relay (`relay/`, `worker/pushRelay.ts`, docs/payment-push-relay.md): the VPS relay only pokes
  (signed `/api/push/hook`); the shard DO reads the mailbox and sends the push, one check per mailbox at a time.
  Never let the relay send pushes or hold push subscriptions. Shards sweep every 15 min, relay up or down (a 1-minute
  fallback made a relay outage cost the whole DO budget); a relay outage alerts via `RELAY_HEALTHCHECK_PING_URL`.
  `worker/mailboxProto.ts` is shared with the relay: no imports.
- Payer names (`payerNotes.ts`, `chat/payerNote.ts`): who paid a @name travels between the two wallets only. Never let
  either side ask our server anything because of a payment: the name comes signed by the registry
  (`nameCert.ts`, lifetime at most `NAME_QUARANTINE_MS`) and is checked on the device. Envelopes use their own
  connections to relays outside `CHAT_RELAYS`, under a label from the spent coin (`wallet/coinSecret.ts`, whose parser
  follows bark's VTXO encoding: run `scripts/dev/coin-secret-wasm-check.mjs` on an SDK bump).
- Chat push (`worker/chatPush.ts`, docs/chat-push-design.md) stores nothing: per-contact tokens sealed with
  `CHAT_PUSH_SEAL_KEY`, revoked only by the recipient rotating its push subscription. Changing that key or
  `TOKEN_AAD` invalidates every token handed out. `public/sw-chat.js` mirrors `src/lib/chat/pushFormat.ts`.
- Lightning address: callback order is syntax, amount, comment, limiter, cached lookup, registry target, ledger
  precheck, node. Payment hash and amount come from the invoice itself; the ledger keeps only an HMAC of the
  payer's /48 network.
- Lightning receipts (payer's message, amount, time) are sealed to the owner when the invoice is issued
  (`src/lib/names/receiptSeal.ts`, key from the seed in `receiptKey.ts`, secret only in the wallet worker) and deleted
  after `RECEIPT_DAYS`; an invoice is answered for a day after it was paid or ran out. Never store a payer's words
  readable for an owner whose key is known. Records without `v` are older: nothing deletes or seals them. The app
  fetches messages by itself, one request per payment (`lnComments.ts`), never one per opening, and at a random time
  after it (`LN_QUIET_MIN_MS`, `LN_QUIET_MAX_MS`): never add a request to our server that a new payment sets off at once.
- A Lightning payer's name (LUD-18, `LN_PAYER_NAMES`, `parsePayerData`) is their own words: only ever inside that
  envelope, dropped when there is no key to seal to, never a title, an avatar, a contact or a pay target, and always
  "not verified" in the detail. The app shows it only for a sure pair (`surePairs`): better no name than a wrong one.

## Conventions

- Verify visual changes in the browser before a mainnet deploy; the desktop pane is not touch verification.
- Do not trade the design for performance; diagnose with a trace instead.
- Everything public is English: PR titles and bodies, commit messages, branch names, code comments. Czech belongs only in the app's own UI copy. A Czech UI string may be quoted in a description when it is the thing being named, but never in a title, and the sentence around it stays English.
- A release plan is one file, `docs/release-<codename>.md`, and only the version on `main` counts: no copies in notes or uncommitted files. Status lives only in its table; the items below hold the spec and a checklist. Edit it only in a docs-only PR, never inside a feature PR, so the plan has one version in flight.
- Comments explain invariants and non-obvious why, not history. Do not add "used to" narratives; keep incident
  history out of comments.
- Give calibrated confidence before a mainnet deploy: say what is actually verified.
