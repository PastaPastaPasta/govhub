// A proposal being created (PLAN 6.1, without the `proposalDraft` Platform document: nothing about a draft is published before the
// user submits). It lives in this browser's localStorage and in a backup file the user downloads BEFORE paying, which resumes it on
// any device. Once the fee is paid it is burned, so everything needed to submit again is saved before any money moves: the exact
// serialized data, the time (both hashed), and then the collateral (its signed bytes before the broadcast, for a browser payment).
// No secret is ever stored: a browser payment's deposit key is derived again from the recovery phrase or the signed-in key.
import { proposalDepositPath, type CollateralFundingRecord } from '@govhub/auth';
import { bytesToHex, duffsToDash, gobjectPrepareCommand, gobjectSubmitCommand, lockProposal, parseProposalData, validateProposalData, type LockedProposal } from '@govhub/verify';
import type { CoreNetwork } from '../data/types.ts';
import { unitFor } from '../lib/unit.ts';

export interface DraftInputs {
  name: string;
  paymentAddress: string;
  /** DASH per payment, as typed. */
  amount: string;
  /** `govhub`: https://gov.dashhq.org/p/<identity>/<name> (needs a sign-in); `custom`: the user's own link. */
  urlMode: 'govhub' | 'custom';
  customUrl: string;
  firstSuperblock: number | null;
  payments: number;
}

/** Fixed when the user locks the proposal: the time is part of the hash, so none of this may change afterwards. */
export interface DraftLock extends LockedProposal {
  name: string;
  url: string;
  paymentAddress: string;
  /** duffs per payment, decimal string */
  paymentDuffs: string;
  startEpoch: number;
  endEpoch: number;
  /** The superblocks the payments are planned for, and every one Core may pay at (wider on testnet). */
  superblocks: number[];
  eligible: number[];
  lockedAt: number;
}

export interface DraftPayment {
  method: 'browser' | 'core';
  /** Browser payments: progress of the deposit and the collateral (public data; the signed tx is saved before its broadcast). */
  funding?: CollateralFundingRecord;
  /** The collateral transaction, once known. */
  txid?: string;
}

export interface RelayReceipt {
  name: string;
  base: string;
  /** The relay's handle for a held proposal (null until it accepted one). */
  id: string | null;
  /** A relay without holding: this page asks it to submit once the fee is ChainLocked. */
  legacy?: boolean;
  status: 'waiting' | 'submitting' | 'submitted' | 'failed' | 'unreachable';
  /** Dash Core took it before 6 confirmations and relayed it; the network makes it live at 6. */
  sent?: boolean;
  lastError?: string | null;
  coreMessage?: string | null;
  updatedAt: number;
}

export interface DraftSubmission {
  relays: RelayReceipt[];
  /** Core accepted the object (`gobject submit` returned its hash), and through whom: a relay's name, or `manual`. */
  submittedAt?: number;
  via?: string;
  /** A bridge (another Core node) knows the proposal. */
  seenAt?: number;
  /** The bridge published it to Platform: it is on govhub. */
  publishedAt?: number;
  /** The last confirmation check. */
  confirmations?: { n: number; basis: 'verified' | 'reported'; final: boolean; at: number };
}

export interface ProposalDraft {
  v: 1;
  id: string;
  network: CoreNetwork;
  createdAt: number;
  updatedAt: number;
  /** The identity the govhub URL names (the signed-in one when it was chosen). */
  identityId?: string;
  /** The signed-in identity that started it: only that sign-in sees or changes it in this browser. */
  owner?: string;
  /** Its owner asked to continue with another sign-in: the next identity that signs in here before `until` takes it over. */
  handoff?: { from: string; until: number };
  /** Made with demo data (`?fixtures=1`): its payment is simulated, so it never shows among the live network's proposals. */
  demo?: boolean;
  editStep: 0 | 1 | 2;
  inputs: DraftInputs;
  lock?: DraftLock;
  /** When the backup file was last saved, and how far the payment was then (an earlier backup lacks what came after). */
  backup?: { at: number; milestone: BackupMilestone };
  payment?: DraftPayment;
  /** Deposit addresses shown for an earlier lock (before going back to Review): never handed out again, a wallet may still pay them. */
  retiredDeposits?: string[];
  /**
   * A recovery phrase govhub made for paying this proposal, for a sign-in without a phrase of its own (a Dash wallet's): its BIP39
   * entropy (hex), its tag (paymentPhraseTag), and when the user confirmed they saved it. The deposit key comes from it. It is not an
   * identity and never signs in. Kept in this browser with the proposal, never in the backup file.
   */
  paymentPhrase?: { entropy: string; tag: string; savedAt?: number };
  submission?: DraftSubmission;
}

