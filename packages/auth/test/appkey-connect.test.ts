// A Dash wallet connection that grants the app key, end to end against a fake Platform: the wallet derives the key at the DIP path
// from its phrase, govhub verifies the grant and keeps the key in the session, and the deposit addresses it derives come back both
// when the same wallet connects again and when its recovery phrase signs in (Settings > Recover funds).
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { describe, expect, it } from 'vitest';
import { fromBase58 } from '../src/bytes.ts';
import { makeLoginRequest, sealPayload, sessionFromGrant, verifyCandidate, type AppConnectPort, type ChainKey } from '../src/appconnect/index.ts';
import { addressOf, appKeyTag, deriveAppKey, PAY_CONTRACTS, proposalDepositKey, proposalFeeFamily, SeedWallet, type DepositKeySource } from '../src/index.ts';

const FORUM = '4EcYtwedNjTm4iGmx47GkLX2uNkCUWS4tt1KHhgGkjR3';
const PAY = 'Hj6B9qRVHcVB97LZGEQvKm7zFsCP85cuSkEAssc1XWL7';
const ALICE = 'AsDve9GcVemmG7hRFkVMpX2UVQupcoFo7EAg33m8PcTA';
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const NOW = 1_794_850_000_000;
const DAY = 86_400_000;

/** The wallet side of one connect: a fresh session key, and the identity's (one, unique) app key derived from the phrase. */
async function connect(wallet: SeedWallet, opts: { sendAppKey?: boolean } = {}) {
  const login = makeLoginRequest({ contractId: FORUM, payContractId: PAY, network: 'mainnet', connectionId: new Uint8Array(16), now: NOW });
  expect(login.request.encBindings).toEqual([{ contractId: fromBase58(PAY), purpose: 1 }]);
  expect(login.request.appId).toEqual(fromBase58(PAY));
  const session = secp256k1.utils.randomSecretKey();
  const app = deriveAppKey(wallet, ALICE, PAY, 0);
  const keys: ChainKey[] = [
    { id: 9, type: 0, purpose: 0, securityLevel: 2, data: secp256k1.getPublicKey(session, true), disabled: false, bounds: { kind: 'singleContract', contractId: FORUM }, totalBudget: 10_000_000_000n, expiresAt: NOW + 90 * DAY },
    { id: 4, type: 0, purpose: 1, securityLevel: 3, data: app.publicKey, disabled: false, bounds: { kind: 'singleContract', contractId: PAY } },
  ];
  const port: AppConnectPort = {
    responses: async () => [],
    identityKeys: async () => ({ keys, blockTimeMs: NOW }),
    remainingBudgets: async () => new Map([[9, 9_000_000_000n]]),
    contractKeys: async (_id, contractId, purpose) => (contractId === PAY && purpose === 1 ? [keys[1]!] : []),
  };
  const slots = opts.sendAppKey === false ? [session] : [session, app.privateKey];
  const sealed = sealPayload({ appEphemeralPubKey: login.request.appEphemeralPubKey, ownerId: fromBase58(ALICE), slots });
  const v = await verifyCandidate({ request: login.request, appEphemeralPrivateKey: login.appEphemeralPrivateKey, candidate: { ownerId: ALICE, ...sealed }, port });
  if (!v.ok) throw new Error(`rejected: ${v.reason}`);
  return sessionFromGrant(v.grant, 'mainnet');
}

