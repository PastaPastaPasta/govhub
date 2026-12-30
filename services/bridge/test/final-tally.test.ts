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
import { compareWithCore, computeAll, storeTally, type ComputedTally, type CoreComparison } from '../src/tally.ts';
import { FakePlatform, MAINNET, packed } from './fake-platform.ts';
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
  });

  /** A bridge that misses three of the votes Core holds on `prop` (the fixture's votes are each masternode's current one). */
  function world(env: Record<string, string> = {}) {
    const b = new Bridge(loadConfig({ PUBLISH: '0', CORE_NETWORK: 'mainnet' }), new Database(archive));
    const snap = latestSnapshot(b.db)!;
    b.ingest.height = snap.height;
    b.govInfo = GOV_INFO;
    b.nextBudgetDuffs = 682826378160;
    b.lastRun = computeAll(b.db, b.ingest.lists.load(snap.listHash)!, snap.height, GOV_INFO, b.nextBudgetDuffs, FIXTURE_NOW);
    // the fixture list is a subset, so its threshold differs from the recorded one
    b.lastRun.coreThreshold = b.lastRun.threshold;
    const cfg = loadConfig({ GOV_CONTRACT_ID: 'x', BRIDGE_IDENTITY_KEY_FILE: '/dev/null', MIN_COLLATERAL_CONFS: '6', TALLY_PUBLISH_INTERVAL_S: '0', ...env });
    const fake = new FakePlatform(MAINNET);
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

  it('votes counted before the end that Core was never asked about hold the final tally; records after the end do not', async () => {
    const w = world();
    w.block('agrees');
    await w.publish();
    w.receive([early!]);
    w.block('gone');
    w.expire();
    expect((await w.publish()).finalsHeld).toBe(1);
    // the same record, made after the end: Core takes no votes then
    w.b.db.prepare('UPDATE tallies SET computed_at = ? WHERE id = (SELECT MAX(id) FROM tallies)').run(w.end + 1);
    expect([(await w.publish()).finalsHeld, w.doc()?.revision]).toEqual([0, 1]);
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
  });
});