export type DraftStage = 'edit' | 'pay' | 'submit' | 'done';

/** What a backup made now would hold: the proposal, plus the deposit address, plus the signed fee transaction, plus its txid. */
export type BackupMilestone = 'locked' | 'deposit' | 'signed' | 'paid';
export function backupMilestone(d: ProposalDraft): BackupMilestone {
  if (d.payment?.txid) return 'paid';
  if (d.payment?.funding?.tx) return 'signed';
  return d.payment?.funding ? 'deposit' : 'locked';
}

/** The unit the fee is shown in. */
export const feeUnit = unitFor;

/**
 * How often a proposal can be paid: the superblocks it was planned for, and the most Dash Core may pay it. Core pays at every
 * superblock within 2 hours of the proposal's window; testnet's superblocks are an hour apart, so there that is more than planned.
 */
export function paymentCounts(s: { superblocks: readonly unknown[]; eligible: readonly unknown[] }): { planned: number; max: number } {
  return { planned: s.superblocks.length, max: Math.max(s.superblocks.length, s.eligible.length) };
}

/** "5 DASH × 3 = 15 DASH", or "5 tDASH × up to 7 = up to 35 tDASH" where Dash Core may pay more often than planned. */
export function paymentTotalText(duffs: bigint, s: { superblocks: readonly unknown[]; eligible: readonly unknown[] }, unit: string): string {
  const { planned, max } = paymentCounts(s);
  const upTo = max > planned ? 'up to ' : '';
  return `${duffsToDash(duffs)} ${unit} × ${upTo}${max} = ${upTo}${duffsToDash(duffs * BigInt(max))} ${unit}`;
}

/** The fee transaction's txid once known: confirmed by the network, or built and saved before its broadcast (it may be out there). */
export const collateralTxid = (d: ProposalDraft): string | undefined => d.payment?.txid ?? d.payment?.funding?.tx?.txid;

/**
 * Why paying the fee now would burn it for nothing (null when it is fine): Core refuses an expired proposal at submission
 * (object.cpp:146-150), and a single payment whose voting deadline has passed can never be made. `tip` null: unknown, not checked.
 */
export function payNowProblem(lock: DraftLock, tip: number | null, now: number, maturityWindow: number): string | null {
  if (lock.endEpoch <= now + 3600) return 'its end date has passed, so Dash Core would refuse it.';
  const first = lock.superblocks[0];
  if (tip !== null && first !== undefined && lock.superblocks.length === 1 && tip >= first - maturityWindow - 6) {
    return 'the voting deadline of its only payment has passed (or is too close: the network makes a proposal live 6 blocks after its fee), so it could never be paid.';
  }
  return null;
}

/** Who may see and change a draft: its owner, else (a draft from before owners) the identity it names or its deposit key's. */
export function draftOwner(d: ProposalDraft): string | undefined {
  const src = d.payment?.funding?.source;
  return d.owner ?? d.identityId ?? (src?.kind === 'session' ? src.identityId : undefined);
}

/**
 * A draft is private to its owner: only they see it listed and can discard it; signed out, nobody does. One from before owners that
 * names nobody goes to the first sign-in that opens it.
 */
export function draftVisibleTo(d: ProposalDraft, identityId: string | null | undefined): boolean {
  if (!identityId) return false;
  const owner = draftOwner(d);
  return owner === undefined || owner === identityId;
}

/** Whether `identityId` may open the draft: its own, or one its owner handed off (opened by its link, before the hand-off expires). */
export const draftOpenableBy = (d: ProposalDraft, identityId: string | null | undefined, now = Date.now()): boolean =>
  draftVisibleTo(d, identityId) || (!!identityId && handoffOpen(d, now));

/** How long a hand-off waits for the next sign-in. */
export const HANDOFF_MS = 30 * 60_000;

const handoffOpen = (d: ProposalDraft, now: number): boolean => !!d.handoff && d.handoff.from === draftOwner(d) && now < d.handoff.until && canHandOff(d);

