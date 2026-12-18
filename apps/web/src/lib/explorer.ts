import type { CoreNetwork } from '../data/types.ts';

const PLATFORM_EXPLORER: Record<CoreNetwork, string> = {
  mainnet: 'https://platform-explorer.com',
  testnet: 'https://testnet.platform-explorer.com',
};

/** The identity's page on Platform Explorer for the network it lives on. */
export const identityExplorerUrl = (network: CoreNetwork, identityId: string): string =>
  `${PLATFORM_EXPLORER[network]}/identity/${encodeURIComponent(identityId)}`;

/** The data contract's page on Platform Explorer. */
export const contractExplorerUrl = (network: CoreNetwork, contractId: string): string =>
  `${PLATFORM_EXPLORER[network]}/dataContract/${encodeURIComponent(contractId)}`;
