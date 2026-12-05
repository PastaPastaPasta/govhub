// Draft persistence and the backup file: everything needed to resubmit survives a reload and a device change; a backup that was
// altered, damaged or is for the other network is refused with a reason.
import { checkNewProposal, lockProposal } from '@govhub/verify';
import { describe, expect, it } from 'vitest';
import { backupFile, BackupError, backupMilestone, canDiscard, canHandOff, canUnlock, closeHandoff, draftOpenableBy, feePaid, phraseLeftoverDuffs, handOff, HANDOFF_MS, takeHandoff, coreCommands, draftOwner, draftStage, draftVisibleTo, unlockDraft, draftStore, mergeDraft, newDraft, nextDepositIndex, payNowProblem, readBackup, staleSaveProblem, type DraftLock, type ProposalDraft } from './draft.ts';

function memStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
  };
}

const now = 1_792_800_000;
function locked(network: 'mainnet' | 'testnet' = 'mainnet'): ProposalDraft {
  const addr = network === 'mainnet' ? 'XdWkmFKNosQvS1iPdof7SVme5Gd2GDsa62' : 'yXGeNPQXYFXhLAN1ZKrAjxzzBnZ2JZNKnh';
  const c = checkNewProposal({ network, name: 'draft-test', paymentAddress: addr, paymentDuffs: 1_250_000_000n, url: 'https://example.org/draft-test', startEpoch: now, endEpoch: now + 30 * 86400, now });
  expect(c.errors).toEqual([]);
  const l = lockProposal(c.dataHex!, now + 5);
  const lock: DraftLock = {
    ...l, name: 'draft-test', url: 'https://example.org/draft-test', paymentAddress: addr, paymentDuffs: '1250000000', startEpoch: now, endEpoch: now + 30 * 86400, superblocks: [2_575_480], eligible: [2_575_480], lockedAt: now * 1000,
  };
  return { ...newDraft(network, now * 1000), lock, editStep: 2 };
}

describe('draft store', () => {
  it('saves, lists per network newest first, loads, removes; ignores junk', () => {
    const st = memStorage();
    const s = draftStore(st);
    const a = newDraft('mainnet', 1);
    const b = { ...newDraft('testnet', 2) };
    s.save(a);
    s.save(b);
    st.setItem('govhub.proposalDraft.zzzz', '{bad json');
    st.setItem('govhub.proposalDraft.0000000000000000', JSON.stringify({ v: 2 }));
    expect(s.list('mainnet').map((d) => d.id)).toEqual([a.id]);
    expect(s.list().length).toBe(2);
    expect(s.load(a.id)!.inputs).toEqual(a.inputs);
    s.remove(a.id);
    expect(s.load(a.id)).toBeNull();
  });

  it('a save that fails throws (the caller must not pay then)', () => {
    const st = memStorage();
    st.setItem = () => {
      throw new DOMException('quota', 'QuotaExceededError');
    };
    expect(() => draftStore(st).save(newDraft('mainnet'))).toThrow(/quota/);
  });

  it('stages', () => {
    const d = locked();
    expect(draftStage(newDraft('mainnet'))).toBe('edit');
    expect(draftStage(d)).toBe('pay');
    expect(draftStage({ ...d, payment: { method: 'core', txid: 'ab'.repeat(32) } })).toBe('submit');
    expect(draftStage({ ...d, payment: { method: 'core', txid: 'ab'.repeat(32) }, submission: { relays: [], publishedAt: 1 } })).toBe('done');
  });
});