/**
 * Whether the owner may hand the draft to another sign-in: not once a browser deposit address was shown for it (current or retired by
 * Back to Review), which comes from this sign-in's keys (another sign-in could not finish or recover it), nor while Dash Core is the
 * chosen way (its `gobject prepare` may have paid), nor once a fee transaction exists.
 */
export const canHandOff = (d: ProposalDraft): boolean => !d.payment?.funding && d.payment?.method !== 'core' && !d.retiredDeposits?.length && !collateralTxid(d);

/** The owner continues with another sign-in: the next identity to sign in here (within HANDOFF_MS) becomes the owner. */
export function handOff(d: ProposalDraft, from: string, now = Date.now()): ProposalDraft {
  if (draftOwner(d) !== from) throw new Error('only its owner can hand a proposal over');
  if (!canHandOff(d)) throw new Error('a payment from this sign-in has started: it has to be finished with this sign-in');
  return { ...d, handoff: { from, until: now + HANDOFF_MS } };
}

/** The draft as `identityId` takes it over through an open hand-off (null when there is none for it). */
export function takeHandoff(d: ProposalDraft, identityId: string, now = Date.now()): ProposalDraft | null {
  if (!handoffOpen(d, now) || draftOwner(d) === identityId) return null;
  const { handoff: _h, ...rest } = d;
  return { ...rest, owner: identityId };
}

/** The draft without a hand-off its owner `identityId` started (they came back to it); null when there is nothing to close. */
export function closeHandoff(d: ProposalDraft, identityId: string): ProposalDraft | null {
  if (!d.handoff || draftOwner(d) !== identityId) return null;
  const { handoff: _h, ...rest } = d;
  return rest;
}

/**
 * Money seen at this draft's deposit address: it is meant for these exact details. A fee transaction the network refused counts too:
 * the runner then clears its record and scans the address again, so the money may be there while the lists are empty.
 */
export const depositArrived = (d: ProposalDraft): boolean => {
  const f = d.payment?.funding;
  return !!(f?.deposits.length || f?.lateDeposits?.length || f?.rejected?.length);
};

/**
 * Whether the proposal can go back to Review (and be changed, which needs a new lock and a new backup): only while no fee
 * transaction exists and no money reached the deposit address. A fee transaction may be on the network and commits to this exact
 * proposal; a deposit is meant for it, and dropping the record would lose track of where the money is.
 */
export function canUnlock(d: ProposalDraft): boolean {
  return !!d.lock && !collateralTxid(d) && d.payment?.funding?.state !== 'broadcast' && !depositArrived(d);
}

/**
 * Whether a proposal in progress can be discarded: only while no money is on its way. Once a fee transaction exists or money reached
 * the deposit address, this record is what finishes the proposal (or finds the money), so it is kept.
 */
export function canDiscard(d: ProposalDraft): boolean {
  return !collateralTxid(d) && !depositArrived(d) && d.payment?.funding?.state !== 'broadcast';
}

/**
 * Back to Review: the lock, the payment choice (no money moved) and the backup (it held the old lock) are dropped. A deposit address
 * already shown stays reserved, so a late payment to it never funds the changed proposal.
 */
export function unlockDraft(d: ProposalDraft): ProposalDraft {
  if (!canUnlock(d)) throw new Error('the fee is paid or on its way: this proposal can no longer be changed');
  const { lock: _l, payment: _p, backup: _b, ...rest } = d;
  const shown = d.payment?.funding?.address;
  return { ...rest, editStep: 2, ...(shown ? { retiredDeposits: [...(d.retiredDeposits ?? []), shown] } : {}) };
}

function withoutPhrase(d: ProposalDraft): ProposalDraft {
  if (d.paymentPhrase === undefined) return d;
  const { paymentPhrase: _p, ...rest } = d;
  return rest;
}

/** Every payment seen at the deposit address, as txid:vout. */
const depositOutputs = (d: ProposalDraft): Set<string> =>
  new Set([...(d.payment?.funding?.deposits ?? []), ...(d.payment?.funding?.lateDeposits ?? [])].map((o) => `${o.txid}:${o.vout}`));

/**
 * Money this browser knows is still at an address of the payment's phrase once its fee transaction exists: payments it did not spend,
 * and change that went to the phrase's fallback address (no ordinary payer to send it back to). Duffs, 0 when none.
 */
