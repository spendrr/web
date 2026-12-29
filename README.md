# Spendrr

A Bitcoin wallet for people who don't want to learn how Bitcoin works.
Self-custodial, no account, no jargon. Payments over Lightning and Ark take seconds.
Runs in the browser and installs as an app.

**[Open the wallet](https://spendrr.app)** · **[What is it?](https://spendrr.app/learn/en)** ·
**[Changelog](https://github.com/spendrr/web/blob/main/CHANGELOG.md)** · **[Status](https://spendrr.app/status)**

[![Deploy watch](https://github.com/spendrr/web/actions/workflows/deploy-watch.yml/badge.svg)](https://github.com/spendrr/web/actions/workflows/deploy-watch.yml)

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/learn-img/en/home-dark.webp">
    <img src="public/learn-img/en/home-light.webp" width="240" alt="Home screen">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/learn-img/en/send-dark.webp">
    <img src="public/learn-img/en/send-light.webp" width="240" alt="Sending a payment">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/learn-img/en/receive-dark.webp">
    <img src="public/learn-img/en/receive-light.webp" width="240" alt="Receiving a payment">
  </picture>
</p>

> [!WARNING]
> Real money on Bitcoin mainnet. No independent security audit yet. Keep only what you can afford to
> lose, and keep your seed phrase backed up.

## What it does

**Paying**

- **Send to anything.** Paste or scan, and the wallet works out the rest: @name, Lightning address, Lightning
  invoice or offer, LNURL, Ark address, on-chain address.
- **Confirmation and limits.** You see the recipient, the amount and the fee before you send. Larger amounts ask for
  the password again. In Settings you can change that amount, set a daily limit, or turn on quick pay, which
  sends small payments without the confirmation.
- **Bitcoin addresses that look like email (BIP 353).** Pay `₿alice@example.com`. The record comes from DNS and
  is checked on your device. Sending only.
- **Gift links.** Send bitcoin as a link, also to someone without a wallet. Unclaimed gifts can be taken back and
  return on their own after 7 days, once you open the wallet.
- **Tap to pay** (beta). Tap two phones together to pay.

**Getting paid**

- **@names.** Pick a name and people pay `@alice` instead of an address. It comes with a public page at
  `spendrr.app/@alice` and, if you turn it on, a Lightning address `alice@spendrr.app` that works with the
  wallet closed.
- **Notifications** of incoming payments, even with the app closed.
- **Point of sale.** A till for a tablet or computer at [pos.spendrr.app](https://pos.spendrr.app), with a price
  list. It holds no wallet and pays into your Lightning address.

**Keeping it safe**

- **Encrypted cloud backup** of the wallet's state, on top of the seed phrase. The server only ever sees ciphertext.
- **Emergency exit.** Move funds to a regular Bitcoin address without the Ark server's cooperation.
- **Automatic coin refresh** while the wallet is open, so Ark coins don't expire unnoticed.
- Password, fingerprint or Face ID unlock, auto-lock, shake to hide the balance.

**Also**

- **Messages.** Encrypted chat over Nostr that can carry a payment. Sending photos is in beta.
- **Sign in with Lightning** on sites that support LNURL-auth.
- Opens offline (payments need a connection), light and dark themes, Czech and English.

Features marked beta are off until you turn on "Try the beta version" in Settings. Tap to pay then has its own
switch there.

## What to know before you use it

- **No independent security audit.** It is a new project handling real money.
- **The seed phrase is what restores your keys.** Write the 12 words down. If you lose them and the device,
  nobody can give the money back.
- **Open the wallet now and then.** Ark coins expire, and Spendrr renews them while it is open. If notifications are
  on, you get a reminder. Once a coin has expired, the Ark server can take it.
- **The emergency exit is slow and costs on-chain fees.** It takes hours to days with the app open, and you need
  some regular bitcoin to pay the fees. A coin whose exit isn't finished when it expires can be lost.
- **You rely on the Ark server for everyday payments.** It is `ark.second.tech`, run by
  [Second](https://second.tech). If it is down, you can't pay until it is back or you exit.
- **The first load is large.** The WASM SDK is about 8.7 MB, 4.6 MB compressed.

## Security

You shouldn't trust a wallet blindly. Here is what you can check.

**Your keys stay with you.** The seed phrase is generated and stored on your device, encrypted with your password
(PBKDF2-SHA256, 600k iterations, AES-GCM). While the wallet is open, the decrypted seed is held in a dedicated Web
Worker. The page itself handles it only when you create, restore or show it, change the password, or turn on
fingerprint unlock. Spendrr's server never receives it.

You can skip the password. The seed is then encrypted with a key kept in the same browser, which protects much
less, so set a password before you keep more than small change there.

**Network access is restricted.** The page and the wallet worker each run behind an allowlist
([`fetch-guard.js`](public/fetch-guard.js), [`walletWorkerGuard.ts`](src/lib/wallet/walletWorkerGuard.ts)) and a
Content Security Policy ([`_headers`](public/_headers)) that blocks third-party scripts. This makes it harder for a
malicious dependency to send your keys away. It is not a guarantee: code running in the page could see the
password as you type it.

**Spending rules are an allowlist.** Every wallet operation is classified in
[`walletSpendPolicy.ts`](src/lib/wallet/walletSpendPolicy.ts), and one that isn't is refused. A payment at or above
your limit (250,000 sats by default) needs the password. Smaller ones share a 24-hour budget of the same size. An
emergency exit always needs the password, or a confirmation if the wallet has none.

**Names from DNS are verified on your device.** For `₿user@domain` our server only carries the DNSSEC proof. The
chain from the DNS root to the payment record is checked in your browser ([`src/lib/bip353/`](src/lib/bip353/)). A
record that fails the check stops the payment. It never falls back to another destination.

**You can check that the site runs this code.** The build is reproducible: rebuild a tagged release and compare
every file spendrr.app serves with yours, byte for byte. The steps are in [VERIFY.md](VERIFY.md). A public workflow
([`deploy-watch`](.github/workflows/deploy-watch.yml)) does the same every hour, and a failed run is the alert.
This covers the app itself, not the Cloudflare Worker that serves it.

### Report a vulnerability

Don't open a public issue. Use
[GitHub's private vulnerability reporting](../../security/advisories/new). Scope and what to expect are in
[SECURITY.md](SECURITY.md).

## Privacy

No account, no ads, no tracking scripts. That doesn't make payments invisible:

- The Ark server sees the payments that go through it, and your IP address.
- When you pay a Lightning address or LNURL, the recipient's service sees your IP address.
- An @name is public. Anyone can look up its Ark address.
- A Lightning address `alice@spendrr.app` is served by our Lightning node. It can't spend from your wallet, but it
  sees the amounts and times of those payments, and the payer relies on it to issue the right invoice.
- Messages go through public Nostr relays. They can't read them, but they see your IP address.
- When you pay an @name and have one yourself, your wallet tells the recipient who paid, encrypted, through the
  same kind of relays. You can turn it off in Settings.

What our server stores and for how long is in the [privacy policy](https://spendrr.app/privacy/en).

## Run it locally

Needs Node.js 26, the version CI builds with.

```bash
npm ci
npm run dev -- --mode signet   # https://localhost:5173 on signet, test coins only
npm run dev                    # mainnet: real money
```

The dev server uses a local HTTPS certificate made by [mkcert](https://github.com/FiloSottile/mkcert), so the first
run may ask for your system password. On signet the parts that need our server (@names, notifications, cloud
backup) are off.

```bash
npm run build   # typecheck + production build
npm run lint
npm run test    # unit tests
npm run e2e     # end-to-end against a local regtest Ark server, needs the setup in e2e/README.md
```

**How the code is organized**

| Path | What's there |
|---|---|
| `src/components` | Screens and sheets (React) |
| `src/lib/wallet` | The WASM bridge, the wallet worker, the spend policy |
| `src/lib/vault` | Seed encryption, password, fingerprint and Face ID unlock |
| `src/lib/send` | Recognizing and checking payment destinations |
| `src/lib/exit`, `backup`, `gift`, `names`, `chat`, `lnurl`, ... | One folder per feature |
| `src/pos`, `src/tip` | The till and the tip page, built without the wallet |
| `worker` | Cloudflare Worker: notifications, @names, Lightning address, backup storage, public price data |
| `relay` | Small server that tells the Worker about incoming payments |
| `status` | The checks behind the status page |
| `tests`, `e2e` | Unit tests and regtest end-to-end tests |

It is React 19 and Vite, with the [Ark protocol](https://second.tech) through the
[`@secondts/bark`](https://www.npmjs.com/package/@secondts/bark) WASM SDK. The rules every change has to keep are in
[ARCHITECTURE.md](ARCHITECTURE.md).

## Running your own copy

Self-hosting isn't packaged yet. The app is a static build that talks to the Ark server directly.
The extras (notifications, @names, Lightning address, cloud backup, price data) come from the Worker
in `worker/`, and [`wrangler.toml`](wrangler.toml) is the production config for spendrr.app. To run your
own, point its routes and bindings at your own Cloudflare account, and change the hosts that are fixed in the
code, such as those in `public/_headers` and `public/fetch-guard.js`. The KV namespace ids in the file are
placeholders, and every secret the Worker reads is set with `wrangler secret put`, never stored in the repo.

A public copy must not be called Spendrr or use its logo (see [TRADEMARKS.md](TRADEMARKS.md)).

## Contributing

Issues are welcome: bug reports, questions, and notes from reading the code. Pull requests are not
accepted for now, because this repository is exported from the maintainers' tree with each release and a merged PR
would not keep its author. Say what you found and the fix goes into a later release.

## License

Copyright (c) 2026 The Spendrr developers.

[AGPL-3.0-only](LICENSE). If you run a modified version as a service, you must offer its source to your
users. The Spendrr name and logo are not covered by the license.
Third-party notices: [`/third-party-licenses.txt`](https://spendrr.app/third-party-licenses.txt).