describe('backup file', () => {
  it('round-trips a locked draft and carries the Core commands; no secrets', () => {
    const d = { ...locked(), payment: { method: 'core' as const, txid: 'cd'.repeat(32) } };
    const f = backupFile(d);
    expect(f.name).toMatch(/^govhub-proposal-draft-test-[0-9a-f]{8}-paid\.json$/);
    const o = JSON.parse(f.text);
    expect(o.commands).toEqual(coreCommands(d));
    expect(o.commands.submit).toBe(`gobject submit 0 1 ${d.lock!.time} ${d.lock!.dataHex} ${'cd'.repeat(32)}`);
    expect(o.govHash).toBe(d.lock!.govHash);
    expect(readBackup(f.text, 'mainnet')).toEqual(d);
    expect(f.text).not.toMatch(/privateKey|"phrase"|wif/i);
  });

  it('before payment: the prepare command, and the submit command with a placeholder', () => {
    const c = coreCommands(locked())!;
    expect(c.prepare).toMatch(/^gobject prepare 0 1 \d+ [0-9a-f]+$/);
    expect(c.submit).toMatch(/<collateral txid>$/);
  });

  it.each([
    ['not json', () => 'nope', /not JSON/],
    ['another file', () => JSON.stringify({ format: 'x' }), /not a Governance proposal backup/],
    ['a newer version', (t: string) => t.replace('"version": 1', '"version": 2'), /version 2/],
    ['the time changed', (t: string) => { const o = JSON.parse(t); o.draft.lock.time += 1; return JSON.stringify(o); }, /altered/],
    ['the data changed', (t: string) => { const o = JSON.parse(t); o.draft.lock.dataHex = o.draft.lock.dataHex.replace('3132', '3133'); return JSON.stringify(o); }, /altered|damaged/],
    ['a shown field changed', (t: string) => { const o = JSON.parse(t); o.draft.lock.paymentAddress = 'Xother'; return JSON.stringify(o); }, /altered/],
    ['the amount changed', (t: string) => { const o = JSON.parse(t); o.draft.lock.paymentDuffs = '1'; return JSON.stringify(o); }, /altered/],
    ['a bad txid', (t: string) => { const o = JSON.parse(t); o.draft.payment = { method: 'core', txid: 'xyz' }; return JSON.stringify(o); }, /txid/],
  ])('refuses %s', (_l, f, re) => {
    const text = backupFile(locked()).text;
    expect(() => readBackup((f as (t: string) => string)(text), 'mainnet')).toThrow(re as RegExp);
  });

  it('refuses the other network with a way out', () => {
    expect(() => readBackup(backupFile(locked('testnet')).text, 'mainnet')).toThrow(BackupError);
    expect(() => readBackup(backupFile(locked('testnet')).text, 'mainnet')).toThrow(/Switch the network in the bar/);
  });

  it('merge keeps the copy that is further along', () => {
    const d = locked();
    const paid = { ...d, payment: { method: 'core' as const, txid: 'ab'.repeat(32) } };
    expect(mergeDraft(null, d)).toBe(d);
    expect(mergeDraft(d, paid)).toBe(paid);
    expect(mergeDraft(paid, d)).toBe(paid);
    const other = { ...locked(), id: d.id };
    other.lock = { ...other.lock!, govHash: 'ee'.repeat(32) };
    expect(mergeDraft(d, other).id).not.toBe(d.id);
  });
});

