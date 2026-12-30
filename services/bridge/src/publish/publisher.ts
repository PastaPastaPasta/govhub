// Publishes `proposal`, `talliesSet` (or per-proposal `tally`), and `cycle` documents to the gov contract. Idempotent and restart-safe:
//  - the archive (platform_docs) remembers every published document id / revision / content;
//  - without a local record the document is looked up on Platform by its unique index first (G1 / G5b / G6b / G8b);
//  - after a failed create the unique index is re-queried before retrying, so a create that landed is never duplicated.
// Query shapes follow packages/contracts-v1/README.md (PV13 rules: base64 byteArray values, equality on the unique index).
//
// The deployed contract decides the shapes (PlatformClient reads its schemas at connect):
//  - `talliesSet` present (mainnet gov.json, testnet after its update): every active tally goes into ONE packed document (pages of
//    161), replaced at most every TALLY_PUBLISH_INTERVAL_S and only when an entry changed; a proposal that leaves the active set
//    gets its final tally once, as a per-proposal `tally` document (rank 0, not in the next budget), for the Past list: the last
//    tally Core agreed with (final.ts), never an older published entry.
//    Otherwise (an older testnet contract): one `tally` per proposal, as before.
//  - `proposal.url` absent (mainnet gov.json): the slim proposal; url, payment address/amount and start are in dataHex only.
import { createHash } from 'node:crypto';
import { bytesToHex, decodeTallySet, paginateTallySet, TALLY_SET_FIELDS, TALLY_SET_MAX_PAGES, tallySetFields, type TallySetEntry } from '@govhub/verify';
import { recordEvent, type DB, type GovObjectRow, type PlatformDocRow, type TallySetEntryRow } from '../archive/db.ts';
import type { BridgeConfig } from '../config.ts';
import { errText, log, nowS } from '../log.ts';
import { MnListCache } from '../mnlist.ts';
import { proposalView } from '../proposal.ts';
import { storeTally, tallySetEntry, type ComputedTally, type CoreComparison, type TallyRun } from '../tally.ts';
import { endedTally, type EndedTally, type Recount } from './final.ts';
import { displayHashB64, displayHashBytes, type PlatformClient, type PlatformDoc } from './platform.ts';

export type DocType = 'proposal' | 'tally' | 'talliesSet' | 'cycle';

export interface PublishSummary {
  created: number;
  replaced: number;
  unchanged: number;
  adopted: number;
  held: number;
  /** Ended proposals whose final tally waits: Core did not agree with the last tally (final.ts). */
  finalsHeld: number;
  failed: number;
  skipped: Array<{ type: DocType; key: string; reason: string }>;
  creditsBefore: string | null;
  creditsAfter: string | null;
}

/** Plain values -> canonical JSON for change detection (bigint as string, bytes as hex). */
function canonical(props: Record<string, unknown>, omit: string[] = []): string {
  const keys = Object.keys(props).filter((k) => !omit.includes(k)).sort();
  return JSON.stringify(keys.map((k) => [k, props[k]]), (_k, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? bytesToHex(v) : v));
}
const contentHash = (s: string) => createHash('sha256').update(s).digest('hex');

/** Fields that change without anything meaningful changing; ignored for "did it change?". */
/** Final tallies written per publish run at most (proposals end a few a week on mainnet). */
export const MAX_FINALS_PER_RUN = 10;

const VOLATILE: Record<DocType, string[]> = { proposal: [], tally: ['asOfHeight'], talliesSet: ['asOfHeight'], cycle: ['estTime'] };

/**
 * The `proposal` document of an archived object. `slim` (mainnet gov.json) stores only the hashed fields, the indexed name and
 * endEpoch and the collateral; the full shape (older testnet contracts) also duplicates url, payment address/amount and start.
 */
