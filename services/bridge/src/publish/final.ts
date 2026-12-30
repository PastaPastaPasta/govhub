// Which numbers a proposal ended with. Core deletes an expired proposal, so nobody can be asked afterwards: the answer has to come
// from what the archive recorded while the proposal was still there.
//  - The last tally compared with Core is counted again, from the votes archived by now, at the same height and masternode list. It
//    is the final one only if the result is exactly the counts and the vote set Core had then. It can be newer than the last
//    published entry (TALLY_PUBLISH_INTERVAL_S).
//  - If Core disagreed at the end (the bridge misses a vote), the published entry dates from before the hold and is no final tally.
//    The bridge waits, until the missing votes are imported (`bridge backfill --govdat`).
//  - Votes that arrived after the last comparison (the bridge restarted, or could not ask Core) also show in the recount: Core's
//    count with them is not known, so the bridge waits as well.
// Not covered: votes cast while the bridge was down until after Core deleted the proposal. Nothing in the archive shows them.
import { VOTE_SIGNAL, type TallySetEntry } from '@govhub/verify';
import type { DB, TallyRow } from '../archive/db.ts';
import { nowS } from '../log.ts';
import type { MnListCache } from '../mnlist.ts';
import { compareWithCore, tallyProposal, tallySetEntry, type ComputedTally, type CoreComparison } from '../tally.ts';

export interface Recount {
  tally: ComputedTally;
  cmp: CoreComparison;
}
/** `recount`: only when it settled a record Core disagreed with; readers need it stored to recount the document. */
export type EndedTally = { entry: TallySetEntry; asOfHeight: number; recount?: Recount } | { held: string };

/** The last tally of an ended proposal, or null when the archive knows nothing beyond what was `published`. */
export function endedTally(db: DB, lists: MnListCache, govHash: string, published: { asOfHeight: number; voteSetHash: string }): EndedTally | null {
  // records without a comparison are normal after the end: Core drops the proposal before the bridge notices
  const last = db.prepare('SELECT * FROM tallies WHERE gov_hash = ? AND core_match IS NOT NULL ORDER BY id DESC LIMIT 1').get(govHash) as TallyRow | undefined;
  // a set re-stamped at a newer height has the same votes; other votes mean that this archive (restored, or new) is behind
  if (!last || (last.as_of_height < published.asOfHeight && last.vote_set_hash !== published.voteSetHash)) return null;
  const r = recount(db, lists, last);
  if ('held' in r) return r;
  return { entry: tallySetEntry(r.tally), asOfHeight: Math.max(last.as_of_height, published.asOfHeight), ...(last.core_match === 1 ? {} : { recount: r }) };
}

/** Counts a compared record again and compares it with what Core reported then. */
function recount(db: DB, lists: MnListCache, row: TallyRow): Recount | { held: string } {
  const at = `at block ${row.as_of_height}`;
  const m = JSON.parse(row.mismatch ?? '{"missingSigned":0,"extra":0,"missingSample":[],"extraSample":[]}') as { missingSigned: number; extra: number; missingSample: string[]; extraSample: string[] };
  const set = db.prepare('SELECT vote_hashes FROM vote_sets WHERE gov_hash = ? AND vote_set_hash = ?').get(row.gov_hash, row.vote_set_hash) as { vote_hashes: string } | undefined;
  const list = lists.load(row.list_hash);
  // a record keeps at most 20 hashes of each kind: beyond that Core's set is not known exactly
  if (!set || !list || m.missingSample.length < m.missingSigned || m.extraSample.length < m.extra) return { held: `Core's vote set ${at} was not recorded in full` };
  const core = new Set(JSON.parse(set.vote_hashes) as string[]);
  for (const h of m.extraSample) core.delete(h);
  for (const h of m.missingSample) core.add(h);

  // Counted as of now, not as of `computed_at`: unchanged tallies are not stored again, so the record can be hours older than the
  // last comparison, and a count as of then drops later votes as votes from the future.
  const t = tallyProposal(db, row.gov_hash, list, row.as_of_height, nowS());
  const cmp = compareWithCore(t, { YesCount: row.core_yes!, NoCount: row.core_no!, AbstainCount: row.core_abstain!, AbsoluteYesCount: row.core_absolute! }, core);
  if (!cmp.match) {
    const why = row.core_match === 1 ? `votes arrived after the last comparison with Core ${at}` : `Core disagreed ${at}`;
    return { held: `${why}: Core ${row.core_yes}/${row.core_no}/${row.core_abstain}, archive ${t.weighted.yes}/${t.weighted.no}/${t.weighted.abstain} (yes/no/abstain), ${cmp.missingSigned.length} signed votes missing, ${cmp.extra.length} extra` };
  }
  // votes the count above cannot see: not checked yet, or by a masternode that joined or changed its voting key after that list
  const unseen = (db.prepare("SELECT hash FROM votes WHERE parent_hash = ? AND signal = ? AND (sig_status = 'pending' OR (sig_status = 'valid' AND time > ?))").all(row.gov_hash, VOTE_SIGNAL.FUNDING, row.computed_at) as Array<{ hash: string }>).filter((v) => !core.has(v.hash));
  if (unseen.length) return { held: `${unseen.length} archived votes were not part of the last comparison with Core ${at}` };
  // the margin counts against Core's own threshold at that block: a run whose threshold differed from Core's is stored too
  const info = db.prepare('SELECT governance_info FROM budget_snapshots WHERE height = ?').get(row.as_of_height) as { governance_info: string } | undefined;
  const threshold = info ? (JSON.parse(info.governance_info) as { fundingthreshold: number }).fundingthreshold : row.yes_weighted - row.no_weighted - row.margin;
  return { tally: { ...t, rank: 0, inNextBudget: false, margin: t.absoluteYes - threshold, passing: t.absoluteYes >= threshold }, cmp };
}