describe("the recovery phrase made for a payment", () => {
  const phrase = { entropy: '0c1e24e5917779d297e14d45f14e1a1a', tag: 'ab'.repeat(20), savedAt: 1 };
  it('never goes into the backup file, which says where it is', () => {
    const base = locked();
    const d: ProposalDraft = {
      ...base,
      paymentPhrase: phrase,
      payment: { method: 'browser', funding: { v: 1, network: 'mainnet', source: { kind: 'payment-phrase', index: 4, tag: phrase.tag }, address: 'Xaddr', govHashRaw: base.lock!.govHashRaw, refundAddress: 'Xrefund', changeToPayer: true, deposits: [], state: 'awaiting-deposit' } },
    };
    const text = backupFile(d).text;
    expect(text).not.toContain(phrase.entropy);
    expect(JSON.parse(text).draft.paymentPhrase).toBeUndefined();
    expect(JSON.parse(text).readme.join(' ')).toContain('That phrase is not in this file');
    // restoring it over the local copy keeps the local phrase
    const restored = readBackup(text, 'mainnet');
    expect(mergeDraft(d, restored).paymentPhrase).toEqual(phrase);
  });

  it('a phrase planted in a backup file is never taken: its author would hold the deposit key', () => {
    const planted = { entropy: 'ff'.repeat(16), tag: 'cd'.repeat(20), savedAt: 1 };
    const o = JSON.parse(backupFile(locked()).text);
    o.draft.paymentPhrase = planted;
    const restored = readBackup(JSON.stringify(o), 'mainnet');
    expect(restored.paymentPhrase).toBeUndefined();
    expect(mergeDraft(null, { ...restored, paymentPhrase: planted }).paymentPhrase).toBeUndefined();
    const local = { ...locked(), id: restored.id };
    expect(mergeDraft(local, { ...restored, paymentPhrase: planted }).paymentPhrase).toBeUndefined();
    expect(mergeDraft({ ...local, paymentPhrase: phrase }, { ...restored, paymentPhrase: planted }).paymentPhrase).toEqual(phrase);
  });

  it('a tab that fell behind can neither replace nor drop the phrase another tab saved', () => {
    const d = { ...locked(), paymentPhrase: phrase };
    expect(staleSaveProblem(d, { ...d, paymentPhrase: undefined }, { ...d, paymentPhrase: { entropy: '11'.repeat(16), tag: 'ef'.repeat(20) } })).toMatch(/payment was set up in another tab/);
    expect(staleSaveProblem(d, d, { ...d, paymentPhrase: { ...phrase, savedAt: 2 } })).toBeNull();
    // the tab that holds the stored phrase may replace it (one that cannot be read, or the one a restored payment needs)
    expect(staleSaveProblem(d, d, { ...d, paymentPhrase: { entropy: '22'.repeat(16), tag: '12'.repeat(20) } })).toBeNull();
  });

  it("a restored copy whose payment is from another phrase does not get this browser's phrase: it asks for those words", () => {
    const base = locked();
    const local = { ...base, paymentPhrase: phrase };
    const imported: ProposalDraft = {
      ...base,
      payment: { method: 'browser', funding: { v: 1, network: 'mainnet', source: { kind: 'payment-phrase', index: 1, tag: '77'.repeat(20) }, address: 'Xa', govHashRaw: base.lock!.govHashRaw, refundAddress: 'Xr', deposits: [], state: 'broadcast', tx: { raw: '00', txid: 'ee'.repeat(32), feeDuffs: '1', changeDuffs: '0', burnDuffs: '100000000' } } },
    };
    // the imported copy wins (it holds the fee transaction)
    expect(mergeDraft(local, imported).payment?.funding?.tx).toBeDefined();
    expect(mergeDraft(local, imported).paymentPhrase).toBeUndefined();
    const same = { ...imported, payment: { ...imported.payment!, funding: { ...imported.payment!.funding!, source: { kind: 'payment-phrase' as const, index: 1, tag: phrase.tag } } } };
    expect(mergeDraft(local, same).paymentPhrase).toEqual(phrase);
  });

  it('stays after the fee only while this browser knows money is waiting at one of its addresses', () => {
    const base = locked();
    const tx = { raw: '00', txid: 'ee'.repeat(32), feeDuffs: '200', changeDuffs: '10000000', burnDuffs: '100000000' };
    const funding = { v: 1 as const, network: 'mainnet' as const, source: { kind: 'payment-phrase' as const, index: 1, tag: phrase.tag }, address: 'Xa', govHashRaw: base.lock!.govHashRaw, refundAddress: 'Xfallback', changeToPayer: true, deposits: [{ txid: 'aa'.repeat(32), vout: 0, value: '110010000', confirmed: true }], state: 'broadcast' as const, tx };
    const d = { ...base, paymentPhrase: phrase, payment: { method: 'browser' as const, funding } };
    // change went to the phrase's fallback address (no ordinary payer): kept, and the amount is known
    expect(phraseLeftoverDuffs(feePaid(d, tx.txid))).toBe(10_000_000n);
    expect(feePaid(d, tx.txid).paymentPhrase).toEqual(phrase);
    // change went back to the payer: dropped
    const toPayer = { ...d, payment: { method: 'browser' as const, funding: { ...funding, deposits: [{ ...funding.deposits[0]!, from: 'Xpayer' }] } } };
    expect(feePaid(toPayer, tx.txid).paymentPhrase).toBeUndefined();
    // a payment that came too late: kept
    const late = { ...toPayer, payment: { method: 'browser' as const, funding: { ...toPayer.payment.funding, lateDeposits: [{ txid: 'bb'.repeat(32), vout: 0, value: '500000' }] } } };
    expect(phraseLeftoverDuffs(late)).toBe(500_000n);
    expect(feePaid(late, tx.txid).paymentPhrase).toEqual(phrase);
    // a restored copy that is already paid never gets this browser's phrase back, unless money is known to wait at its addresses
    expect(mergeDraft({ ...base, paymentPhrase: phrase }, feePaid(toPayer, tx.txid)).paymentPhrase).toBeUndefined();
    const waiting = feePaid(d, tx.txid);
    const furtherAlong = { ...waiting, paymentPhrase: undefined, submission: { publishedAt: 1 } } as unknown as ProposalDraft;
    expect(mergeDraft(waiting, furtherAlong).submission).toBeDefined();
    expect(mergeDraft(waiting, furtherAlong).paymentPhrase).toEqual(phrase);
  });

  it('leaves this browser once the fee is paid, by either way', () => {
    const d = { ...locked(), paymentPhrase: phrase, payment: { method: 'browser' as const } };
    const paid = feePaid(d, 'ab'.repeat(32));
    expect(paid.paymentPhrase).toBeUndefined();
    expect(paid.payment).toEqual({ method: 'browser', txid: 'ab'.repeat(32) });
    expect(feePaid({ ...d, payment: undefined }, 'cd'.repeat(32), 'core')).toMatchObject({ payment: { method: 'core', txid: 'cd'.repeat(32) } });
    expect('paymentPhrase' in feePaid(d, 'ab'.repeat(32))).toBe(false);
  });
});