export function phraseLeftoverDuffs(d: ProposalDraft): bigint {
  const f = d.payment?.funding;
  if (f?.source.kind !== 'payment-phrase') return 0n;
  const late = (f.lateDeposits ?? []).reduce((a, x) => a + BigInt(x.value), 0n);
  const change = f.tx && f.changeToPayer && !f.deposits.some((x) => x.from) ? BigInt(f.tx.changeDuffs) : 0n;
  return late + change;
}

/**
 * The fee is paid (`txid`): a payment phrase made for it leaves this browser, unless this browser knows money is still at one of its
 * addresses (phraseLeftoverDuffs), which the Submit step then points out. Otherwise only the user's copy finds money arriving later.
 */
export function feePaid(d: ProposalDraft, txid: string, method: DraftPayment['method'] = d.payment?.method ?? 'browser'): ProposalDraft {
  const paid = { ...d, payment: { ...d.payment, method, txid } };
  return phraseLeftoverDuffs(paid) > 0n ? paid : withoutPhrase(paid);
}

/**
 * Why a save of `next` (made from this tab's `cur`) must be refused because the stored copy moved on in another tab or window, or
 * null. The deposit runner's own reset after the network refused its fee transaction (same address, one more rejected txid, its
 * transaction and deposits cleared) is not a stale save.
 */
export function staleSaveProblem(stored: ProposalDraft | null, cur: ProposalDraft, next: ProposalDraft): string | null {
  // every open draft was saved before it opened: gone means discarded elsewhere. A save that records money still goes through.
  if (!stored) return canDiscard(next) ? 'This proposal was discarded in another tab or window.' : null;
  if (stored.owner && stored.owner !== next.owner) return 'This proposal belongs to another sign-in.';
  if (stored.lock?.govHash !== cur.lock?.govHash) return 'This proposal was changed in another tab or window.';
  // two tabs never each keep their own payment phrase: one another tab saved since this one loaded stays (its words may be what the
  // user wrote down); a tab that holds the stored one may replace it (one that cannot be read, or the one a payment needs)
  const sp = stored.paymentPhrase;
  if (sp && next.paymentPhrase && sp.tag !== next.paymentPhrase.tag && cur.paymentPhrase?.tag !== sp.tag) return "This proposal's payment was set up in another tab or window.";
  const sf = stored.payment?.funding;
  const nf = next.payment?.funding;
  const reset = !!sf && !!nf && nf.address === sf.address && (nf.rejected?.length ?? 0) > (sf.rejected?.length ?? 0);
  if (reset) return null;
  if (collateralTxid(stored) && !collateralTxid(next)) return 'This proposal was paid in another tab or window.';
  const seen = depositOutputs(next);
  for (const o of depositOutputs(stored)) if (!seen.has(o)) return 'A payment for this proposal arrived in another tab or window.';
  const refused = new Set(nf?.rejected ?? []);
  if ((sf?.rejected ?? []).some((t) => !refused.has(t))) return 'A payment for this proposal arrived in another tab or window.';
  return null;
}

export function draftStage(d: ProposalDraft): DraftStage {
  if (!d.lock) return 'edit';
  if (!d.payment?.txid) return 'pay';
  return d.submission?.publishedAt ? 'done' : 'submit';
}

const STAGE_ORDER: DraftStage[] = ['edit', 'pay', 'submit', 'done'];

export const emptyInputs = (): DraftInputs => ({ name: '', paymentAddress: '', amount: '', urlMode: 'govhub', customUrl: '', firstSuperblock: null, payments: 1 });

export function newDraft(network: CoreNetwork, now = Date.now(), owner?: string): ProposalDraft {
  const id = bytesToHex(crypto.getRandomValues(new Uint8Array(8)));
  return { v: 1, id, network, createdAt: now, updatedAt: now, editStep: 0, inputs: emptyInputs(), ...(owner ? { owner } : {}) };
}

// ---- storage ---------------------------------------------------------------------------------------------------------------------

export interface DraftStore {
  load(id: string): ProposalDraft | null;
  /** Synchronous and throwing: a draft that could not be saved must stop whatever was about to happen (a payment). */
  save(d: ProposalDraft): void;
  remove(id: string): void;
  list(network?: CoreNetwork): ProposalDraft[];
  /**
   * Discards the stored draft `id` for `identityId` (read again here: only one that identity may see, only while no money is on its
   * way); the deposit addresses it showed stay reserved (a wallet may still pay them). False: it was already gone. Throws otherwise.
   */
  discard(id: string, identityId: string): boolean;
  /** Deposit addresses of discarded drafts: never handed out again. */
  reserved(): string[];
}

