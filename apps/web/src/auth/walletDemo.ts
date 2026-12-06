// Fixture mode's stand-in for a wallet and for Platform: it answers a sign-in request the way a wallet does (a new key bound to the
// forum contract, and the identity's app key when asked, sealed to the request) and serves that key back as the identity's, so the real verifier and the real views run
// with no network. Nothing here reaches Platform or holds a real identity's key.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, identifierBytes, KeyPurpose, KeyType, SecurityLevel, toBase58, wipe } from '@govhub/auth';
import { compareIds, LOGIN_BUDGET_CREDITS, LOGIN_LIFETIME_MS, requestHash, sealPayload, type AppConnectPort, type Candidate, type ChainKey, type ConnectRequest } from '@govhub/auth/appconnect';

export interface DemoWallet {
  port: AppConnectPort;
  /** Answers `request` as `identityId` with a key that verifies. */
  approve(request: ConnectRequest, identityId: string): void;
  /** Like approve, but leaves the app key out (a wallet may, e.g. when another wallet controls the identity). */
  approveWithoutAppKey(request: ConnectRequest, identityId: string): void;
  /** Answers `request` as `identityId` with a key bound to another contract, which the verifier refuses. */
  answerBadly(request: ConnectRequest, identityId: string): void;
}

/** Fixture mode's pay contract: the app id and the app key's bound when a demo sign-in asks for an app key. */
export const DEMO_PAY_CONTRACT = toBase58(new Uint8Array(32).fill(7));
/** A demo identity's app key: the same on every connect, as a real wallet derives it from its phrase. */
const demoAppKey = (identityId: string) => hmac(sha256, new TextEncoder().encode('govhub/demo/appkey'), identifierBytes(identityId));
const keys = new Map<string, ChainKey[]>();

export function demoWallet(): DemoWallet {
  const answers = new Map<string, Candidate[]>();
  const answer = (request: ConnectRequest, identityId: string, contractId: string, withAppKey = true) => {
    const b = request.authBindings[0]!;
    const priv = secp256k1.utils.randomSecretKey();
    const list = keys.get(identityId) ?? [];
    const enc = withAppKey ? request.encBindings[0] : undefined;
    const app = enc ? demoAppKey(identityId) : null;
    if (enc && app && !list.some((k) => k.purpose === KeyPurpose.ENCRYPTION)) {
      list.push({ id: 100, type: KeyType.ECDSA_SECP256K1, purpose: KeyPurpose.ENCRYPTION, securityLevel: SecurityLevel.MEDIUM, data: secp256k1.getPublicKey(app, true), disabled: false, bounds: { kind: 'singleContract', contractId: toBase58(enc.contractId) } });
    }
    list.push({
      id: list.length + 1,
      type: KeyType.ECDSA_SECP256K1,
      purpose: KeyPurpose.AUTHENTICATION,
      securityLevel: SecurityLevel.HIGH,
      data: secp256k1.getPublicKey(priv, true),
      disabled: false,
      bounds: { kind: 'singleContract', contractId },
      totalBudget: b.totalBudget ?? LOGIN_BUDGET_CREDITS,
      expiresAt: b.expiresAt ?? Date.now() + LOGIN_LIFETIME_MS,
    });
    keys.set(identityId, list);
    const sealed = sealPayload({ appEphemeralPubKey: request.appEphemeralPubKey, ownerId: identifierBytes(identityId), slots: app ? [priv, app] : [priv] });
    wipe(priv);
    if (app) wipe(app);
    const h = bytesToHex(requestHash(request));
    answers.set(h, [...(answers.get(h) ?? []).filter((c) => c.ownerId !== identityId), { ownerId: identityId, ...sealed }]);
  };
  return {
    port: {
      async responses(hash, o) {
        const all = answers.get(bytesToHex(hash)) ?? [];
        const after = all.filter((c) => (o.hint ? c.ownerId === o.hint : !o.startAfter || compareIds(c.ownerId, o.startAfter) > 0));
        return after.sort((a, b) => compareIds(a.ownerId, b.ownerId)).slice(0, o.limit);
      },
      async identityKeys(id) {
        const k = keys.get(id);
        return k ? { keys: k, blockTimeMs: Date.now() } : null;
      },
      async remainingBudgets(id, keyIds) {
        const k = keys.get(id) ?? [];
        return new Map(k.filter((x) => keyIds.includes(x.id) && x.totalBudget !== undefined).map((x) => [x.id, x.totalBudget!]));
      },
      async contractKeys(id, contractId, purpose) {
        return (keys.get(id) ?? []).filter((k) => k.purpose === purpose && typeof k.bounds === 'object' && k.bounds.kind === 'singleContract' && k.bounds.contractId === contractId);
      },
    },
    approve: (request, identityId) => answer(request, identityId, toBase58(request.authBindings[0]!.id)),
    approveWithoutAppKey: (request, identityId) => answer(request, identityId, toBase58(request.authBindings[0]!.id), false),
    // the all-zero id stands in for "some other contract"
    answerBadly: (request, identityId) => answer(request, identityId, '11111111111111111111111111111111'),
  };
}