describe('deposit index', () => {
  it('a random free index within the scan gap, then the next free one; never a used one', () => {
    const at = (i: number) => `addr${i}`;
    const d = (a: string) => ({ ...newDraft('mainnet'), payment: { method: 'browser' as const, funding: { address: a } as never } });
    expect(nextDepositIndex([], at, 20, () => 0)).toBe(0);
    expect(nextDepositIndex([], at, 20, () => 0.999)).toBe(19);
    expect(nextDepositIndex([d('addr0'), d('addr1'), d('addr3')], at, 4, () => 0)).toBe(2);
    expect(nextDepositIndex([d('addr0'), d('addr1'), d('addr2')], at, 3, () => 0.5)).toBe(3);
    for (let k = 0; k < 50; k++) expect(nextDepositIndex([d('addr5')], at)).not.toBe(5);
  });

  it('pay-now problems: expired, or a single payment past its voting deadline', () => {
    const l = locked().lock!;
    expect(payNowProblem(l, null, now, 1662)).toBeNull();
    expect(payNowProblem(l, 2_575_480 - 1662 - 100, now, 1662)).toBeNull();
    expect(payNowProblem(l, 2_575_480 - 1662, now, 1662)).toMatch(/voting deadline/);
    expect(payNowProblem({ ...l, superblocks: [2_575_480, 2_592_096] }, 2_575_480, now, 1662)).toBeNull();
    expect(payNowProblem(l, null, l.endEpoch, 1662)).toMatch(/end date/);
  });

  it('a backup made after the fee transaction was built says not to pay again and carries its txid', () => {
    const d = { ...locked(), payment: { method: 'browser' as const, funding: { address: 'yX', source: { kind: 'seed', index: 0 }, network: 'mainnet', govHashRaw: 'x', refundAddress: 'y', deposits: [], state: 'building', v: 1, tx: { txid: 'ef'.repeat(32) } } as never } };
    expect(backupMilestone(d)).toBe('signed');
    const o = JSON.parse(backupFile(d).text);
    expect(o.collateralTxid).toBe('ef'.repeat(32));
    expect(o.readme.join(' ')).toMatch(/DO NOT PAY AGAIN/);
    expect(o.commands.submit).toContain('ef'.repeat(32));
  });
});

const funding = (state: string, extra: object = {}) =>
  ({ address: 'yX', source: { kind: 'session', index: 0, identityId: 'BOB' }, network: 'mainnet', govHashRaw: 'x', refundAddress: 'y', deposits: [], state, v: 1, ...extra }) as never;

