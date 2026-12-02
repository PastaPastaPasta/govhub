// Write operations as plain data. A signer (apps/web `Session.signAndBroadcastDocument`) turns a DocumentOp into a
// signed state transition; nothing here touches the network or keys. Builders validate what consensus would
// reject (and what consensus would accept but the UI must not: comment bodies over 5,000 UTF-8 bytes).
import {
  BLOCK_KIND,
  CLAIM_METHOD,
  COMMENT_FMT,
  COMMENT_MAX_BYTES,
  DASHPAY_AVATAR_URL_MAX,
  DASHPAY_CONTRACT_ID,
  DASHPAY_DISPLAY_NAME_MAX,
  DASHPAY_PUBLIC_MESSAGE_MAX,
  REACTION_KIND,
  type ContractKey,
  type DashPayProfileExtras,
  type ForumContracts,
  type ProposalPost,
  type Reaction,
} from './types.ts';
import { hexToBytes, idToBytes, isHash64, isIdentifier } from './encoding.ts';
import { packLists } from './convert.ts';
import { SCHEMAS } from './queries.ts';
import { isBlank, nameProblem } from './text.ts';

/**
 * A document field value. Byte arrays and identifiers are Uint8Array (the signer hands them to the SDK as bytes),
 * integers are JS numbers (the signer converts them to the SDK's bigint), plus strings and booleans.
 * `$createdAt` / `$updatedAt` are included by the builders when the type requires them (ms; Drive overwrites them
 * with block time on creation).
 */
export type DocValue = string | number | boolean | Uint8Array;
export type DocData = Record<string, DocValue>;

export type DocumentOp =
  /** `fund`: the create pays a fund Platform requires it to state (a decision proposal's, a contested document's): see @govhub/auth */
  | { action: 'create'; contractId: string; type: string; data: DocData; fund?: true }
  /** `revision` is the stored revision being replaced; the signer writes revision + 1. `data` is the full new document. */
  | { action: 'replace'; contractId: string; type: string; id: string; revision: number; data: DocData }
  | { action: 'delete'; contractId: string; type: string; id: string };

export interface DocumentResult {
  /** base58 document id (derived by the signer for creates) */
  id: string;
  /** revision after the write (1 for creates) */
  revision?: number;
}