const PREFIX = 'govhub.proposalDraft.';
const RESERVED_KEY = 'govhub.reservedDepositAddresses';

const isDraft = (x: unknown): x is ProposalDraft => {
  const d = x as ProposalDraft | null;
  return !!d && d.v === 1 && typeof d.id === 'string' && /^[0-9a-f]{16}$/.test(d.id) && (d.network === 'mainnet' || d.network === 'testnet') && typeof d.inputs === 'object' && d.inputs !== null;
};

export function draftStore(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>): DraftStore {
  const parse = (raw: string | null): ProposalDraft | null => {
    try {
      const d = raw ? (JSON.parse(raw) as unknown) : null;
      return isDraft(d) ? d : null;
    } catch {
      return null;
    }
  };
  const reserved = (): string[] => {
    try {
      const v = JSON.parse(storage.getItem(RESERVED_KEY) ?? '[]') as unknown;
      return Array.isArray(v) ? v.filter((a): a is string => typeof a === 'string') : [];
    } catch {
      return [];
    }
  };
  return {
    reserved,
    discard: (id, identityId) => {
      const d = parse(storage.getItem(PREFIX + id));
      if (!d) return false;
      if (!draftVisibleTo(d, identityId)) throw new Error('it belongs to another sign-in');
      if (!canDiscard(d)) throw new Error('money for it is on its way, so it is kept');
      const retired = Array.isArray(d.retiredDeposits) ? d.retiredDeposits : [];
      const shown = [d.payment?.funding?.address, ...retired].filter((a): a is string => typeof a === 'string' && a.length > 0);
      if (shown.length) storage.setItem(RESERVED_KEY, JSON.stringify([...new Set([...reserved(), ...shown])]));
      storage.removeItem(PREFIX + d.id);
      return true;
    },
    load: (id) => parse(storage.getItem(PREFIX + id)),
    save: (d) => storage.setItem(PREFIX + d.id, JSON.stringify({ ...d, updatedAt: Date.now() })),
    remove: (id) => storage.removeItem(PREFIX + id),
    list: (network) => {
      const out: ProposalDraft[] = [];
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        const d = k?.startsWith(PREFIX) ? parse(storage.getItem(k)) : null;
        if (d && (!network || d.network === network)) out.push(d);
      }
      return out.sort((a, b) => b.updatedAt - a.updatedAt);
    },
  };
}

// ---- backup file -----------------------------------------------------------------------------------------------------------------

export const BACKUP_FORMAT = 'govhub-proposal-backup';

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupError';
  }
}

/** Dash Core commands that finish the proposal without govhub. */
export function coreCommands(d: ProposalDraft): { prepare: string; submit: string } | null {
  const l = d.lock;
  if (!l) return null;
  return { prepare: gobjectPrepareCommand(l), submit: gobjectSubmitCommand(l, collateralTxid(d) ?? '<collateral txid>') };
}

/** The backup file's advice on the fee, by how far the payment got. */
function feeStatusNote(d: ProposalDraft): string {
  if (d.payment?.txid) {
    return 'The fee is paid. Once the fee transaction is in a ChainLocked block (usually within a few minutes), run the "submit" command below in Dash Core (Window > Console, or dash-cli). Dash Core holds the proposal until the fee has 6 confirmations (about 15 minutes), then the network makes it live.';
  }
  if (d.payment?.funding?.tx) {
    return `A fee transaction (${d.payment.funding.tx.txid}) was built and saved, and may already be on the network. DO NOT PAY AGAIN: look the txid up in a block explorer, or resume in Governance with the same sign-in${d.payment.funding.source.kind === 'payment-phrase' ? ' (and the recovery phrase you saved for this payment)' : ''}. Once it is in a ChainLocked block, run the "submit" command below.`;
  }
  if (d.payment?.funding)
    return `A one-time deposit address was shown (below). If you sent money to it, do not pay with Dash Core as well: resume in Governance with the same sign-in${d.payment.funding.source.kind === 'payment-phrase' ? ' and the recovery phrase you saved for this payment' : ''}.`;
  return 'If you have not paid yet, the "prepare" command pays the fee from a Dash Core wallet and prints the collateral txid; put that txid into the "submit" command once that transaction is in a ChainLocked block.';
}