describe('privacy: a draft belongs to the sign-in that started it', () => {
  it('signed out, no draft is visible; signed in, only your own (and an ownerless old one)', () => {
    const mine = newDraft('mainnet', 1, 'ALICE');
    const theirs = newDraft('mainnet', 1, 'BOB');
    const old = newDraft('mainnet', 1);
    for (const d of [mine, theirs, old]) {
      expect(draftVisibleTo(d, null)).toBe(false);
      expect(draftVisibleTo(d, undefined)).toBe(false);
    }
    expect(draftVisibleTo(mine, 'ALICE')).toBe(true);
    expect(draftVisibleTo(theirs, 'ALICE')).toBe(false);
    expect(draftVisibleTo(old, 'ALICE')).toBe(true);
  });

  it('an old draft without an owner belongs to the identity it names, or its deposit key\'s', () => {
    expect(draftOwner({ ...newDraft('mainnet'), identityId: 'BOB' })).toBe('BOB');
    expect(draftOwner({ ...locked(), payment: { method: 'browser', funding: funding('awaiting-deposit') } })).toBe('BOB');
    expect(draftVisibleTo({ ...newDraft('mainnet'), identityId: 'BOB' }, 'ALICE')).toBe(false);
    expect(draftOwner({ ...newDraft('mainnet', 1, 'ALICE'), identityId: 'BOB' })).toBe('ALICE');
  });

  it("restoring a backup never replaces another owner's copy", () => {
    const theirs = { ...locked(), owner: 'BOB' };
    const merged = mergeDraft(theirs, { ...theirs, owner: 'ALICE' });
    expect(merged.owner).toBe('ALICE');
    expect(merged.id).not.toBe(theirs.id);
    expect(mergeDraft(theirs, { ...theirs, payment: { method: 'core' } }).id).toBe(theirs.id);
    // a deposit address reserved after Back stays reserved when an older backup is restored over it
    const unlocked = { ...newDraft('mainnet', 1, 'ALICE'), retiredDeposits: ['yX'] };
    const older = { ...locked(), id: unlocked.id, owner: 'ALICE' };
    expect(mergeDraft(unlocked, older).retiredDeposits).toEqual(['yX']);
    expect(mergeDraft(unlocked, older).lock).toBeDefined();
  });
});

describe('back from Pay the fee to Review', () => {
  it('is open until a fee transaction exists', () => {
    const d = locked();
    expect(canUnlock(newDraft('mainnet'))).toBe(false);
    expect(canUnlock(d)).toBe(true);
    expect(canUnlock({ ...d, payment: { method: 'core' } })).toBe(true);
    expect(canUnlock({ ...d, payment: { method: 'browser', funding: funding('awaiting-deposit') } })).toBe(true);
    expect(canUnlock({ ...d, payment: { method: 'browser', funding: funding('building', { tx: { txid: 'ef'.repeat(32) } }) } })).toBe(false);
    expect(canUnlock({ ...d, payment: { method: 'browser', funding: funding('broadcast') } })).toBe(false);
    expect(canUnlock({ ...d, payment: { method: 'core', txid: 'ab'.repeat(32) } })).toBe(false);
    // money already reached the deposit address (too little, or waiting for InstantSend): it is meant for these details
    const dep = { txid: 'cd'.repeat(32), vout: 0, value: '50000000' };
    expect(canUnlock({ ...d, payment: { method: 'browser', funding: funding('awaiting-deposit', { deposits: [{ ...dep, confirmed: false }] }) } })).toBe(false);
    expect(canUnlock({ ...d, payment: { method: 'browser', funding: funding('awaiting-deposit', { lateDeposits: [dep] }) } })).toBe(false);
  });

  it('drops the lock, the payment choice and the stale backup, and keeps what was typed', () => {
    const d = { ...locked(), owner: 'ALICE', inputs: { ...newDraft('mainnet').inputs, name: 'draft-test' }, backup: { at: 1, milestone: 'deposit' as const }, payment: { method: 'browser' as const, funding: funding('awaiting-deposit') } };
    const u = unlockDraft(d);
    expect(draftStage(u)).toBe('edit');
    expect(u.editStep).toBe(2);
    expect(u.lock).toBeUndefined();
    expect(u.payment).toBeUndefined();
    expect(u.backup).toBeUndefined();
    expect(u.inputs.name).toBe('draft-test');
    expect(u.owner).toBe('ALICE');
    // the shown deposit address stays reserved: a late payment to it never funds the changed proposal
    expect(u.retiredDeposits).toEqual(['yX']);
    expect(nextDepositIndex([u], (i) => (i === 0 ? 'yX' : `a${i}`), 1)).toBe(1);
    expect(unlockDraft({ ...u, lock: d.lock, payment: { method: 'browser', funding: funding('awaiting-deposit', { address: 'yZ' }) } }).retiredDeposits).toEqual(['yX', 'yZ']);
    expect(() => unlockDraft({ ...d, payment: { method: 'core', txid: 'ab'.repeat(32) } })).toThrow(/can no longer be changed/);
  });
});