export function proposalProps(row: GovObjectRow, opts: { slim: boolean }): { props: Record<string, unknown> } | { error: string } {
  const v = proposalView(row.data_hex);
  if (!v) return { error: 'proposal data does not parse' };
  if (!/^[-_a-zA-Z0-9]{1,40}$/.test(v.name)) return { error: 'name does not fit the contract pattern' };
  if (v.endEpoch < 0 || row.time < 0) return { error: 'negative value' };
  if (row.data_hex.length > 1024) return { error: 'dataHex longer than 1024' };
  const props: Record<string, unknown> = {
    govHash: displayHashBytes(row.hash),
    parentHash: displayHashBytes(row.parent_hash),
    revision: BigInt(row.revision),
    time: BigInt(row.time),
    dataHex: row.data_hex,
    name: v.name,
    endEpoch: BigInt(v.endEpoch),
    collateralTxid: displayHashBytes(row.collateral_hash),
    collateralHeight: BigInt(row.collateral_height ?? 0),
  };
  if (opts.slim) return { props };
  const amount = v.paymentAmountDuffs ?? Math.round(v.paymentAmount * 1e8);
  if (v.url.length < 1 || v.url.length > 512) return { error: 'url length out of contract bounds' };
  if (v.paymentAddress.length < 26 || v.paymentAddress.length > 64) return { error: 'paymentAddress length out of contract bounds' };
  if (v.startEpoch < 0 || amount < 0) return { error: 'negative value' };
  return { props: { ...props, url: v.url, paymentAddress: v.paymentAddress, paymentAmount: BigInt(amount), startEpoch: BigInt(v.startEpoch) } };
}

/** A `talliesSet` page document. */
export function tallySetProps(page: number, asOfHeight: number, entries: readonly TallySetEntry[]): Record<string, unknown> {
  return { page: BigInt(page), asOfHeight: BigInt(asOfHeight), ...tallySetFields(entries) };
}

/** A per-proposal `tally` document from a packed entry (the entry already has the margin clamped to i32). */
function entryTallyProps(e: TallySetEntry, asOfHeight: number): Record<string, unknown> {
  return {
    govHash: displayHashBytes(e.govHash),
    asOfHeight: BigInt(asOfHeight),
    yesWeighted: BigInt(e.yesWeighted),
    noWeighted: BigInt(e.noWeighted),
    abstainWeighted: BigInt(e.abstainWeighted),
    yesCount: BigInt(e.yesCount),
    noCount: BigInt(e.noCount),
    abstainCount: BigInt(e.abstainCount),
    voteSetHash: displayHashBytes(e.voteSetHash),
    rank: BigInt(e.rank),
    inNextBudget: e.inNextBudget,
    margin: BigInt(e.margin),
  };
}

/** The final per-proposal `tally` of a proposal that left the active set: `e` with rank 0, not in the next budget. */
export function finalTallyProps(e: TallySetEntry, asOfHeight: number): Record<string, unknown> {
  return entryTallyProps({ ...e, rank: 0, inNextBudget: false }, asOfHeight);
}

export function tallyProps(t: ComputedTally): Record<string, unknown> {
  return entryTallyProps(tallySetEntry(t), t.asOfHeight);
}

/**
 * The last published tally of a proposal that is no longer active, with rank 0 and inNextBudget false. Null when it already
 * says so, or when the stored content is unknown (an adopted document).
 */
export function retiredTallyProps(r: PlatformDocRow): Record<string, unknown> | null {
  const m = new Map(JSON.parse(r.content_json) as Array<[string, unknown]>);
  if (!m.has('govHash') || !m.has('voteSetHash')) return null;
  if (String(m.get('rank')) === '0' && m.get('inNextBudget') === false) return null;
  return { ...storedTallyProps(m), rank: 0n, inNextBudget: false };
}

/** `tally` properties from their stored text (`canonical`, `plain`). */
function storedTallyProps(m: ReadonlyMap<string, unknown>): Record<string, unknown> {
  const big = (k: string) => BigInt(String(m.get(k)));
  return {
    govHash: displayHashBytes(String(m.get('govHash'))),
    asOfHeight: big('asOfHeight'),
    yesWeighted: big('yesWeighted'),
    noWeighted: big('noWeighted'),
    abstainWeighted: big('abstainWeighted'),
    yesCount: big('yesCount'),
    noCount: big('noCount'),
    abstainCount: big('abstainCount'),
    voteSetHash: displayHashBytes(String(m.get('voteSetHash'))),
    rank: big('rank'),
    inNextBudget: m.get('inNextBudget') === true,
    margin: big('margin'),
  };
}

/** A final tally ready to be written, with the recount to store first when the archive held no confirmed record of it. */
interface FinalTally {
  props: Record<string, unknown>;
  recount?: Recount;
}

export interface FinalCorrection {
  govHash: string;
  docId: string;
  revision: number;
  current: Record<string, unknown>;
  next: Record<string, unknown>;
  result: 'dry-run' | Awaited<ReturnType<Publisher['upsert']>>;
}

