// The app key: the ENCRYPTION key a Dash wallet grants govhub through App Connect for govhub's pay contract (DIP pasta-app-connect,
// "Encryption Keys"). The wallet derives it from the recovery phrase at
//
//   m / 9' / coin' / 5' / 7' / 0' / identityId' / contractId' / 1' / rotation'      (identityId', contractId': DIP-14 256-bit)
//
// so every reconnect of the same wallet returns the same key, and the phrase alone derives it again. govhub derives the one-time
// proposal fee deposit keys and the change address from it, so they come back whenever that wallet connects again, or when the phrase
// is used to sign in (recovery). The pay contract requires a unique key (requiresIdentityEncryptionBoundedKey = 0), so Platform keeps
// the first one for good and it never rotates.
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, concatBytes, hash160, identifierBytes, u32be, wipe } from './bytes.ts';
import { coinType, isValidPrivateKey, publicKeyOf, type Network } from './keys.ts';
import type { DerivedKey, SeedWallet } from './seed.ts';

/**
 * govhub's pay contract per network (packages/contracts-v1/pay.json, requiresIdentityEncryptionBoundedKey = 0, same owner as the forum
 * contract): App Connect's app id and the contract the app key is bound to. Absent: not registered there, so wallet sign-ins get no app
 * key and pay with Dash Core.
 */
export const PAY_CONTRACTS: Partial<Record<Network, string>> = {};

/** KeyPurpose.ENCRYPTION: what govhub asks for (ENC_BINDING purpose 1). */
export const APP_KEY_PURPOSE = 1;
/** Rotations a recovery tries (the pay contract allows none; a wallet that registered one anyway is still found). */
export const APP_KEY_ROTATIONS = 2;

export interface AppKey {
  /** The pay contract the key is bound to. */
  contractId: string;
  privateKey: Uint8Array;
  publicKey: Uint8Array;
}

const N = secp256k1.Point.CURVE().n;
const toBig = (b: Uint8Array) => BigInt(`0x${bytesToHex(b) || '0'}`);
const be256 = (x: bigint) => {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--, x >>= 8n) out[i] = Number(x & 0xffn);
  return out;
};

/** DIP-14 hardened child at a 256-bit index: I = HMAC-SHA512(c, 0x00 ‖ k ‖ ser256(i)), k' = IL + k mod n, c' = IR. */
export function dip14HardenedChild(node: { privateKey: Uint8Array; chainCode: Uint8Array }, index: Uint8Array): { privateKey: Uint8Array; chainCode: Uint8Array } {
  if (index.length !== 32) throw new Error('a 256-bit index needs 32 bytes');
  const data = concatBytes(Uint8Array.of(0), node.privateKey, index);
  const I = hmac(sha512, node.chainCode, data);
  try {
    const il = toBig(I.subarray(0, 32));
    const k = (il + toBig(node.privateKey)) % N;
    if (il >= N || k === 0n) throw new Error('invalid DIP-14 child (try the next index)');
    return { privateKey: be256(k), chainCode: I.slice(32) };
  } finally {
    wipe(data, I);
  }
}

/** The DIP-13 application encryption key path, for labels (`rotation` null: the earlier testnet/devnet path without that level). */
export function appKeyPath(network: Network, identityId: string, contractId: string, rotation: number | null, purpose = APP_KEY_PURPOSE): string {
  const id = (s: string) => `0x${bytesToHex(identifierBytes(s))}'`;
  return `m/9'/${coinType(network)}'/5'/7'/0'/${id(identityId)}/${id(contractId)}/${purpose}'${rotation === null ? '' : `/${rotation}'`}`;
}

/** The app key the wallet holding `wallet`'s phrase grants for (identity, contract), at `rotation` (null: the path without it). */
export function deriveAppKey(wallet: SeedWallet, identityId: string, contractId: string, rotation: number | null, purpose = APP_KEY_PURPOSE): DerivedKey {
  return wallet.deriveDip14(`m/9'/${coinType(wallet.network)}'/5'/7'/0'`, [identifierBytes(identityId), identifierBytes(contractId)], rotation === null ? [purpose] : [purpose, rotation]);
}

/** Every key a phrase could have been granted as the app key: rotations 0.. and the earlier path. The caller wipes them. */
export function appKeyCandidates(wallet: SeedWallet, identityId: string, contractId: string): Array<DerivedKey & { rotation: number | null }> {
  const out: Array<DerivedKey & { rotation: number | null }> = [];
  for (let r = 0; r < APP_KEY_ROTATIONS; r++) out.push({ ...deriveAppKey(wallet, identityId, contractId, r), rotation: r });
  out.push({ ...deriveAppKey(wallet, identityId, contractId, null), rotation: null });
  return out;
}

/** Public identity of an app key, kept in a deposit's record so a later sign-in can tell whether it holds the same key. */
export const appKeyTag = (publicKey: Uint8Array): string => bytesToHex(hash160(publicKey));

const label = (what: string) => new TextEncoder().encode(`govhub/proposal-${what}/appkey/v1`);

function hmacKey(appKey: Uint8Array, what: string, identityId: string, contractId: string, index: number): DerivedKey {
  if (!isValidPrivateKey(appKey)) throw new Error('The Dash wallet connection is not available any more. Connect your wallet again.');
  if (!Number.isInteger(index) || index < 0 || index > 0xffffffff) throw new RangeError(`invalid index ${index}`);
  for (let ctr = 0; ctr < 256; ctr++) {
    const k = hmac(sha256, appKey, concatBytes(label(what), identifierBytes(identityId), identifierBytes(contractId), u32be(index), Uint8Array.of(ctr)));
    if (isValidPrivateKey(k)) return { privateKey: k, publicKey: publicKeyOf(k) };
    wipe(k);
  }
  throw new Error('no valid key');
}

/** The one-time proposal fee deposit key at `index`: HMAC-SHA256(appKey, "govhub/proposal-collateral/appkey/v1" ‖ identity ‖ contract ‖ u32(index) ‖ ctr). */
export const appKeyDepositKey = (appKey: Uint8Array, identityId: string, contractId: string, index: number): DerivedKey =>
  hmacKey(appKey, 'collateral', identityId, contractId, index);

/** Where what is left after the fee goes unless the user enters an address: HMAC-SHA256(appKey, "govhub/proposal-change/appkey/v1" ‖ …). */
export const appKeyChangeKey = (appKey: Uint8Array, identityId: string, contractId: string, index = 0): DerivedKey =>
  hmacKey(appKey, 'change', identityId, contractId, index);