describe('saves from a tab that fell behind', () => {
  const dep = { txid: 'cd'.repeat(32), vout: 0, value: '150000000', confirmed: true };
  const tx = { raw: '00', txid: 'ef'.repeat(32), feeDuffs: '1', changeDuffs: '0', burnDuffs: '100000000' };
  const base = () => ({ ...locked(), owner: 'ALICE' });
  const at = (d: ProposalDraft, f: object) => ({ ...d, payment: { method: 'browser' as const, funding: funding('awaiting-deposit', f) } });

  it('passes when nothing moved on, and refuses another owner, a changed lock, a dropped fee transaction or deposit', () => {
    const d = base();
    expect(staleSaveProblem(null, d, d)).toMatch(/discarded in another tab/);
    expect(staleSaveProblem(d, d, { ...d, editStep: 2 })).toBeNull();
    expect(staleSaveProblem({ ...d, owner: 'BOB' }, d, d)).toMatch(/another sign-in/);
    expect(staleSaveProblem(unlockDraft(d), d, d)).toMatch(/changed in another tab/);
    const paid = at(d, { deposits: [dep], tx, state: 'building' });
    expect(staleSaveProblem(paid, d, at(d, {}))).toMatch(/paid in another tab/);
    const deposited = at(d, { deposits: [dep] });
    expect(staleSaveProblem(deposited, d, unlockDraft(at(d, {})))).toMatch(/arrived in another tab/);
    expect(staleSaveProblem(deposited, deposited, at(d, { deposits: [dep, { ...dep, vout: 1 }] }))).toBeNull();
    // the same number of payments, but not the same ones: still refused
    expect(staleSaveProblem(deposited, deposited, at(d, { deposits: [{ ...dep, txid: 'ab'.repeat(32) }] }))).toMatch(/arrived in another tab/);
    // a payment moved from deposits to late deposits is still there
    expect(staleSaveProblem(deposited, deposited, at(d, { deposits: [], lateDeposits: [dep] }))).toBeNull();
  });

  it("lets through the deposit runner's own reset after the network refused its fee transaction", () => {
    const d = base();
    const built = at(d, { deposits: [dep], tx, state: 'building' });
    const reset = at(d, { deposits: [], rejected: [tx.txid] });
    expect(staleSaveProblem(built, built, reset)).toBeNull();
    // after the reset the lists are empty until the address is scanned again, but Back stays closed
    expect(canUnlock(reset)).toBe(false);
    // a late deposit another tab recorded meanwhile is dropped by the reset (the rescan finds it again); Back still stays closed
    const late = at(d, { deposits: [dep], tx, state: 'building', lateDeposits: [{ ...dep, vout: 1 }] });
    expect(staleSaveProblem(late, built, reset)).toBeNull();
    expect(canUnlock(reset)).toBe(false);
    // a tab still holding a copy from before the payment can neither save over the reset nor go back
    const before = at(d, {});
    expect(staleSaveProblem(reset, before, { ...before, backup: { at: 1, milestone: 'deposit' } })).toMatch(/arrived in another tab/);
    expect(staleSaveProblem(reset, before, unlockDraft(before))).toMatch(/arrived in another tab/);
    // a stale copy that only lacks the transaction is no reset
    expect(staleSaveProblem(built, built, at(d, { deposits: [] }))).toMatch(/paid in another tab/);
  });
});

