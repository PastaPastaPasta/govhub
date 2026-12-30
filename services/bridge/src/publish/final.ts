// Which numbers a proposal ended with. Core deletes an expired proposal, so nobody can be asked afterwards: the answer has to come
// from what the archive recorded while the proposal was still there.
//  - The last tally Core agreed with is the final one. It can be newer than the last published entry (TALLY_PUBLISH_INTERVAL_S).
//  - If Core disagreed at the end (the bridge misses a vote), the published entry dates from before the hold and is no final tally.
//    The bridge waits. Once the missing votes are imported (`bridge backfill --govdat`) it recounts at the same height and
//    masternode list, and accepts the result only if it is exactly the counts and the vote set Core had then.
import type { TallySetEntry } from '@govhub/verify';
import type { DB, TallyRow } from '../archive/db.ts';
import type { MnListCache } from '../mnlist.ts';
import { proposalView } from '../proposal.ts';
import { compareWithCore, tallyProposal, tallySetEntry, type ComputedTally, type CoreComparison } from '../tally.ts';

export type EndedTally = { entry: TallySetEntry; asOfHeight: number; recount?: { tally: ComputedTally; cmp: CoreComparison } } | { held: string };

/** The last tally of an ended proposal, or null when the archive knows nothing newer than what was `published`. */
export function endedTally(db: DB, lists: MnListCache, govHash: string, published: { asOfHeight: number; voteSetHash: string }): EndedTally | null {
  const rows = db.prepare('SELECT * FROM tallies WHERE gov_hash = ? AND as_of_height >= ? ORDER BY id DESC').all(govHash, published.asOfHeight) as TallyRow[];
  const i = rows.findIndex((r) => r.core_match !== null);
  const compared = rows[i];
  // Records without a Core comparison: normal after the end (Core drops the proposal before the bridge notices, and takes no more
  // votes for it), but before the end they can hold votes nobody compared.
  const obj = db.prepare('SELECT data_hex FROM gov_objects WHERE hash = ?').get(govHash) as { data_hex: string } | undefined;
  const end = (obj && proposalView(obj.data_hex)?.endEpoch) ?? Infinity;
  const unasked = rows.slice(0, compared ? i : undefined).find((r) => r.computed_at < end);
  if (unasked && unasked.vote_set_hash !== (compared?.vote_set_hash ?? published.voteSetHash)) return { held: `Core could not be asked about the votes counted at block ${unasked.as_of_height}` };
  if (!compared) return null;

  // the margin counts against Core's own threshold at that block: a run whose threshold differed from Core's is stored too
  const info = db.prepare('SELECT governance_info FROM budget_snapshots WHERE height = ?').get(compared.as_of_height) as { governance_info: string } | undefined;
  const threshold = info ? (JSON.parse(info.governance_info) as { fundingthreshold: number }).fundingthreshold : compared.yes_weighted - compared.no_weighted - compared.margin;
  if (compared.core_match === 1) return { entry: rowEntry(compared, threshold), asOfHeight: compared.as_of_height };
  const r = recount(db, lists, compared);
  if ('held' in r) return r;
  const tally: ComputedTally = { ...r.tally, rank: 0, inNextBudget: false, margin: r.tally.absoluteYes - threshold, passing: r.tally.absoluteYes >= threshold };
  return { entry: tallySetEntry(tally), asOfHeight: compared.as_of_height, recount: { tally, cmp: r.cmp } };
}

const rowEntry = (r: TallyRow, threshold: number): TallySetEntry => ({
  govHash: r.gov_hash,
  yesWeighted: r.yes_weighted,
  noWeighted: r.no_weighted,
  abstainWeighted: r.abstain_weighted,
  yesCount: r.yes_count,
  noCount: r.no_count,
  abstainCount: r.abstain_count,
  voteSetHash: r.vote_set_hash,
  rank: 0,
  inNextBudget: false,
  margin: r.yes_weighted - r.no_weighted - threshold,
});

/** Counts a record Core disagreed with again, from the votes archived by now, and compares it with what Core reported then. */
function recount(db: DB, lists: MnListCache, row: TallyRow): { tally: ReturnType<typeof tallyProposal>; cmp: CoreComparison } | { held: string } {
  const at = `at block ${row.as_of_height}`;
  const m = JSON.parse(row.mismatch ?? 'null') as { missingSigned: number; extra: number; missingSample: string[]; extraSample: string[] } | null;
  const set = db.prepare('SELECT vote_hashes FROM vote_sets WHERE gov_hash = ? AND vote_set_hash = ?').get(row.gov_hash, row.vote_set_hash) as { vote_hashes: string } | undefined;
  const list = lists.load(row.list_hash);
  // the record keeps at most 20 hashes of each kind: beyond that Core's set is not known exactly
  if (!m || !set || !list || m.missingSample.length < m.missingSigned || m.extraSample.length < m.extra) return { held: `Core disagreed ${at} and its vote set was not recorded in full` };
  const core = new Set(JSON.parse(set.vote_hashes) as string[]);
  for (const h of m.extraSample) core.delete(h);
  for (const h of m.missingSample) core.add(h);
  const tally = tallyProposal(db, row.gov_hash, list, row.as_of_height, row.computed_at);
  const cmp = compareWithCore(tally, { YesCount: row.core_yes!, NoCount: row.core_no!, AbstainCount: row.core_abstain!, AbsoluteYesCount: row.core_absolute! }, core);
  if (cmp.match) return { tally, cmp };
  return { held: `Core disagreed ${at}: Core ${row.core_yes}/${row.core_no}/${row.core_abstain}, archive ${tally.weighted.yes}/${tally.weighted.no}/${tally.weighted.abstain} (yes/no/abstain), ${cmp.missingSigned.length} signed votes missing, ${cmp.extra.length} extra` };
}
