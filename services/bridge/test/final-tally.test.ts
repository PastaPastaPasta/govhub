// The final tally of an ended proposal: the last tally Core agreed with, never an entry from before a hold, and its correction.
import Database from 'better-sqlite3';
import { hexToBytes } from '@govhub/verify';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApi } from '../src/api/server.ts';
import { Bridge } from '../src/bridge.ts';
import { loadConfig } from '../src/config.ts';
import { parseRawVote } from '../src/core/govparse.ts';
import { latestSnapshot } from '../src/mnlist.ts';
import { proposalView } from '../src/proposal.ts';
import type { PlatformClient } from '../src/publish/platform.ts';
import { finalTallyProps, Publisher } from '../src/publish/publisher.ts';
import { compareWithCore, computeAll, storeTally, tallySetEntry, type ComputedTally, type CoreComparison } from '../src/tally.ts';
import { FakePlatform, LEGACY, MAINNET, packed, type Schemas } from './fake-platform.ts';
import { votesFixture } from './helpers.ts';
import { FIXTURE_NOW, fixtureBridge, GOV_INFO } from './world.ts';

const funding = (t: ComputedTally) => ({ YesCount: t.weighted.yes, NoCount: t.weighted.no, AbstainCount: t.weighted.abstain, AbsoluteYesCount: t.absoluteYes });