describe('discarding a proposal in progress', () => {
  const dep = { txid: 'cd'.repeat(32), vout: 0, value: '150000000', confirmed: true };
  const at = (d: ProposalDraft, f: object) => ({ ...d, payment: { method: 'browser' as const, funding: funding('awaiting-deposit', f) } });

  it('is offered only while no money is on its way', () => {
    const d = locked();
    expect(canDiscard(newDraft('mainnet'))).toBe(true);
    expect(canDiscard(d)).toBe(true);
    expect(canDiscard({ ...d, payment: { method: 'core' } })).toBe(true);
    expect(canDiscard(at(d, {}))).toBe(true);
    expect(canDiscard(at(d, { deposits: [dep] }))).toBe(false);
    expect(canDiscard(at(d, { rejected: ['ef'.repeat(32)] }))).toBe(false);
    expect(canDiscard(at(d, { tx: { txid: 'ef'.repeat(32) } }))).toBe(false);
    expect(canDiscard({ ...d, payment: { method: 'core', txid: 'ab'.repeat(32) } })).toBe(false);
  });

  it('removes only that draft, only for its owner, and keeps the deposit addresses it showed reserved', () => {
    const st = memStorage();
    const s = draftStore(st);
    const a = { ...at(locked(), { address: 'yA' }), owner: 'ALICE', retiredDeposits: ['yOld'] };
    const b = newDraft('mainnet', 2, 'ALICE');
    s.save(a);
    s.save(b);
    expect(() => s.discard(a.id, 'BOB')).toThrow(/belongs to another sign-in/);
    expect(s.load(a.id)).not.toBeNull();
    expect(s.discard(a.id, 'ALICE')).toBe(true);
    expect(s.load(a.id)).toBeNull();
    expect(s.load(b.id)).not.toBeNull();
    expect(s.reserved()).toEqual(['yA', 'yOld']);
    expect(s.discard(a.id, 'ALICE')).toBe(false);
    expect(s.discard(b.id, 'ALICE')).toBe(true);
    expect(s.reserved()).toEqual(['yA', 'yOld']);
    expect(nextDepositIndex([], (i) => ['yA', 'yOld', 'yC'][i] ?? `z${i}`, 3, () => 0, s.reserved())).toBe(2);
    // the stored copy decides: one that money reached meanwhile is kept
    const paid = { ...at(locked(), { deposits: [dep] }), owner: 'ALICE' };
    s.save(paid);
    expect(() => s.discard(paid.id, 'ALICE')).toThrow(/money for it is on its way/);
    expect(s.load(paid.id)).not.toBeNull();
    // malformed fields never break a discard or reserve junk
    const odd = { ...newDraft('mainnet', 3, 'ALICE'), retiredDeposits: 'yZ' as unknown as string[] };
    s.save(odd);
    expect(s.discard(odd.id, 'ALICE')).toBe(true);
    expect(s.reserved()).toEqual(['yA', 'yOld']);
    st.setItem('govhub.reservedDepositAddresses', '{junk');
    expect(s.reserved()).toEqual([]);
  });

  it('a wizard in another tab cannot bring a discarded draft back, unless it records money', () => {
    const d = { ...locked(), owner: 'ALICE' };
    expect(staleSaveProblem(null, d, { ...d, editStep: 1 })).toMatch(/discarded in another tab/);
    expect(staleSaveProblem(null, d, at(d, { deposits: [dep] }))).toBeNull();
    expect(staleSaveProblem(null, d, { ...d, payment: { method: 'core', txid: 'ab'.repeat(32) } })).toBeNull();
  });
});

