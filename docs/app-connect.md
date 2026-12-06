# Sign in with a Dash wallet (App Connect)

govhub can sign people in with the DashPay mobile wallet, using App Connect
([DIP pasta-app-connect](https://github.com/dashpay/dips/pull/181), response contract
`H8F9mP1BM55TE1ShsxPZHzhyinaMdY9bMmP85mkDhcJJ` from Platform protocol 14). It is **on by default on Mainnet**, with the mainnet
forum contract as the app identity, and off on Testnet and Dev.

## Turning it on or off

For everyone on a profile, set `enabled` in `apps/web/src/config/registry.ts` and deploy:

```ts
// PROFILES.mainnet
appConnect: { enabled: true, appId: MAINNET_FORUM.contractId },
```

For one browser tab without a deploy, open any page with `?appconnect=1` to turn it on or `?appconnect=0` to turn it off (for
example `https://gov.dashhq.org/?appconnect=0`). The choice lasts for that tab's session and wins over the profile's flag. Either
way it only works while the forum contract in Settings is the profile's own (`appId`); a key bound to it could not write to another
forum contract.

While it is off, the "Sign in with a Dash wallet" button stays disabled ("Coming soon"), and the App Connect code (a separate
chunk) is never fetched. Nothing needs provisioning: the forum contract and the response contract are already on mainnet.

## What the request asks for

`dashpay://connect?v=2&n=m&r=<base64url body>` (no return link), with:

| Field | Value |
| --- | --- |
| `appId` | the profile's forum contract (mainnet `4EcYtwedNjTm4iGmx47GkLX2uNkCUWS4tt1KHhgGkjR3`) |
| label | `govhub` |
| `AUTH_BINDING` | one: `singleContract(forum)` at HIGH, proposed budget 0.1 DASH (1e10 credits), proposed expiry 90 days |
| `CONNECTION_ID` | 16 random bytes per browser and network (localStorage `govhub.appconnect.connection.<network>`) |
| `CREATED_AT` | now |

No `IDENTITY_HINT`, no CRITICAL. Every forum document type requires HIGH, so the one key can write comments, reactions, posts,
profiles and block lists, and nothing else: no credit transfers, no other contract, no key changes.

### The app key (proposal payments)

Once govhub's **pay contract** is registered on a network (`PAY_CONTRACTS` in `packages/auth/src/appkey.ts`), the request changes:

| Field | Value |
| --- | --- |
| `appId` | the pay contract (`packages/contracts-v1/pay.json`, same owner as the forum contract, as the DIP's owner rule requires) |
| `ENC_BINDING` | one: the pay contract, purpose ENCRYPTION |

The pay contract has `requiresIdentityEncryptionBoundedKey = 0`: each identity has one ENCRYPTION key for it, and Platform keeps that
first key for good, so it never rotates (the setting cannot be changed after registration). The wallet derives that key from its phrase
at `m/9'/coin'/5'/7'/0'/identityId'/payContract'/1'/0'` (DIP-14 256-bit indexes), registers it on the first connect, and sends the
same key on every connect after that. govhub keeps it in the tab's memory with the session key (wiped on sign-out) and derives from it
the one-time fee deposit key `HMAC-SHA256(appKey, "govhub/proposal-collateral/appkey/v1" || identity || payContract || u32(index) || ctr)`,
index 0..19 as for the other sign-ins. The change has no default: the user pastes a receive address from their wallet, so nothing is
left at an address the app key derives.

So a wallet sign-in pays by QR code without signing out, and a payment to that address comes back whenever the same wallet connects
again, or when its recovery phrase is used (Settings > Recover funds derives the app key, rotations 0-1 and the earlier path without
the rotation level, for each identity of the phrase; each candidate has its own lane). A deposit's record keeps the app key's hash160,
so a different key says so instead of showing another address.

A wallet that cannot grant the key (an older wallet, or an identity without the credits to register it) refuses the whole request:
the DIP lets it grant nothing less. The sign-in screen then offers "Sign in without it", which asks again with the forum contract as
the app id and no `ENC_BINDING`; that session pays fees with Dash Core.

Recovery limits and risks:

- A wallet MAY leave the key out (the DIP lets it, for example when another wallet controls the identity). That session gets Dash Core
  only, and the QR choice says why.
- The key belongs to the contract, not to govhub, and it never rotates: anyone a user lets their wallet grant the pay contract's key to
  (for example a phishing page showing govhub's exact request) can derive these deposit keys and **spend** money sitting at them, such
  as a deposit that is short, abandoned, or not yet turned into the fee transaction. Wallets warn when an encryption binding names a
  contract the requesting app's owner does not own; this one is govhub's own, so the warning does not fire for a copied request.
- Recover funds with a phrase covers the identities discovery finds for it (DashPay's identity path, within its gap) and the signed-in
  identity; for another identity, sign in as it.
- Switching the app id to the pay contract (and back, with "Sign in without it") means a wallet does not retire the session keys of a
  grant under the other app id; those stop at their expiry.
- The recovery phrase derives the key the DIP's path gives. A wallet that sent a key from another path it derives keys on would need
  that wallet to recover.

## What the page does

1. Makes a fresh ephemeral secp256k1 key (memory only) and shows the request as a QR code and an "Open in DashPay" link.
2. Polls `loginKeyResponse` by `hash160(appEphPub)` with proved reads, `$ownerId` ascending: every 2 s for a minute, then every
   4 s, at once when the tab regains focus. It gives up after 10 minutes or more than 20 candidates.
3. Verifies each answer against every rule of the DIP's "App Processing of connect": it decrypts under the envelope (the AAD binds
   it to the request and the owner); every slot is an enabled key of `$ownerId` (by point for ECDSA_SECP256K1, by hash160 for
   ECDSA_HASH160); the key is bound to exactly the requested contract, at HIGH, with a budget and an expiry; nothing is MASTER,
   unbound, of another purpose or unrequested; the primary binding is granted; nothing expires within an hour of the latest block
   time and the budget has credits left. A key the page's node does not show yet is looked for again for 30 seconds.
4. Asks "Continue as <DPNS name or id>?" with the budget and the expiry, because anyone who sees a request can answer it. Several
   identities answering are listed to choose from; "Not me" drops one and ignores its later answers to the same code. Answers
   already shown stay on screen if the code then expires or gets flooded.
5. Signs in with the session key through the existing document writer. The key stays in the tab's memory; it is not shared with
   other tabs (they rebuild sessions through key sign-in, which refuses bound keys) and is wiped on sign-out. So a reload or a
   second tab asks the wallet again, and registers another key on the identity; the wallet may retire the previous one, since
   every tab of a browser sends the same `CONNECTION_ID`.

If the wallet revokes the key (or retires it for a newer one), Platform refuses whatever it signs next ("Identity key N is
disabled"); the document writer also refuses before broadcasting when its identity read shows the key disabled. Every write goes
through the wallet session's signer (`apps/web/src/session/authSession.ts`), which recognises that refusal by its shape
(`session/keyDisabled.ts`), logs the raw error to the console, signs the tab out (wiping the key) and shows one banner, "Your
wallet session has ended. Reconnect with App Connect to continue.", whose Reconnect button opens the App Connect sign-in again. No
session is restored at startup (the key lives in the tab's memory only), so there is nothing to check then.

A wallet session pays for and submits a proposal with Dash Core, or by QR code once its wallet grants the app key (above). It cannot
top up or add a passkey (each derives from or stores the signing key, which is temporary), request a masternode badge (it posts to the badge contract, so the token could never be posted), or open a saved
masternode keyring. Those views say why instead, and a write to any contract but the forum
is refused before it reaches Platform, so a misrouted write never spends the key's budget.

Fixture mode (`?fixtures=1&appconnect=1`) answers the request with a simulated wallet through the real verifier, for demos and the
end-to-end tests.

## Code

- `packages/auth/src/appconnect/`: request codec and URI, envelope, verifier, poller, the evo-sdk port, and govhub's request.
  Tests: `packages/auth/test/appconnect-*.test.ts`, including the DIP's vectors byte for byte.
- `apps/web/src/auth/WalletSignIn.tsx` (the lazy view) and `walletDemo.ts` (fixture mode's wallet).
- Flag: `appConnect` on each profile in `apps/web/src/config/registry.ts`, with `appConnectOverride` and `appConnectEnabled`.
- End to end: `apps/web/e2e/app-connect.spec.ts`; screenshots in `apps/web/screenshots/app-connect/`.