/** `tally` properties from a document as a proved read renders it (bytes base64). */
const docTallyProps = (d: PlatformDoc): Record<string, unknown> =>
  storedTallyProps(new Map(Object.entries(d.data).map(([k, v]) => [k, k === 'govHash' || k === 'voteSetHash' ? Buffer.from(String(v), 'base64').toString('hex') : v])));

/** Document fields as text and booleans, bytes as hex, sorted by name: comparable and printable. */
const plain = (props: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.keys(props).sort().map((k) => [k, props[k] instanceof Uint8Array ? bytesToHex(props[k]) : typeof props[k] === 'boolean' ? props[k] : String(props[k])]));

export interface CycleValues {
  superblockHeight: number;
  budget: number;
  allocated: number;
  votingDeadlineHeight: number;
  estTime: number;
  validWeighted: number;
  paid: number;
}

export function cycleProps(c: CycleValues): Record<string, unknown> {
  return {
    superblockHeight: BigInt(c.superblockHeight),
    budget: BigInt(c.budget),
    allocated: BigInt(c.allocated),
    votingDeadlineHeight: BigInt(c.votingDeadlineHeight),
    estTime: BigInt(Math.max(0, c.estTime)),
    validWeighted: BigInt(c.validWeighted),
    paid: BigInt(c.paid),
  };
}

async function pool<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const x = items[i++]!;
      await fn(x);
    }
  });
  await Promise.all(workers);
}

export class Publisher {
  readonly db: DB;
  readonly platform: PlatformClient;
  readonly cfg: BridgeConfig;
  private readonly lists: MnListCache;
  /** Held final tallies already logged, by proposal: a hold lasts until its votes are imported. */
  private readonly loggedHolds = new Map<string, string>();

  constructor(db: DB, platform: PlatformClient, cfg: BridgeConfig) {
    this.db = db;
    this.lists = new MnListCache(db);
    this.platform = platform;
    this.cfg = cfg;
  }

  private record(type: DocType, key: string): PlatformDocRow | undefined {
    return this.db.prepare('SELECT * FROM platform_docs WHERE contract_id = ? AND doc_type = ? AND doc_key = ?').get(this.platform.contractId, type, key) as PlatformDocRow | undefined;
  }

  private save(type: DocType, key: string, id: string, revision: number, props: Record<string, unknown>, publishedAt = nowS()): void {
    const json = canonical(props);
    this.db
      .prepare(
        `INSERT INTO platform_docs(contract_id, doc_type, doc_key, doc_id, revision, content_hash, content_json, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(contract_id, doc_type, doc_key) DO UPDATE SET doc_id = excluded.doc_id, revision = excluded.revision, content_hash = excluded.content_hash,
           content_json = excluded.content_json, published_at = excluded.published_at`,
      )
      .run(this.platform.contractId, type, key, id, revision, contentHash(canonical(props, VOLATILE[type])), json, publishedAt);
  }