describe('continuing a proposal with a different sign-in', () => {
  const W = 'WALLET_IDENTITY';
  const S = 'SEED_IDENTITY';
  const t0 = 1_800_000_000_000;

  it('reproduces the report: started with one sign-in, opened with another, it is locked out', () => {
    const d = { ...locked(), owner: W };
    expect(draftOpenableBy(d, S, t0)).toBe(false);
  });

  it('a hand-off by its owner lets the next sign-in take it over, and only that one', () => {
    const d = handOff({ ...locked(), owner: W }, W, t0);
    expect(draftOpenableBy(d, S, t0 + 60_000)).toBe(true);
    const taken = takeHandoff(d, S, t0 + 60_000)!;
    expect(taken.owner).toBe(S);
    expect(taken.handoff).toBeUndefined();
    expect(draftOwner(taken)).toBe(S);
    // now the new sign-in's own: the old one, and anyone else, no longer see it
    expect(draftOpenableBy(taken, W, t0 + 60_000)).toBe(false);
    expect(draftOpenableBy(taken, 'SOMEONE_ELSE', t0 + 60_000)).toBe(false);
    expect(takeHandoff(taken, 'SOMEONE_ELSE', t0 + 60_000)).toBeNull();
  });

  it('while handed off, only its link opens it: the next sign-in does not see it listed, nor can it discard it', () => {
    const d = handOff({ ...locked(), owner: W }, W, Date.now());
    expect(draftOpenableBy(d, S)).toBe(true);
    expect(draftVisibleTo(d, S)).toBe(false);
    const store = draftStore(memStorage());
    store.save(d);
    expect(() => store.discard(d.id, S)).toThrow(/another sign-in/);
  });

  it('expires, and is only for the owner, and never once a payment from this sign-in has started', () => {
    const d = handOff({ ...locked(), owner: W }, W, t0);
    expect(draftOpenableBy(d, S, t0 + HANDOFF_MS + 1)).toBe(false);
    expect(takeHandoff(d, S, t0 + HANDOFF_MS + 1)).toBeNull();
    expect(() => handOff({ ...locked(), owner: W }, S, t0)).toThrow(/only its owner/);
    const paying = { ...locked(), owner: W, payment: { method: 'browser' as const, funding: funding('awaiting-deposit') } };
    expect(canHandOff(paying)).toBe(false);
    expect(() => handOff(paying, W, t0)).toThrow(/payment from this sign-in has started/);
    expect(canHandOff({ ...locked(), owner: W, payment: { method: 'core' as const, txid: 'ab'.repeat(32) } })).toBe(false);
    // while Dash Core is chosen its gobject prepare may have paid: the way to pay is changed first (which asks)
    expect(canHandOff({ ...locked(), owner: W, payment: { method: 'core' as const } })).toBe(false);
    expect(canHandOff({ ...locked(), owner: W })).toBe(true);
    // a deposit address shown and then retired by Back to Review still came from this sign-in's keys
    const retired = { ...locked(), owner: W, retiredDeposits: ['yXretiredDepositAddress'] };
    expect(canHandOff(retired)).toBe(false);
    expect(() => handOff(retired, W, t0)).toThrow(/payment from this sign-in has started/);
  });

  it('an open hand-off no longer applies once its owner comes back and starts paying, and the owner closes it', () => {
    const d = handOff({ ...locked(), owner: W }, W, t0);
    const funded = { ...d, payment: { method: 'browser' as const, funding: funding('awaiting-deposit') } };
    expect(draftOpenableBy(funded, 'THIRD', t0 + 60_000)).toBe(false);
    expect(takeHandoff(funded, 'THIRD', t0 + 60_000)).toBeNull();
    const txid = { ...d, payment: { method: 'core' as const, txid: 'ab'.repeat(32) } };
    expect(draftOpenableBy(txid, 'THIRD', t0 + 60_000)).toBe(false);
    expect(takeHandoff(txid, 'THIRD', t0 + 60_000)).toBeNull();
    const closed = closeHandoff(d, W)!;
    expect(closed.handoff).toBeUndefined();
    expect(closed.owner).toBe(W);
    expect(draftOpenableBy(closed, 'THIRD', t0 + 60_000)).toBe(false);
    expect(closeHandoff(d, 'THIRD')).toBeNull();
    expect(closeHandoff(closed, W)).toBeNull();
  });
});