/** The DocumentOp builders for one set of contract ids. */
export function forumOps(contracts: ForumContracts, now: () => number = Date.now) {
  const stamps = (contract: ContractKey, type: string, onCreate: boolean): DocData => {
    const req = (SCHEMAS[contract][type] as { required?: string[] } | undefined)?.required ?? [];
    const t = now();
    const out: DocData = {};
    if (onCreate && req.includes('$createdAt')) out.$createdAt = t;
    if (req.includes('$updatedAt')) out.$updatedAt = t;
    return out;
  };
  const contractOf = (c: ContractKey): string => (c === 'dashpay' ? (contracts.dashpay ?? DASHPAY_CONTRACT_ID) : contracts[c]);
  const create = (contract: ContractKey, type: string, data: DocData): DocumentOp => ({ action: 'create', contractId: contractOf(contract), type, data: { ...stamps(contract, type, true), ...data } });
  const replace = (contract: ContractKey, type: string, id: string, revision: number, data: DocData): DocumentOp => ({
    action: 'replace',
    contractId: contractOf(contract),
    type,
    id,
    revision,
    data: { ...stamps(contract, type, false), ...data },
  });
  const del = (contract: ContractKey, type: string, id: string): DocumentOp => ({ action: 'delete', contractId: contractOf(contract), type, id });
  const hash = (h: string): Uint8Array => {
    if (!isHash64(h)) throw new Error('govHash must be 64 lowercase hex characters');
    return hexToBytes(h);
  };

  return {
    comment(govHash: string, body: string, opts: { parentId?: string; fmt?: number } = {}): DocumentOp {
      const n = new TextEncoder().encode(body).length;
      if (isBlank(body)) throw new Error('comment is empty');
      if (n > COMMENT_MAX_BYTES) throw new Error(`comment is ${n} bytes; the limit is ${COMMENT_MAX_BYTES}`);
      if (body.length > 5000) throw new Error('comment is longer than 5,000 characters');
      if (opts.parentId !== undefined && !isIdentifier(opts.parentId)) throw new Error('parentId must be a document id');
      return create('forum', 'comment', { govHash: hash(govHash), body, fmt: opts.fmt ?? COMMENT_FMT.markdown, ...(opts.parentId ? { parentId: idToBytes(opts.parentId) } : {}) });
    },
    retractComment: (id: string) => del('forum', 'comment', id),

    /** Up/down vote on a comment. With an existing reaction: same value = clear (delete), other value = flip (replace). */
    react(target: { commentId: string }, value: 1 | -1, existing?: Pick<Reaction, 'id' | 'revision' | 'value'>): DocumentOp {
      if (existing && existing.value === value) return del('forum', 'reaction', existing.id);
      const data = { target: idToBytes(target.commentId), kind: REACTION_KIND.comment, value };
      return existing ? replace('forum', 'reaction', existing.id, existing.revision, data) : create('forum', 'reaction', data);
    },
    clearReaction: (id: string) => del('forum', 'reaction', id),

    /** Creates or replaces the identity's DashPay `profile` document (Bwr4WHCPz5rFVAD87RqTs3izo4zpzwsEdKPWUT1NS1C7). */
    profile(
      fields: {
        displayName?: string;
        about?: string;
        avatarUrl?: string;
        avatarHash?: Uint8Array;
        avatarFingerprint?: Uint8Array;
        extra?: DashPayProfileExtras;
      },
      existing?: { id: string; revision: number },
    ): DocumentOp {
      const data: DocData = {};
      const displayName = fields.displayName?.trim();
      if (displayName !== undefined && displayName.length > 0) {
        if (displayName.length > DASHPAY_DISPLAY_NAME_MAX) throw new Error(`display name must be at most ${DASHPAY_DISPLAY_NAME_MAX} characters`);
        const problem = nameProblem(displayName);
        if (problem) throw new Error(problem);
        data.displayName = displayName;
      }
      const about = fields.about?.trim();
      if (about) data.publicMessage = about.slice(0, DASHPAY_PUBLIC_MESSAGE_MAX);
      const avatarUrl = fields.avatarUrl?.trim();
      if (avatarUrl) {
        if (avatarUrl.length > DASHPAY_AVATAR_URL_MAX) throw new Error(`profile picture URL must be at most ${DASHPAY_AVATAR_URL_MAX} characters`);
        if (!(fields.avatarHash instanceof Uint8Array) || fields.avatarHash.length !== 32) {
          throw new Error('DashPay profile picture requires a 32-byte avatarHash');
        }
        if (!(fields.avatarFingerprint instanceof Uint8Array) || fields.avatarFingerprint.length !== 8) {
          throw new Error('DashPay profile picture requires an 8-byte avatarFingerprint');
        }
        data.avatarUrl = avatarUrl;
        data.avatarHash = fields.avatarHash;
        data.avatarFingerprint = fields.avatarFingerprint;
      }
      if (fields.extra?.corePaymentAddress) data.corePaymentAddress = fields.extra.corePaymentAddress;
      if (fields.extra?.platformPaymentAddress) data.platformPaymentAddress = fields.extra.platformPaymentAddress;
      if (fields.extra?.shieldedAddress) data.shieldedAddress = fields.extra.shieldedAddress;
      if (Object.keys(data).length === 0) throw new Error('profile needs at least a display name or picture');
      return existing ? replace('dashpay', 'profile', existing.id, existing.revision, data) : create('dashpay', 'profile', data);
    },

    claim(govHash: string, method: typeof CLAIM_METHOD.paymentAddress | typeof CLAIM_METHOD.collateralInput, sig: Uint8Array): DocumentOp {
      if (sig.length !== 65) throw new Error('a claim signature is 65 bytes');
      return create('forum', 'claim', { govHash: hash(govHash), method, sig });
    },
    /**
     * The identity a proposal URL names accepts ownership: a method-1 claim whose proven `$ownerId` is the acceptance. The schema
     * requires a 65-byte `sig`; method 1 carries zeros and the verifier ignores them.
     */
    acceptNamedOwnership(govHash: string): DocumentOp {
      return create('forum', 'claim', { govHash: hash(govHash), method: CLAIM_METHOD.url, sig: new Uint8Array(65) });
    },
    retractClaim: (id: string) => del('forum', 'claim', id),

    /** `chunks` comes from packPostBody (≤ 3 × 5,120 B). */
    proposalPost(govHash: string, title: string, chunks: readonly Uint8Array[], existing?: Pick<ProposalPost, 'id' | 'revision'>, links?: string): DocumentOp {
      const t = title.trim();
      if (t.length < 1 || t.length > 200) throw new Error('title must be 1..200 characters');
      if (chunks.length < 1 || chunks.length > 3 || chunks.some((c) => c.length < 1 || c.length > 5120)) throw new Error('body must be 1..3 chunks of 1..5,120 bytes');
      const data: DocData = { govHash: hash(govHash), title: t };
      chunks.forEach((c, i) => (data[`b${i}`] = c));
      if (links?.trim()) data.links = links.trim().slice(0, 1000);
      return existing ? replace('forum', 'proposalPost', existing.id, existing.revision, data) : create('forum', 'proposalPost', data);
    },

    /** A block on the user's own list (`forum`), or on the default list (`mod`, moderation identity only). */
    block(list: 'forum' | 'mod', target: string, kind: (typeof BLOCK_KIND)[keyof typeof BLOCK_KIND], reason?: string): DocumentOp {
      if (!isIdentifier(target)) throw new Error('block target must be an identity or document id');
      const r = reason?.trim();
      return create(list, 'block', { target: idToBytes(target), kind, ...(r ? { reason: r.slice(0, 280) } : {}) });
    },
    unblock: (list: 'forum' | 'mod', id: string) => del(list, 'block', id),

    blockSubs(lists: readonly string[], defaultOff: boolean, existing?: { id: string; revision: number }): DocumentOp {
      if (lists.length > 160) throw new Error('at most 160 subscribed lists');
      const data: DocData = { defaultOff, ...(lists.length ? { lists: packLists(lists) } : {}) };
      return existing ? replace('forum', 'blockSubs', existing.id, existing.revision, data) : create('forum', 'blockSubs', data);
    },
  };
}

export type ForumOps = ReturnType<typeof forumOps>;
