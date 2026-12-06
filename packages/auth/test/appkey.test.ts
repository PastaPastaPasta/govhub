import { describe, expect, it } from 'vitest';
import { appKeyCandidates, appKeyChangeKey, appKeyDepositKey, appKeyPath, appKeyTag, bytesToHex, deriveAppKey, SeedWallet, toBase58 } from '../src/index.ts';

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const fill = (b: number) => new Uint8Array(32).fill(b);
const asc = Uint8Array.from({ length: 32 }, (_, i) => i);
const desc = Uint8Array.from({ length: 32 }, (_, i) => 0xff - i);
const pub = (k: { publicKey: Uint8Array }) => bytesToHex(k.publicKey);

describe('the app key (DIP pasta-app-connect key derivation vectors)', () => {
  const mainnet = SeedWallet.fromPhrase(PHRASE, 'mainnet');
  const testnet = SeedWallet.fromPhrase(PHRASE, 'testnet');

  it('reproduces every DIP-14 vector the wallets pin', () => {
    expect(pub(testnet.deriveDip14("m/9'/1'/5'/6'/0'", [fill(0x35), fill(0x6b)], []))).toBe('022c8b2e806244482374b1caf8306146dc03aad3b99a5954efd5e70a0eddd37a5d');
    expect(pub(mainnet.deriveDip14("m/9'/5'/5'/7'/0'", [fill(0x35), fill(0x6b)], [1, 0]))).toBe('031a882c119e2b1f8e0349b444d877afa2599efeef49a26930fd25518cb6e9d57a');
    expect(pub(mainnet.deriveDip14("m/9'/5'/5'/7'/0'", [fill(0x35), fill(0x6b)], [1, 1]))).toBe('03d0f6f0f48d968b9554d8e7fe467d7135bacf29d5c4994ca593bd10ebeed696f6');
    expect(pub(testnet.deriveDip14("m/9'/1'/5'/6'/0'", [asc, desc], []))).toBe('0278ad78c1a220924bf0e06e1111c61422efeace068f30efa825604b436970b230');
    expect(pub(mainnet.deriveDip14("m/9'/5'/5'/7'/0'", [asc, desc], [1, 0]))).toBe('02dfed57ddaaea8c0758e8da44513520038eb8d6b0b92109953c14d6ab1087259b');
    expect(pub(mainnet.deriveDip14("m/9'/5'/5'/7'/0'", [asc, desc], [2, 0]))).toBe('020bcde800f41ad1f924477a9502f111445224cc9ab70114ae4e5099ba02bdd034');
    expect(pub(mainnet.deriveDip14("m/9'/5'/5'/7'/0'", [asc, desc], [2, 1]))).toBe('021b97869c21933673076a938337c28848c8bf8094bbe6883e3a4acbf33c639072');
    // the earlier path without the rotation level
    expect(pub(mainnet.deriveDip14("m/9'/5'/5'/7'/0'", [fill(0x35), fill(0x6b)], [1]))).toBe('03e989de1b62f137231cc06659c810c17100becd1f5e23d5710faa7602769fe434');
  });

  it('deriveAppKey is the ENCRYPTION key of (identity, contract), and recovery tries every rotation and the earlier path', () => {
    const identity = toBase58(fill(0x35));
    const contract = toBase58(fill(0x6b));
    expect(pub(deriveAppKey(mainnet, identity, contract, 0))).toBe('031a882c119e2b1f8e0349b444d877afa2599efeef49a26930fd25518cb6e9d57a');
    expect(appKeyPath('mainnet', identity, contract, 0)).toBe(`m/9'/5'/5'/7'/0'/0x${'35'.repeat(32)}'/0x${'6b'.repeat(32)}'/1'/0'`);
    const all = appKeyCandidates(mainnet, identity, contract).map((k) => [k.rotation, pub(k)]);
    expect(all).toContainEqual([0, '031a882c119e2b1f8e0349b444d877afa2599efeef49a26930fd25518cb6e9d57a']);
    expect(all).toContainEqual([1, '03d0f6f0f48d968b9554d8e7fe467d7135bacf29d5c4994ca593bd10ebeed696f6']);
    expect(all).toContainEqual([null, '03e989de1b62f137231cc06659c810c17100becd1f5e23d5710faa7602769fe434']);
  });
});

describe('payment keys from the app key', () => {
  const app = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  const identity = toBase58(fill(0x11));
  const contract = toBase58(fill(0x22));

  it('are deterministic: the same wallet connection derives the same deposit and change addresses again', () => {
    expect(pub(appKeyDepositKey(app, identity, contract, 3))).toBe(pub(appKeyDepositKey(app.slice(), identity, contract, 3)));
    expect(pub(appKeyChangeKey(app, identity, contract))).toBe(pub(appKeyChangeKey(app.slice(), identity, contract)));
  });

  it('differ per index, identity, contract and use, and from the app key itself', () => {
    const seen = new Set([
      pub(appKeyDepositKey(app, identity, contract, 0)),
      pub(appKeyDepositKey(app, identity, contract, 1)),
      pub(appKeyDepositKey(app, toBase58(fill(0x12)), contract, 0)),
      pub(appKeyDepositKey(app, identity, toBase58(fill(0x23)), 0)),
      pub(appKeyChangeKey(app, identity, contract, 0)),
    ]);
    expect(seen.size).toBe(5);
    expect(appKeyTag(appKeyDepositKey(app, identity, contract, 0).publicKey)).toMatch(/^[0-9a-f]{40}$/);
  });

  it('refuse a wiped key', () => {
    expect(() => appKeyDepositKey(new Uint8Array(32), identity, contract, 0)).toThrow(/Connect your wallet again/);
  });
});
