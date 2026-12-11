import { describe, expect, it } from 'vitest';
import { identityExplorerUrl } from './explorer.ts';

describe('identityExplorerUrl', () => {
  const id = '3Yos9bTgS21oDhEqc99f5Eyvq1axrvznkTLAjhiAXCat';
  it('links each network to its own explorer', () => {
    expect(identityExplorerUrl('mainnet', id)).toBe(`https://platform-explorer.com/identity/${id}`);
    expect(identityExplorerUrl('testnet', id)).toBe(`https://testnet.platform-explorer.com/identity/${id}`);
  });
});