describe('paying a proposal fee from a Dash wallet connection (app key)', () => {
  it('the same wallet derives the same deposit address on every connect, and its phrase recovers it', async () => {
    const wallet = SeedWallet.fromPhrase(PHRASE, 'mainnet');
    const first = await connect(wallet);
    expect(first.source).toBe('wallet');
    expect(first.appKey?.contractId).toBe(PAY);
    const source: DepositKeySource = { kind: 'appkey', index: 7, identityId: ALICE, contractId: PAY, tag: appKeyTag(first.appKey!.publicKey) };
    const address = addressOf(proposalDepositKey(source, { appKey: first.appKey }, 'mainnet').publicKey, 'mainnet');
    first.end();
    expect(first.appKey!.privateKey.every((b) => b === 0)).toBe(true);

    // reconnecting: a new session key, the same app key, the same address
    const again = await connect(wallet);
    expect(addressOf(proposalDepositKey(source, { appKey: again.appKey }, 'mainnet').publicKey, 'mainnet')).toBe(address);

    // the recovery phrase signed in: it finishes the payment itself (it derives the same app key)
    expect(addressOf(proposalDepositKey(source, { wallet }, 'mainnet').publicKey, 'mainnet')).toBe(address);
    expect(() => proposalDepositKey(source, { wallet: SeedWallet.fromPhrase('legal winner thank year wave sausage worth useful legal winner thank yellow', 'mainnet') }, 'mainnet')).toThrow(/does not hold/);

    // the recovery phrase alone: Recover funds scans this address
    const prev = PAY_CONTRACTS.mainnet;
    PAY_CONTRACTS.mainnet = PAY;
    try {
      const lanes = proposalFeeFamily({ secret: { wallet }, network: 'mainnet', identities: [{ identityIndex: 0, identityId: ALICE }] });
      const appLanes = lanes.filter((l) => l.family === 'proposal-fee-appkey');
      const scanned = appLanes.flatMap((l) => Array.from({ length: 20 }, (_, i) => addressOf(l.derive(i).publicKey, 'mainnet')));
      expect(scanned).toContain(address);
      // the Recover tool finds an item's key again by family and label: every candidate key (rotations, earlier path) has its own
      expect(appLanes.length).toBe(3);
      expect(new Set(lanes.map((l) => `${l.family}|${l.label}`)).size).toBe(lanes.length);
      const earlier = deriveAppKey(wallet, ALICE, PAY, null);
      const viaEarlier = addressOf(proposalDepositKey({ kind: 'appkey', index: 2, identityId: ALICE, contractId: PAY, tag: appKeyTag(earlier.publicKey) }, { appKey: { contractId: PAY, ...earlier } }, 'mainnet').publicKey, 'mainnet');
      const lane = appLanes.find((l) => l.label.endsWith('earlier path)'))!;
      expect(addressOf(lane.derive(2).publicKey, 'mainnet')).toBe(viaEarlier);
      // two identities of one phrase never share a lane label, even with the same id prefix
      const two = proposalFeeFamily({ secret: { wallet }, network: 'mainnet', identities: [{ identityIndex: 0, identityId: ALICE }, { identityIndex: 1, identityId: `${ALICE.slice(0, 4)}${'1'.repeat(40)}` }] });
      expect(new Set(two.map((l) => `${l.family}|${l.label}`)).size).toBe(two.length);
    } finally {
      PAY_CONTRACTS.mainnet = prev;
    }
  });

  it('a wallet that leaves the app key out signs in without one (Dash Core only), and a deposit from another key says so', async () => {
    const wallet = SeedWallet.fromPhrase(PHRASE, 'mainnet');
    const s = await connect(wallet, { sendAppKey: false });
    expect(s.appKey).toBeUndefined();
    const source: DepositKeySource = { kind: 'appkey', index: 0, identityId: ALICE, contractId: PAY, tag: '00'.repeat(20) };
    expect(() => proposalDepositKey(source, { appKey: s.appKey }, 'mainnet')).toThrow(/connect that wallet again/);
    const other = await connect(wallet);
    expect(() => proposalDepositKey(source, { appKey: other.appKey }, 'mainnet')).toThrow(/another key of your Dash wallet/);
  });

  it('without a pay contract the request is unchanged: the forum is the app id and no encryption key is asked for', () => {
    const r = makeLoginRequest({ contractId: FORUM, network: 'mainnet', connectionId: new Uint8Array(16), now: NOW }).request;
    expect(r.appId).toEqual(fromBase58(FORUM));
    expect(r.encBindings).toEqual([]);
  });
});