/** The backup file: the draft itself (to resume in govhub) plus plain instructions and the Core commands (to finish without it). */
export function backupFile(d: ProposalDraft): { name: string; text: string } {
  const cmd = coreCommands(d);
  const f = d.payment?.funding;
  const body = {
    format: BACKUP_FORMAT,
    version: 1,
    savedAt: new Date().toISOString(),
    readme: [
      'This file holds everything needed to finish this Dash governance proposal. It contains no keys and no recovery phrase.',
      'Resume it in Governance: Create a proposal > Restore from a backup file. Or finish it with Dash Core:',
      feeStatusNote(d),
      ...(f
        ? [
            f.source.kind === 'payment-phrase'
              ? `A browser payment uses the one-time deposit address ${f.address}, derived from the recovery phrase you saved for this payment (path ${proposalDepositPath(d.network, f.source.index)}). That phrase is not in this file. To resume in another browser, restore this file and enter the phrase on Pay the fee; Settings > Recover funds with that phrase finds and returns money left there.`
              : `A browser payment uses the one-time deposit address ${f.address}, derived from your ${f.source.kind === 'seed' ? 'recovery phrase' : 'signed-in identity key'} (${f.source.kind === 'seed' ? `path ${proposalDepositPath(d.network, f.source.index)}` : `Governance key derivation, index ${f.source.index}, identity ${f.source.identityId}`}). Sign in the same way to resume; Settings > Recover funds finds and returns money left there.`,
          ]
        : []),
      'Never change the time or the data: the fee commits to their hash, and a changed proposal needs a new fee.',
    ],
    network: d.network,
    govHash: d.lock?.govHash ?? null,
    collateralTxid: collateralTxid(d) ?? null,
    feePaid: d.payment?.txid ? true : d.payment?.funding?.tx ? 'built and saved; may be on the network' : false,
    commands: cmd,
    // the payment's recovery phrase stays out: this file is meant to be shared and kept anywhere
    draft: { ...d, paymentPhrase: undefined },
  };
  const slug = (d.lock?.name ?? d.inputs.name ?? 'proposal').replace(/[^-_a-zA-Z0-9]/g, '').slice(0, 40) || 'proposal';
  return { name: `govhub-proposal-${slug}-${d.lock ? d.lock.govHash.slice(0, 8) : d.id.slice(0, 8)}${collateralTxid(d) ? '-paid' : ''}.json`, text: JSON.stringify(body, null, 2) + '\n' };
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Reads a backup file back into a draft for `network`. Everything that matters is checked, not trusted: the hash is recomputed from
 * the time and data, the data must be a valid proposal for this network, and the displayed fields must be the hashed ones. Throws
 * BackupError with a message for the user.
 */
export function readBackup(text: string, network: CoreNetwork): ProposalDraft {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new BackupError('This is not a Governance proposal backup (it is not JSON).');
  }
  if (!o || o.format !== BACKUP_FORMAT) throw new BackupError('This is not a Governance proposal backup file.');
  if (o.version !== 1) throw new BackupError(`This backup is version ${String(o.version)}; this app reads version 1.`);
  const raw = o.draft as ProposalDraft;
  if (!isDraft(raw)) throw new BackupError('The backup file is damaged (the proposal draft is missing or malformed).');
  // a payment phrase never comes from a file: one planted there would make a deposit address whose key its author holds
  const { paymentPhrase: _planted, ...d } = raw;
  if (d.network !== network) throw new BackupError(`This backup is for Dash ${d.network}; Governance is set to ${network}. Switch the network profile in Settings, then restore it.`);
  if (d.lock) {
    const l = d.lock;
    if (typeof l.dataHex !== 'string' || !Number.isSafeInteger(l.time)) throw new BackupError('The backup file is damaged (time or data).');
    let again: LockedProposal;
    try {
      again = lockProposal(l.dataHex, l.time);
    } catch {
      throw new BackupError('The backup file is damaged (the data cannot be hashed).');
    }
    if (again.govHash !== l.govHash || again.govHashRaw !== l.govHashRaw) throw new BackupError('The backup file was altered: its hash does not match its data and time.');
    if (!validateProposalData(l.dataHex, network).valid) throw new BackupError(`The proposal in this backup is not valid for Dash ${network}.`);
    const f = parseProposalData(l.dataHex).fields;
    if (!f || f.name !== l.name || f.url !== l.url || f.paymentAddress !== l.paymentAddress || f.startEpoch !== l.startEpoch || f.endEpoch !== l.endEpoch || Math.round(f.paymentAmount * 1e8) !== Number(l.paymentDuffs)) {
      throw new BackupError('The backup file was altered: the shown details differ from the hashed data.');
    }
  }
  const p = d.payment;
  if (p) {
    if (!d.lock) throw new BackupError('The backup file is damaged (a payment without a proposal).');
    if (p.txid !== undefined && !HEX64.test(p.txid)) throw new BackupError('The backup file is damaged (collateral txid).');
    if (p.funding && (p.funding.govHashRaw !== d.lock.govHashRaw || p.funding.network !== network)) throw new BackupError('The backup file is damaged (the payment is for another proposal).');
  }
  return d;
}

