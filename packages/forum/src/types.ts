// Domain types for forum, mod and gov.claimAttestation documents. Hashes are lowercase hex in stored (display) order,
// identifiers base58, times milliseconds of Platform block time (Drive overwrites $createdAt on creation).
import { CLAIM_METHODS, type ClaimMethodId } from '@govhub/verify';

/** DashPay system contract (mainnet and testnet share the same id). */
export const DASHPAY_CONTRACT_ID = 'Bwr4WHCPz5rFVAD87RqTs3izo4zpzwsEdKPWUT1NS1C7';
export const DASHPAY_DISPLAY_NAME_MAX = 25;
export const DASHPAY_PUBLIC_MESSAGE_MAX = 140;
export const DASHPAY_AVATAR_URL_MAX = 2048;

/** Contract ids the data layer reads and writes. */
export interface ForumContracts {
  forum: string;
  mod: string;
  gov: string;
  /** DashPay system contract (`DASHPAY_CONTRACT_ID` by default). */
  dashpay?: string;
}
export type ContractKey = 'forum' | 'mod' | 'gov' | 'dashpay';

export const COMMENT_FMT = { plain: 0, markdown: 1 } as const;
/** `reaction.kind`: only comments are reacted to. The contract still allows other kinds; 2 was the proposal community vote, which the app removed (the only votes on a proposal are masternode votes). It is neither written nor read, and 2 must not be reused for anything else. */
export const REACTION_KIND = { comment: 1 } as const;
export const BLOCK_KIND = { identity: 1, document: 2 } as const;
/** `claim.method` / `claimAttestation.method` / the claim verifier's ranks (PLAN §6.3; lower = stronger): one table, owned by @govhub/verify. */
export const CLAIM_METHOD = CLAIM_METHODS;
export type ClaimMethod = ClaimMethodId;

/** Policy cap for `comment.body` in UTF-8 bytes (the field cap is 5,120 B; maxLength counts characters). */
export const COMMENT_MAX_BYTES = 5000;

export interface Comment {
  id: string;
  ownerId: string;
  govHash: string;
  parentId?: string;
  body: string;
  fmt: number;
  createdAt: number;
}

export interface Reaction {
  id: string;
  ownerId: string;
  /** hex of the 32 bytes of the target comment's id */
  target: string;
  kind: number;
  value: 1 | -1;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface DashPayProfileExtras {
  corePaymentAddress?: Uint8Array;
  platformPaymentAddress?: Uint8Array;
  shieldedAddress?: Uint8Array;
}

export interface Profile {
  id: string;
  ownerId: string;
  revision: number;
  displayName: string;
  about?: string;
  avatarUrl?: string;
  /** 32-byte SHA-256 of the avatar image bytes (DashPay `avatarHash`). */
  avatarHash?: Uint8Array;
  /** 8-byte dHash perceptual/semantic hash of the avatar image (DashPay `avatarFingerprint`). */
  avatarFingerprint?: Uint8Array;
  /** Primary DashPay profile vs legacy forum-contract fallback. */
  source?: 'dashpay' | 'forum';
  /** Preserved v3 DashPay payment addresses so profile edits never drop them. */
  extra?: DashPayProfileExtras;
}

export interface Claim {
  id: string;
  ownerId: string;
  govHash: string;
  method: number;
  sig: Uint8Array;
  createdAt: number;
}

export interface ClaimAttestation {
  id: string;
  ownerId: string;
  govHash: string;
  identityId: string;
  method: number;
  note?: string;
}

export interface ProposalPost {
  id: string;
  ownerId: string;
  revision: number;
  govHash: string;
  title: string;
  /** b0..b2: the deflated markdown split into ≤ 5,120-byte chunks */
  chunks: Uint8Array[];
  links?: string;
}

export interface Block {
  id: string;
  ownerId: string;
  target: string;
  kind: number;
  reason?: string;
  createdAt?: number;
}

export interface BlockSubs {
  id: string;
  revision: number;
  /** list-owner identity ids */
  lists: string[];
  defaultOff: boolean;
}