  private logWrite(type: DocType, key: string, op: string, id: string | null, revision: number | null, ok: boolean, error: string | null, attempts: number): void {
    this.db.prepare('INSERT INTO publish_log(at, contract_id, doc_type, doc_key, op, doc_id, revision, ok, error, attempts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(nowS(), this.platform.contractId, type, key, op, id, revision, ok ? 1 : 0, error, attempts);
  }

  /** Takes over a document found on Platform without a local record; its content is unknown, so the next upsert replaces it. */
  private adopt(type: DocType, key: string, found: PlatformDoc): PlatformDocRow {
    this.save(type, key, found.id, found.revision, {});
    this.db.prepare('UPDATE platform_docs SET content_hash = ? WHERE contract_id = ? AND doc_type = ? AND doc_key = ?').run('adopted', this.platform.contractId, type, key);
    log.info('adopted existing platform document', { type, key, id: found.id, revision: found.revision });
    return this.record(type, key)!;
  }

  private talliesSetDiscovered = false;
  /** Consecutive runs the packed set was left as it is because of a hold that says nothing about a proposal. */
  private frozenRuns = 0;

  /**
   * Once per process, when the archive knows no `talliesSet` page (a fresh or restored archive, or the first run after a contract
   * update): adopts the pages on Platform, so pages no longer needed are emptied, and remembers their entries, so a proposal that
   * ended meanwhile still gets its final tally from the entry readers saw. Defensive, because what it adopts can turn into paid
   * writes: only pages this bridge identity owns, and only entries of proposals this archive knows.
   */
  private async discoverTallySet(): Promise<void> {
    if (this.talliesSetDiscovered) return;
    if (this.db.prepare("SELECT 1 FROM platform_docs WHERE contract_id = ? AND doc_type = 'talliesSet'").get(this.platform.contractId)) {
      this.talliesSetDiscovered = true;
      return;
    }
    const docs = await this.platform.query('talliesSet', { where: [['page', '>=', 0]], orderBy: [['page', 'asc']], limit: TALLY_SET_MAX_PAGES });
    const seed = this.db.prepare('INSERT OR IGNORE INTO tally_set_entries(contract_id, gov_hash, as_of_height, entry_json, published_at, finalized_at) VALUES (?, ?, ?, ?, ?, NULL)');
    const known = this.db.prepare('SELECT 1 FROM gov_objects WHERE hash = ? AND type = 1');
    for (const d of docs) {
      const page = String(d.data.page);
      if (d.data.$ownerId !== this.platform.identityId) {
        log.error('talliesSet page not owned by this bridge identity: not adopted', { page, owner: d.data.$ownerId, identity: this.platform.identityId });
        continue;
      }
      this.adopt('talliesSet', page, d);
      let entries: TallySetEntry[];
      try {
        entries = decodeTallySet(TALLY_SET_FIELDS.map((f) => (d.data[f] == null ? undefined : Uint8Array.from(Buffer.from(String(d.data[f]), 'base64')))));
      } catch (e) {
        log.error('adopted talliesSet page does not decode; it is replaced on this run', { page, error: errText(e) });
        continue;
      }
      // its real content, so a page that already says what this run would write is not written again (published at an unknown
      // time: the throttle does not hold back its first change)
      this.save('talliesSet', page, d.id, d.revision, tallySetProps(Number(page), Number(d.data.asOfHeight), entries), 0);
      const ours = entries.filter((e) => known.get(e.govHash) || this.record('proposal', e.govHash));
      if (ours.length < entries.length) log.warn('adopted talliesSet page has entries of proposals this archive does not know: not remembered', { page, entries: entries.length, unknown: entries.length - ours.length });
      for (const e of ours) seed.run(this.platform.contractId, e.govHash, Number(d.data.asOfHeight), JSON.stringify(e), nowS());
    }
    this.talliesSetDiscovered = true;
  }

  /** The document behind a unique index on Platform (proved read), or null. */
  async lookup(type: DocType, key: string): Promise<PlatformDoc | null> {
    let where: unknown[][];
    if (type === 'cycle') where = [['superblockHeight', '==', Number(key)]];
    else if (type === 'talliesSet') where = [['page', '==', Number(key)]];
    else where = [['govHash', '==', displayHashB64(key)]];
    const docs = await this.platform.query(type, { where, limit: 2 });
    if (docs.length > 1) log.error('unique index returned more than one document', { type, key });
    return docs[0] ?? null;
  }

  /**
   * Create-or-replace one document. `immutable` documents are never replaced; `minIntervalSec` throttles replaces.
   * Returns what happened.
   */
  async upsert(type: DocType, key: string, props: Record<string, unknown>, opts: { immutable?: boolean; minIntervalSec: number; createdAt?: boolean }): Promise<'created' | 'replaced' | 'unchanged' | 'adopted' | 'throttled'> {
    const changeHash = contentHash(canonical(props, VOLATILE[type]));
    let rec = this.record(type, key);
    if (!rec) {
      const found = await this.lookup(type, key);
      if (found) {
        rec = this.adopt(type, key, found);
        if (opts.immutable) return 'adopted';
      }
    }
    if (!rec) {
      const label = `create ${type} ${key}`;
      try {
        const { value, attempts } = await this.platform.withRetries(
          label,
          () => this.platform.create(type, props, { createdAt: opts.createdAt }),
          async () => {
            const f = await this.lookup(type, key);
            return f ? { value: { id: f.id } } : null;
          },
        );
        this.save(type, key, value.id, 1, props);
        this.logWrite(type, key, 'create', value.id, 1, true, null, attempts);
        log.info('platform document created', { type, key, id: value.id });
        return 'created';
      } catch (e) {
        this.logWrite(type, key, 'create', null, null, false, errText(e).slice(0, 1000), 0);
        throw e;
      }
    }
    if (rec.content_hash === changeHash || opts.immutable) return 'unchanged';
    // Not throttled: a document of this very height whose content changed. The bridge stored a second record at that block (a
    // refresh with new votes before the next block) and readers recount the document against it, so it would read as a mismatch.
    const sameHeight = 'asOfHeight' in props && rec.content_hash !== 'adopted' && new Map(JSON.parse(rec.content_json) as Array<[string, unknown]>).get('asOfHeight') === String(props.asOfHeight);
    if (rec.content_hash !== 'adopted' && !sameHeight && Date.now() / 1000 - rec.published_at < opts.minIntervalSec) return 'throttled';
    const revision = rec.revision + 1;
    const label = `replace ${type} ${key} r${revision}`;
    try {
      const { attempts } = await this.platform.withRetries(label, () => this.platform.replace(type, rec!.doc_id, revision, props), async () => {
        // a replace that landed although the call failed: do not send the same revision again
        const f = await this.lookup(type, key);
        return f && f.revision >= revision ? { value: undefined } : null;
      });
      this.save(type, key, rec.doc_id, revision, props);
      this.logWrite(type, key, 'replace', rec.doc_id, revision, true, null, attempts);
      log.info('platform document replaced', { type, key, id: rec.doc_id, revision });
      return 'replaced';
    } catch (e) {
      // the stored revision may be stale (another writer, or a replace that landed): resync it from Platform
      const f = await this.lookup(type, key).catch(() => null);
      if (f) this.db.prepare('UPDATE platform_docs SET revision = ? WHERE contract_id = ? AND doc_type = ? AND doc_key = ?').run(f.revision, this.platform.contractId, type, key);
      this.logWrite(type, key, 'replace', rec.doc_id, revision, false, errText(e).slice(0, 1000), 0);
      throw e;
    }
  }

  /**
   * The packed tally set: every publishable active tally, one `talliesSet` document per 161 (page 0 holds them all on mainnet).
   * A page is replaced only when an entry changed and at most every `minIntervalSec`; a page no longer needed is emptied once.
   * Every entry that went out is remembered (tally_set_entries) as the source of the proposal's final tally.
   */
  private async publishTallySet(height: number, tallies: readonly ComputedTally[], minIntervalSec: number, count: (r: string) => void, failed: () => void): Promise<void> {
    try {
      await this.discoverTallySet();
    } catch (e) {
      // without knowing the pages on Platform nothing is written; the next run asks again
      failed();
      log.error('talliesSet pages could not be read: tally set not published this run', { error: errText(e) });
      return;
    }
    const pages = paginateTallySet(tallies.map(tallySetEntry));
    if (pages.length > TALLY_SET_MAX_PAGES) {
      // readers ask for TALLY_SET_MAX_PAGES pages; more would never be read
      log.error('more active tallies than the tally set pages readers read: the rest are not published', { tallies: tallies.length, pages: pages.length, max: TALLY_SET_MAX_PAGES });
      pages.length = TALLY_SET_MAX_PAGES;
    }
    const known = this.db.prepare("SELECT doc_key FROM platform_docs WHERE contract_id = ? AND doc_type = 'talliesSet'").all(this.platform.contractId) as Array<{ doc_key: string }>;
    const last = Math.max(pages.length - 1, ...known.map((r) => Number(r.doc_key)));
    const put = this.db.prepare(
      `INSERT INTO tally_set_entries(contract_id, gov_hash, as_of_height, entry_json, published_at, finalized_at) VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(contract_id, gov_hash) DO UPDATE SET as_of_height = excluded.as_of_height, entry_json = excluded.entry_json,
         published_at = excluded.published_at, finalized_at = NULL`,
    );
    for (let page = 0; page <= last; page++) {
      const entries = pages[page] ?? [];
      try {
        const r = await this.upsert('talliesSet', String(page), tallySetProps(page, height, entries), { minIntervalSec });
        count(r);
        if (r !== 'created' && r !== 'replaced') continue;
        this.db.transaction(() => {
          for (const e of entries) put.run(this.platform.contractId, e.govHash, height, JSON.stringify(e), nowS());
        })();
      } catch (e) {
        failed();
        log.error('tally set publish failed', { page, entries: entries.length, error: errText(e) });
      }
    }
  }

  /** Proposals that may be published: hash, data and collateral verified, collateral buried >= minCollateralConfs. */
  publishableProposals(tipHeight: number): { ok: GovObjectRow[]; skipped: Array<{ key: string; reason: string }> } {
    const rows = this.db.prepare('SELECT * FROM gov_objects WHERE type = 1 ORDER BY first_seen_time').all() as GovObjectRow[];
    const ok: GovObjectRow[] = [];
    const skipped: Array<{ key: string; reason: string }> = [];
    for (const r of rows) {
      if (!r.hash_ok) skipped.push({ key: r.hash, reason: 'hash does not recompute' });
      else if (r.data_valid !== 1) skipped.push({ key: r.hash, reason: `invalid data: ${r.data_errors}` });
      else if (r.collateral_ok !== 1) skipped.push({ key: r.hash, reason: `collateral not verified: ${r.collateral_error ?? 'pending'}` });
      else if (r.collateral_height === null || tipHeight - r.collateral_height + 1 < this.cfg.publish.minCollateralConfs) skipped.push({ key: r.hash, reason: 'collateral has < minCollateralConfs confirmations' });
      else ok.push(r);
    }
    return { ok, skipped };
  }

  /**
   * The final tally of an ended proposal, given what was last published for it: the last tally Core agreed with if that is newer
   * (final.ts), `published` if nothing newer is known, or why it has to wait.
   */
  private finalTally(hash: string, published: Record<string, unknown>): FinalTally | { held: string } {
    let last: EndedTally | null;
    try {
      last = endedTally(this.db, this.lists, hash, { asOfHeight: Number(published.asOfHeight), voteSetHash: bytesToHex(published.voteSetHash as Uint8Array) });
    } catch (e) {
      last = { held: errText(e) };
    }
    if (last && 'held' in last) return this.cfg.publish.publishOnMismatch ? { props: published } : last;
    return last ? { props: finalTallyProps(last.entry, last.asOfHeight), recount: last.recount } : { props: published };
  }

  /** Writes a final tally, after storing the recount behind it (readers recount the document against the stored record). */
  private async writeFinal(hash: string, f: FinalTally, minIntervalSec: number): ReturnType<Publisher['upsert']> {
    if (!this.record('tally', hash)) {
      // an archive restored from an old backup: a newer final tally on Platform stays
      const d = await this.lookup('tally', hash);
      if (d && Number(d.data.rank) === 0 && d.data.inNextBudget === false && Number(d.data.asOfHeight) > Number(f.props.asOfHeight)) {
        this.save('tally', hash, d.id, d.revision, docTallyProps(d));
        return 'adopted';
      }
    }
    if (f.recount) storeTally(this.db, f.recount.tally, f.recount.cmp);
    return this.upsert('tally', hash, f.props, { minIntervalSec });
  }

  /**
   * Corrects a final tally this bridge already published from an outdated entry (`bridge correct-final`). Without `write` nothing is
   * written, to Platform or the archive. `restore` puts back the document the last correction replaced.
   */
  async correctFinal(hash: string, opts: { write: boolean; restore?: boolean }): Promise<FinalCorrection> {
    const r = this.db.prepare('SELECT * FROM tally_set_entries WHERE contract_id = ? AND gov_hash = ?').get(this.platform.contractId, hash) as TallySetEntryRow | undefined;
    const rec = this.record('tally', hash);
    if (!r || r.finalized_at === null || !rec) throw new Error(`no final tally of ${hash} published by this bridge: nothing to correct`);
    const doc = await this.lookup('tally', hash);
    if (!doc || doc.id !== rec.doc_id) throw new Error(`the archive has document ${rec.doc_id}, Platform has ${doc?.id ?? 'none'}: not touching it`);
    let f: FinalTally | { held: string };
    if (opts.restore) {
      const e = this.db.prepare("SELECT detail FROM events WHERE kind = 'final-tally-correction' AND json_extract(detail, '$.docId') = ? ORDER BY id DESC LIMIT 1").get(doc.id) as { detail: string } | undefined;
      if (!e) throw new Error(`the final tally of ${hash} was never corrected: nothing to restore`);
      f = { props: storedTallyProps(new Map(Object.entries((JSON.parse(e.detail) as { replaced: Record<string, unknown> }).replaced))) };
    } else f = this.finalTally(hash, finalTallyProps(JSON.parse(r.entry_json) as TallySetEntry, r.as_of_height));
    if ('held' in f) throw new Error(`no confirmed final tally: ${f.held}`);
    const onPlatform = docTallyProps(doc);
    const out: FinalCorrection = { govHash: hash, docId: doc.id, revision: doc.revision, current: plain(onPlatform), next: plain(f.props), result: 'unchanged' };
    const same = canonical(onPlatform, VOLATILE.tally) === canonical(f.props, VOLATILE.tally);
    if (!same && doc.revision !== rec.revision) throw new Error(`the archive has revision ${rec.revision} of ${doc.id}, Platform has ${doc.revision} with other numbers: not touching it`);
    if (!same && !opts.restore && Number(onPlatform.asOfHeight) > Number(f.props.asOfHeight)) throw new Error(`Platform has a newer final tally (block ${onPlatform.asOfHeight}) than the archive (block ${f.props.asOfHeight}): not touching it`);
    // the archive catches up with Platform, also when an earlier write landed although it failed or was interrupted
    if (opts.write) this.save('tally', hash, doc.id, doc.revision, onPlatform, rec.published_at);
    if (same) return out;
    if (!opts.write) return { ...out, result: 'dry-run' };
    // before the write, so an interrupted one can be undone too
    if (!opts.restore) recordEvent(this.db, 'final-tally-correction', { govHash: hash, docId: doc.id, revision: doc.revision, replaced: out.current });
    const result = await this.writeFinal(hash, f, 0);
    return { ...out, result, revision: this.record('tally', hash)!.revision };
  }

  async publish(run: TallyRun, comparisons: Map<string, CoreComparison>, cycles: CycleValues[], opts: { force?: boolean } = {}): Promise<PublishSummary> {
    const s: PublishSummary = { created: 0, replaced: 0, unchanged: 0, adopted: 0, held: 0, finalsHeld: 0, failed: 0, skipped: [], creditsBefore: null, creditsAfter: null };
    try {
      s.creditsBefore = (await this.platform.balance()).toString();
    } catch (e) {
      log.warn('balance read failed', { error: errText(e) });
    }
    // 'unchanged' and 'throttled' both count as unchanged
    const count = (r: string) => {
      if (r === 'created') s.created++;
      else if (r === 'replaced') s.replaced++;
      else if (r === 'adopted') s.adopted++;
      else s.unchanged++;
    };
    const limit = this.cfg.publish.maxConcurrentWrites;

    // 1. proposals (immutable)
    const slim = !this.platform.hasProperty('proposal', 'url');
    const { ok, skipped } = this.publishableProposals(run.height);
    for (const x of skipped) s.skipped.push({ type: 'proposal', ...x });
    await pool(ok, limit, async (row) => {
      const p = proposalProps(row, { slim });
      if ('error' in p) {
        s.skipped.push({ type: 'proposal', key: row.hash, reason: p.error });
        return;
      }
      try {
        count(await this.upsert('proposal', row.hash, p.props, { immutable: true, minIntervalSec: 0, createdAt: true }));
      } catch (e) {
        s.failed++;
        log.error('proposal publish failed', { hash: row.hash, error: errText(e) });
      }
    });

    // 2. tallies, only for proposals that are on Platform and only when they agree with Core (unless configured otherwise)
    const tallyInterval = opts.force ? 0 : this.cfg.publish.tallyIntervalSec;
    // Fail closed: a tally goes out only if Core was asked and agreed, and the threshold (margin, inNextBudget) agrees too.
    const thresholdOk = run.threshold === run.coreThreshold;
    if (!thresholdOk && !this.cfg.publish.publishOnMismatch) log.error('tallies held back: funding threshold differs from Core', { bridge: run.threshold, core: run.coreThreshold });
    const onPlatform = run.tallies.filter((t) => this.record('proposal', t.govHash));
    const tallies = onPlatform.filter((t) => {
      const cmp = comparisons.get(t.govHash);
      if ((cmp?.match && thresholdOk) || this.cfg.publish.publishOnMismatch) return true;
      s.held++;
      if (cmp && !cmp.match) log.error('tally held back: bridge tally disagrees with Core', { hash: t.govHash, core: cmp.core, bridge: cmp.bridge, missingSigned: cmp.missingSigned.length, extra: cmp.extra.length });
      else if (!cmp) log.warn('tally held back: no Core comparison', { hash: t.govHash });
      return false;
    });
    if (this.platform.hasDocType('talliesSet')) {
      // A held tally cannot stay in the set at its old numbers (the document has one asOfHeight, and the stored record at the new
      // one differs), so a proposal Core disagrees with is left out. A hold that says nothing about the proposal (the threshold
      // differs, or Core could not be asked) leaves the whole set as it is instead: it would otherwise empty or thin the set.
      const unknown = onPlatform.filter((t) => !comparisons.has(t.govHash)).length;
      if (!this.cfg.publish.publishOnMismatch && (!thresholdOk || unknown > 0)) {
        this.frozenRuns++;
        // about an hour of blocks: a hold that does not clear needs an operator
        (this.frozenRuns >= 24 ? log.error : log.warn)('tally set not replaced this run', { thresholdOk, withoutCoreComparison: unknown, consecutiveRuns: this.frozenRuns });
      } else {
        this.frozenRuns = 0;
        await this.publishTallySet(run.height, tallies, tallyInterval, count, () => s.failed++);
      }
    } else {
      await pool(tallies, limit, async (t) => {
        try {
          count(await this.upsert('tally', t.govHash, tallyProps(t), { minIntervalSec: tallyInterval }));
        } catch (e) {
          s.failed++;
          log.error('tally publish failed', { hash: t.govHash, error: errText(e) });
        }
      });
    }

    // 2b. proposals that left the active set: their final tally stays on Platform as a per-proposal `tally` document (rank 0, not in
    // the next budget, so Platform does not show a stale "will be funded"), written once. Packed era: from the proposal's last
    // published entry; a per-proposal document from before (older contracts) is retired the same way. Either is only the starting
    // point: `finalTally` replaces it with a newer tally, or holds it.
    const active = new Set(run.tallies.map((t) => t.govHash));
    const finals = new Map<string, Record<string, unknown>>();
    const tallyHeight = (r: PlatformDocRow | undefined) => (r ? Number(new Map(JSON.parse(r.content_json) as Array<[string, unknown]>).get('asOfHeight') ?? -1) : -1);
    const remembered = this.db.prepare('SELECT * FROM tally_set_entries WHERE contract_id = ?').all(this.platform.contractId) as TallySetEntryRow[];
    const inPackedEra = new Set<string>();
    for (const r of remembered) {
      // a per-proposal tally at least as new (written before this contract had talliesSet) is retired as such, never downgraded
      if (tallyHeight(this.record('tally', r.gov_hash)) >= r.as_of_height) continue;
      inPackedEra.add(r.gov_hash);
      if (r.finalized_at === null && !active.has(r.gov_hash)) finals.set(r.gov_hash, finalTallyProps(JSON.parse(r.entry_json) as TallySetEntry, r.as_of_height));
    }
    for (const r of this.db.prepare("SELECT * FROM platform_docs WHERE contract_id = ? AND doc_type = 'tally'").all(this.platform.contractId) as PlatformDocRow[]) {
      if (active.has(r.doc_key) || inPackedEra.has(r.doc_key)) continue;
      const props = retiredTallyProps(r);
      if (props) finals.set(r.doc_key, props);
    }
    const markFinalized = this.db.prepare('UPDATE tally_set_entries SET finalized_at = ? WHERE contract_id = ? AND gov_hash = ?');
    // Only for proposals on Platform, and a bounded number per run: no archive loss or bad page fans out into a burst of paid writes.
    const due: Array<[string, FinalTally]> = [];
    for (const [hash, published] of finals) {
      if (!this.record('proposal', hash)) continue;
      const f = this.finalTally(hash, published);
      if ('held' in f) {
        s.finalsHeld++;
        if (this.loggedHolds.get(hash) !== f.held) log.error('final tally held back: the last tally of an ended proposal is not confirmed by Core', { hash, reason: f.held });
        this.loggedHolds.set(hash, f.held);
      } else due.push([hash, f]);
    }
    if (due.length > MAX_FINALS_PER_RUN) log.warn('more final tallies due than one run writes: the rest follow on the next runs', { due: due.length, max: MAX_FINALS_PER_RUN });
    for (const [hash, f] of due.slice(0, MAX_FINALS_PER_RUN)) {
      try {
        const res = await this.writeFinal(hash, f, tallyInterval);
        if (res === 'throttled') continue;
        count(res);
        markFinalized.run(nowS(), this.platform.contractId, hash);
      } catch (e) {
        s.failed++;
        log.error('final tally failed', { hash, error: errText(e) });
      }
    }

    // 3. cycles (sequential: few)
    const cycleInterval = opts.force ? 0 : this.cfg.publish.cycleIntervalSec;
    for (const c of cycles) {
      try {
        const r = await this.upsert('cycle', String(c.superblockHeight), cycleProps(c), { minIntervalSec: cycleInterval });
        if (r === 'throttled') s.unchanged++;
        else count(r);
      } catch (e) {
        s.failed++;
        log.error('cycle publish failed', { superblock: c.superblockHeight, error: errText(e) });
      }
    }
    try {
      s.creditsAfter = (await this.platform.balance()).toString();
    } catch {
      /* ignore */
    }
    return s;
  }
}