/** Which of two copies of the same draft to keep: the one further along (a backup can be older than this browser's copy, or newer). */
export function mergeDraft(local: ProposalDraft | null, imported: ProposalDraft): ProposalDraft {
  if (!local) return withoutPhrase(imported);
  // another owner's copy is never replaced or shown: the import becomes a draft of its own
  if (draftOwner(local) !== undefined && draftOwner(local) !== draftOwner(imported)) return { ...withoutPhrase(imported), id: newDraft(imported.network).id };
  if (local.lock && imported.lock && local.lock.govHash !== imported.lock.govHash) return { ...withoutPhrase(imported), id: newDraft(imported.network).id };
  // a deposit address shown before going back to Review stays reserved, whichever copy is kept
  const retired = [...new Set([...(local.retiredDeposits ?? []), ...(imported.retiredDeposits ?? [])])];
  // the payment's recovery phrase lives only in this browser (never in a backup): an imported copy keeps the local one
  const phrase = local.paymentPhrase;
  const keep = (d: ProposalDraft): ProposalDraft => {
    if (d === local) return retired.length ? { ...d, retiredDeposits: retired } : d;
    const out = retired.length ? { ...withoutPhrase(d), retiredDeposits: retired } : withoutPhrase(d);
    // the local phrase goes with the kept copy only when that copy's payment is not from another phrase (else it asks for those words)
    // and never once its fee is paid (feePaid decides what stays then)
    const src = out.payment?.funding?.source;
    const wanted = !out.payment?.txid || phraseLeftoverDuffs(out) > 0n || phraseLeftoverDuffs(local) > 0n;
    return phrase && wanted && (src?.kind !== 'payment-phrase' || src.tag === phrase.tag) ? { ...out, paymentPhrase: phrase } : out;
  };
  const rank = (d: ProposalDraft) => STAGE_ORDER.indexOf(draftStage(d));
  if (rank(imported) > rank(local)) return keep(imported);
  if (rank(imported) < rank(local)) return keep(local);
  // same stage: a browser payment further along wins (it may hold the signed collateral)
  const fl = local.payment?.funding?.tx ? 1 : 0;
  const fi = imported.payment?.funding?.tx ? 1 : 0;
  return keep(fi > fl ? imported : local);
}

/**
 * A deposit index no draft in this browser uses: a random free one among the first `gap` (all within a recovery scan's reach), so two
 * devices with the same sign-in rarely pick the same address; past those, the next free one.
 */
export function nextDepositIndex(drafts: readonly ProposalDraft[], addressAt: (index: number) => string, gap = 20, random = Math.random, reserved: readonly string[] = []): number {
  const used = new Set<string>(reserved);
  for (const d of drafts) {
    if (d.payment?.funding?.address) used.add(d.payment.funding.address);
    for (const a of Array.isArray(d.retiredDeposits) ? d.retiredDeposits : []) if (typeof a === 'string') used.add(a);
  }
  const free = Array.from({ length: gap }, (_, i) => i).filter((i) => !used.has(addressAt(i)));
  if (free.length) return free[Math.floor(random() * free.length)]!;
  for (let i = gap; i < 10_000; i++) if (!used.has(addressAt(i))) return i;
  throw new Error('no free deposit index');
}