describe('final tally of a proposal that expired while its tally was held (mainnet aaf6cfcd…, 2026-12-25)', () => {
  const vf = votesFixture();
  const prop = vf.proposals.find((p) => p.votes.length >= 4)!;
  const [early, missedA, missedB] = prop.votes.map((v) => parseRawVote(hexToBytes(v.rawHex)));
  const missed = [missedA!, missedB!];

  // the signatures are checked once: every test works on a copy of the archive
  let coreTally: ComputedTally;
  let archive: Buffer;
  beforeAll(async () => {
    coreTally = (await fixtureBridge()).lastRun!.tallies.find((t) => t.govHash === prop.govHash)!;
    const b = await fixtureBridge({}, new Set([early!.hash, ...missed.map((v) => v.hash)]));
    // the time of the recorded tallies: before the proposal ends (storeTally stamps the real time)
    b.db.prepare('UPDATE tallies SET computed_at = ?').run(FIXTURE_NOW);
    archive = b.db.serialize();
  }, 60_000);

  /** A bridge that misses three of the votes Core holds on `prop` (the fixture's votes are each masternode's current one). */
  function world(env: Record<string, string> = {}, schemas: Schemas = MAINNET) {
    const b = new Bridge(loadConfig({ PUBLISH: '0', CORE_NETWORK: 'mainnet' }), new Database(archive));
    const snap = latestSnapshot(b.db)!;
    b.ingest.height = snap.height;
    b.govInfo = GOV_INFO;
    b.nextBudgetDuffs = 682826378160;
    b.lastRun = computeAll(b.db, b.ingest.lists.load(snap.listHash)!, snap.height, GOV_INFO, b.nextBudgetDuffs, FIXTURE_NOW);
    // the fixture list is a subset, so its threshold differs from the recorded one
    b.lastRun.coreThreshold = b.lastRun.threshold;
    const cfg = loadConfig({ GOV_CONTRACT_ID: 'x', BRIDGE_IDENTITY_KEY_FILE: '/dev/null', MIN_COLLATERAL_CONFS: '6', TALLY_PUBLISH_INTERVAL_S: '0', ...env });
    const fake = new FakePlatform(schemas);
    const pub = new Publisher(b.db, fake as unknown as PlatformClient, cfg);
    const coreSet = new Set(coreTally.counted.map((v) => v.hash));
    const comparisons = new Map<string, CoreComparison>();
    const agree = (t: ComputedTally) => compareWithCore(t, funding(t), new Set(t.counted.map((v) => v.hash)));
    for (const t of b.lastRun.tallies) comparisons.set(t.govHash, agree(t));
    const run = b.lastRun!;
    const list = b.ingest.lists.load(run.listHash)!;
    const row = b.db.prepare('SELECT data_hex FROM gov_objects WHERE hash = ?').get(prop.govHash) as { data_hex: string };
    const end = proposalView(row.data_hex)!.endEpoch;
    const stamp = (at: number) => b.db.prepare('UPDATE tallies SET computed_at = ? WHERE id = (SELECT MAX(id) FROM tallies)').run(at);
    /** A block: one more height, the bridge's tally of the proposal, and Core's answer about it. */
    const block = (core: 'full' | 'agrees' | 'gone', at = end - 600) => {
      run.height += 5;
      const next = computeAll(b.db, list, run.height, b.govInfo!, b.nextBudgetDuffs, FIXTURE_NOW);
      run.tallies = next.tallies;
      const t = run.tallies.find((x) => x.govHash === prop.govHash)!;
      const cmp = core === 'gone' ? null : core === 'full' ? compareWithCore(t, funding(coreTally), coreSet) : agree(t);
      if (storeTally(b.db, t, cmp)) stamp(at);
      if (cmp) comparisons.set(prop.govHash, cmp);
      return t;
    };
    const publish = () => pub.publish(run, comparisons, b.cycles(run));
    const expire = () => {
      run.height += 5;
      b.db.prepare('UPDATE gov_objects SET in_core = 0 WHERE hash = ?').run(prop.govHash);
      run.tallies = run.tallies.filter((t) => t.govHash !== prop.govHash);
    };
    const receive = (votes: ReadonlyArray<ReturnType<typeof parseRawVote>>) => {
      for (const v of votes) b.ingest.archiveVote(v, 'govdat', run.height, FIXTURE_NOW - 400);
      b.ingest.verifyPendingVotes();
    };
    const doc = () => fake.docs.get(`tally:${prop.govHash}`);
    return { b, fake, pub, cfg, comparisons, run, end, block, publish, expire, receive, doc };
  }

  /** Published while Core agreed; then a vote arrives, two more are missed, Core disagrees and the tally is held until the end. */
  async function heldThenExpired() {
    const w = world();
    w.block('agrees');
    await w.publish();
    const entry = packed(w.fake).entries.find((e) => e.govHash === prop.govHash)!;
    const publishedAt = w.run.height;
    w.receive([early!]);
    w.block('full');
    const heldAt = w.run.height;
    expect((await w.publish()).held).toBe(1);
    w.block('gone', w.end + 670);
    w.expire();
    return { ...w, entry, publishedAt, heldAt };
  }

  it('does not publish the entry from before the hold as the final result, and says that it waits', async () => {
    const { b, fake, publish, doc } = await heldThenExpired();
    const s = await publish();
    expect(doc()).toBeUndefined();
    expect([s.finalsHeld, s.held, s.failed]).toEqual([1, 0, 0]);
    expect(b.db.prepare('SELECT finalized_at FROM tally_set_entries WHERE gov_hash = ?').get(prop.govHash)).toEqual({ finalized_at: null });
    const before = fake.writes.length;
    expect((await publish()).finalsHeld).toBe(1);
    expect(fake.writes.length).toBe(before);
  });

  it('publishes the tally Core had at the end once the missing votes are imported, and serves the votes behind it', async () => {
    const { b, fake, publish, doc, receive, heldAt } = await heldThenExpired();
    await publish();
    // one of the two is not enough
    receive([missedA!]);
    expect((await publish()).finalsHeld).toBe(1);
    expect(doc()).toBeUndefined();
    receive([missedB!]);
    const s = await publish();
    expect([s.finalsHeld, s.created, s.failed]).toEqual([0, 1, 0]);
    expect(doc()!.data).toMatchObject({
      asOfHeight: BigInt(heldAt), yesWeighted: BigInt(coreTally.weighted.yes), noWeighted: BigInt(coreTally.weighted.no), abstainWeighted: BigInt(coreTally.weighted.abstain),
      yesCount: BigInt(coreTally.unweighted.yes), noCount: BigInt(coreTally.unweighted.no), abstainCount: BigInt(coreTally.unweighted.abstain), margin: BigInt(coreTally.margin), rank: 0n, inNextBudget: false,
    });
    expect(Buffer.from(doc()!.data.voteSetHash as Uint8Array).toString('hex')).toBe(coreTally.voteSetHash);
    const r = (await (await createApi(b).request(`/v1/proposals/${prop.govHash}/votes?height=${heldAt}`)).json()) as any;
    expect([r.voteSetHash, r.count, r.yesWeighted]).toEqual([coreTally.voteSetHash, coreTally.counted.length, coreTally.weighted.yes]);
    const before = fake.writes.length;
    await publish();
    expect(fake.writes.length).toBe(before);
  });

  it('keeps what Core last counted while only Core\'s side moves, so a recount is never accepted against an older Core count', async () => {
    const w = world();
    w.block('agrees');
    await w.publish();
    const t = w.block('full');
    const last = () => w.b.db.prepare('SELECT core_yes, mismatch FROM tallies WHERE gov_hash = ? ORDER BY id DESC LIMIT 1').get(prop.govHash) as { core_yes: number; mismatch: string };
    const cmp = w.comparisons.get(prop.govHash)!;
    expect(storeTally(w.b.db, t, cmp)).toBe(false);
    expect(storeTally(w.b.db, t, { ...cmp, core: { ...cmp.core, yes: cmp.core.yes + 1 }, missingSigned: [...cmp.missingSigned, 'f'.repeat(64)] })).toBe(true);
    expect(last().core_yes).toBe(cmp.core.yes + 1);
    w.expire();
    w.receive([early!, ...missed]);
    expect((await w.publish()).finalsHeld).toBe(1);
  });

  it('a newer tally Core agreed with is the final one, not the last published entry (throttle)', async () => {
    const w = world({ TALLY_PUBLISH_INTERVAL_S: '3600' });
    w.block('agrees');
    await w.publish();
    w.receive([early!, ...missed]);
    w.block('full');
    await w.publish();
    expect(packed(w.fake).d.revision).toBe(1); // throttled
    w.block('gone', w.end + 670);
    w.expire();
    const s = await w.publish();
    expect([s.finalsHeld, s.failed]).toEqual([0, 0]);
    expect(w.doc()!.data).toMatchObject({ yesWeighted: BigInt(coreTally.weighted.yes), noWeighted: BigInt(coreTally.weighted.no), rank: 0n });
  });

  it.each([
    ['no later record (a restart: the proposal is gone before the first tally)', null],
    ['a later record made after the end', 700],
    ['a later record made before the end', -600],
  ])('votes that arrived after the last comparison with Core hold the final tally: %s', async (_name, afterEnd) => {
    const w = world();
    // the record is hours older than those votes: an unchanged tally is not stored again
    const recordedAt = Math.max(...prop.votes.map((v) => parseRawVote(hexToBytes(v.rawHex)).time));
    w.block('agrees', recordedAt);
    await w.publish();
    w.receive([early!, ...missed]);
    for (const v of [early!, ...missed]) w.b.db.prepare('UPDATE votes SET time = ? WHERE hash = ?').run(recordedAt + 7200, v.hash);
    if (afterEnd !== null) w.block('gone', w.end + afterEnd);
    w.expire();
    expect((await w.publish()).finalsHeld).toBe(1);
    expect(w.doc()).toBeUndefined();
  });

  it.each([
    ['not checked yet', { sig_status: 'pending', signer_keyid: null }],
    ['by a voting key that is not in the list of the last comparison', { sig_status: 'valid', signer_keyid: '00'.repeat(20) }],
  ])('a later vote the recount cannot count holds the final tally: %s', async (_name, state) => {
    const w = world();
    w.block('agrees', early!.time - 7200);
    await w.publish();
    w.receive([early!]);
    w.b.db.prepare('UPDATE votes SET sig_status = ?, signer_keyid = ? WHERE hash = ?').run(state.sig_status, state.signer_keyid, early!.hash);
    w.expire();
    expect((await w.publish()).finalsHeld).toBe(1);
    expect(w.doc()).toBeUndefined();
  });

  it('a re-stamped entry with no newer votes is final at the height it was published at', async () => {
    const w = world();
    w.block('agrees');
    w.block('agrees'); // nothing changed: no second record
    await w.publish();
    const at = w.run.height;
    w.block('gone', w.end + 670);
    w.expire();
    expect((await w.publish()).finalsHeld).toBe(0);
    expect(w.doc()!.data).toMatchObject({ asOfHeight: BigInt(at), rank: 0n });
  });

  it('recounts a hold where the bridge also counted a vote Core had replaced', async () => {
    const w = world();
    // an older vote of the masternode whose current vote is missed
    w.b.db.prepare(
      `INSERT INTO votes SELECT 'old' || substr(hash, 4), raw_hex, parent_hash, collateral_txid, collateral_n, 2, signal, time - 1000, sig_hex, source, first_seen_height, first_seen_time, 'valid',
         (SELECT voting_keyid FROM mn_list_entries e WHERE e.collateral_txid = v.collateral_txid AND e.collateral_n = v.collateral_n LIMIT 1), pro_tx_hash, checked_height
       FROM (SELECT ? hash, ? raw_hex, ? parent_hash, ? collateral_txid, ? collateral_n, 1 signal, ? time, 'x' sig_hex, 'zmq' source, 1 first_seen_height, 1 first_seen_time, NULL pro_tx_hash, 1 checked_height) v`,
    ).run(missedA!.hash, 'x', prop.govHash, missedA!.outpoint.txid, missedA!.outpoint.n, missedA!.time);
    w.block('agrees');
    await w.publish();
    w.receive([early!]);
    w.block('full');
    expect(w.comparisons.get(prop.govHash)).toMatchObject({ match: false, missingSigned: missed.map((v) => v.hash).sort(), extra: [`old${missedA!.hash.slice(3)}`] });
    w.expire();
    expect((await w.publish()).finalsHeld).toBe(1);
    w.receive(missed);
    expect((await w.publish()).finalsHeld).toBe(0);
    expect(w.doc()!.data.yesWeighted).toBe(BigInt(coreTally.weighted.yes));
  });

  it('stays held when Core counted more votes than a record keeps', async () => {
    const w = world();
    w.block('agrees');
    await w.publish();
    w.receive([early!, ...missed]);
    const t = w.block('full');
    const cmp = w.comparisons.get(prop.govHash)!;
    storeTally(w.b.db, t, { ...cmp, match: false, missingSigned: Array.from({ length: 21 }, (_, i) => String(i).padStart(64, 'f')) });
    w.expire();
    expect((await w.publish()).finalsHeld).toBe(1);
  });

  it('an older contract (one tally per proposal): the held proposal\'s document is not turned into its final tally either', async () => {
    const w = world({}, LEGACY);
    w.block('agrees');
    await w.publish();
    w.receive([early!]);
    w.block('full');
    w.expire();
    expect((await w.publish()).finalsHeld).toBe(1);
    expect(w.doc()!.revision).toBe(1);
    w.receive(missed);
    expect((await w.publish()).finalsHeld).toBe(0);
    expect(w.doc()).toMatchObject({ revision: 2, data: { yesWeighted: BigInt(coreTally.weighted.yes), rank: 0n } });
  });

  it('an archive restored from an old backup leaves a newer final tally on Platform alone', async () => {
    const w = world();
    w.block('agrees');
    await w.publish();
    const newer = finalTallyProps(tallySetEntry(coreTally), w.run.height + 500);
    await w.fake.create('tally', newer);
    w.expire();
    const before = w.fake.writes.length;
    expect((await w.publish()).adopted).toBe(1);
    await w.publish();
    expect(w.doc()).toMatchObject({ revision: 1, data: newer });
    await expect(w.pub.correctFinal(prop.govHash, { write: true })).rejects.toThrow(/newer final tally/);
    expect(w.fake.writes.slice(before).filter((x) => x.type === 'tally')).toEqual([]);
  });

  it('PUBLISH_ON_MISMATCH=1 overrides the hold', async () => {
    const w = await heldThenExpired();
    w.cfg.publish.publishOnMismatch = true;
    expect((await w.publish()).finalsHeld).toBe(0);
    expect(w.doc()!.revision).toBe(1);
  });

  describe('bridge correct-final', () => {
    /** The document an older bridge published: the entry from before the hold, marked as finalized. */
    async function wronglyPublished() {
      const w = await heldThenExpired();
      await w.pub.upsert('tally', prop.govHash, finalTallyProps(w.entry, w.publishedAt), { minIntervalSec: 0 });
      w.b.db.prepare('UPDATE tally_set_entries SET finalized_at = 1 WHERE gov_hash = ?').run(prop.govHash);
      return w;
    }
    const tallies = (w: { b: Bridge }) => w.b.db.prepare('SELECT COUNT(*) n FROM tallies').get();

    it('the publisher leaves a published final alone; the dry run writes nothing; --write replaces once; --restore undoes it', async () => {
      const w = await wronglyPublished();
      w.receive(missed);
      const wrong = { ...w.doc()!.data };
      expect((await w.publish()).finalsHeld).toBe(0);
      expect(w.doc()!.revision).toBe(1);

      await expect(w.pub.correctFinal(prop.govHash, { write: true, restore: true })).rejects.toThrow(/nothing to restore/);

      const [writes, rows] = [w.fake.writes.length, tallies(w)];
      const dry = await w.pub.correctFinal(prop.govHash, { write: false });
      expect(dry).toMatchObject({ result: 'dry-run', revision: 1, current: { yesWeighted: String(w.entry.yesWeighted) }, next: { yesWeighted: String(coreTally.weighted.yes), voteSetHash: coreTally.voteSetHash, asOfHeight: String(w.heldAt) } });
      expect([w.fake.writes.length, tallies(w)]).toEqual([writes, rows]);

      expect(await w.pub.correctFinal(prop.govHash, { write: true })).toMatchObject({ result: 'replaced', revision: 2 });
      expect(w.fake.writes.slice(writes)).toEqual([{ op: 'replace', type: 'tally', key: prop.govHash, revision: 2 }]);
      expect(w.doc()!.data).toMatchObject({ yesWeighted: BigInt(coreTally.weighted.yes), margin: BigInt(coreTally.margin), rank: 0n });
      expect((await w.pub.correctFinal(prop.govHash, { write: true })).result).toBe('unchanged');
      await w.publish();
      expect(w.doc()!.revision).toBe(2);

      expect(await w.pub.correctFinal(prop.govHash, { write: true, restore: true })).toMatchObject({ result: 'replaced', revision: 3 });
      expect(w.doc()!.data).toEqual(wrong);
      await w.publish();
      expect(w.doc()!.revision).toBe(3);
      expect(await w.pub.correctFinal(prop.govHash, { write: true })).toMatchObject({ result: 'replaced', revision: 4 });
    });

    it('refuses without the votes, for a proposal with no published final, and when Platform has another revision', async () => {
      const w = await wronglyPublished();
      await expect(w.pub.correctFinal(prop.govHash, { write: true })).rejects.toThrow(/2 signed votes missing/);
      w.receive(missed);
      await expect(w.pub.correctFinal(w.run.tallies[0]!.govHash, { write: true })).rejects.toThrow(/nothing to correct/);
      w.doc()!.revision = 7;
      const before = w.fake.writes.length;
      await expect(w.pub.correctFinal(prop.govHash, { write: true })).rejects.toThrow(/not touching it/);
      expect(w.fake.writes.length).toBe(before);
    });

    it('a write that landed although it failed: the next command acts on what Platform has, in both directions', async () => {
      const w = await wronglyPublished();
      w.receive(missed);
      const replace = w.fake.replace.bind(w.fake);
      const failAfterLanding = () => {
        w.fake.replace = async (...a) => (await replace(...a), Promise.reject(new Error('unexpected answer')));
      };
      failAfterLanding();
      await expect(w.pub.correctFinal(prop.govHash, { write: true })).rejects.toThrow(/unexpected answer/);
      w.fake.replace = replace;
      expect(await w.pub.correctFinal(prop.govHash, { write: true, restore: true })).toMatchObject({ result: 'replaced', revision: 3 });
      await w.pub.correctFinal(prop.govHash, { write: true });
      failAfterLanding();
      await expect(w.pub.correctFinal(prop.govHash, { write: true, restore: true })).rejects.toThrow(/unexpected answer/);
      w.fake.replace = replace;
      expect(await w.pub.correctFinal(prop.govHash, { write: true })).toMatchObject({ result: 'replaced', revision: 6 });
      expect(w.doc()!.data.yesWeighted).toBe(BigInt(coreTally.weighted.yes));
    });

    it('catches up with a write that landed before the archive recorded it, and can still be undone', async () => {
      const w = await wronglyPublished();
      w.receive(missed);
      const rec = w.b.db.prepare("SELECT * FROM platform_docs WHERE doc_type = 'tally'").get() as { revision: number; content_hash: string; content_json: string };
      await w.pub.correctFinal(prop.govHash, { write: true });
      w.b.db.prepare("UPDATE platform_docs SET revision = ?, content_hash = ?, content_json = ? WHERE doc_type = 'tally'").run(rec.revision, rec.content_hash, rec.content_json);
      const before = w.fake.writes.length;
      await expect(w.pub.correctFinal(prop.govHash, { write: true, restore: true })).rejects.toThrow(/not touching it/);
      expect(await w.pub.correctFinal(prop.govHash, { write: false })).toMatchObject({ result: 'unchanged', revision: 2 });
      expect(await w.pub.correctFinal(prop.govHash, { write: true })).toMatchObject({ result: 'unchanged', revision: 2 });
      expect(w.fake.writes.length).toBe(before);
      expect(await w.pub.correctFinal(prop.govHash, { write: true, restore: true })).toMatchObject({ result: 'replaced', revision: 3 });
      // the same for an interrupted rollback: the same command again records it
      w.b.db.prepare("UPDATE platform_docs SET revision = 2 WHERE doc_type = 'tally'").run();
      expect(await w.pub.correctFinal(prop.govHash, { write: true, restore: true })).toMatchObject({ result: 'unchanged', revision: 3 });
      expect(await w.pub.correctFinal(prop.govHash, { write: true })).toMatchObject({ result: 'replaced', revision: 4 });
    });
  });
});
