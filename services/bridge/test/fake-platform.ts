// An in-memory fake of the Platform client for publisher tests: unique indexes, revisions and fees, for the deployed gov shapes.
import govMainnet from '@govhub/contracts-v1/gov.json' with { type: 'json' };
import govTestnet from '@govhub/contracts-v1/gov-testnet.json' with { type: 'json' };
import { decodeTallySet } from '@govhub/verify';
import { PlatformClient, type PlatformDoc, type QueryOptions } from '../src/publish/platform.ts';

export type Schemas = Record<string, { properties?: Record<string, unknown> }>;
export const LEGACY: Schemas = Object.fromEntries(Object.entries(govTestnet).filter(([t]) => t !== 'talliesSet'));
export const TESTNET: Schemas = govTestnet;
export const MAINNET: Schemas = govMainnet;

export class FakePlatform {
  schemas: Schemas;
  constructor(schemas: Schemas) {
    this.schemas = schemas;
  }
  hasDocType = PlatformClient.prototype.hasDocType;
  hasProperty = PlatformClient.prototype.hasProperty;
  contractId = 'GovContract1111111111111111111111111111111';
  identityId = 'Bridge11111111111111111111111111111111111111';
  docs = new Map<string, { type: string; id: string; revision: number; data: Record<string, unknown>; owner?: string }>();
  writes: Array<{ op: string; type: string; key: string; revision: number }> = [];
  failNextCreateAfterLanding = false;
  private n = 0;
  balanceCredits = 10_000_000_000n;

  private key(type: string, data: Record<string, unknown>): string {
    return type === 'cycle' ? String(data.superblockHeight) : type === 'talliesSet' ? String(data.page) : Buffer.from(data.govHash as Uint8Array).toString('hex');
  }
  async balance(): Promise<bigint> {
    return this.balanceCredits;
  }
  async query(type: string, q: QueryOptions): Promise<PlatformDoc[]> {
    const [field, op, value] = q.where![0]!;
    if (op === '>=') {
      // G8: every talliesSet page, page order
      return [...this.docs.values()].filter((d) => d.type === type).sort((a, b) => Number(a.data.page) - Number(b.data.page)).map((d) => ({ id: d.id, revision: d.revision, data: { $ownerId: d.owner ?? this.identityId, ...this.json(d.data) } }));
    }
    const key = field === 'superblockHeight' || field === 'page' ? String(value) : Buffer.from(String(value), 'base64').toString('hex');
    const d = this.docs.get(`${type}:${key}`);
    return d ? [{ id: d.id, revision: d.revision, data: this.json(d.data) }] : [];
  }
  /** What a proved read renders: byte arrays base64, integers as numbers. */
  private json(data: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v instanceof Uint8Array ? Buffer.from(v).toString('base64') : typeof v === 'bigint' ? Number(v) : v]));
  }
  async create(type: string, props: Record<string, unknown>): Promise<{ id: string }> {
    const key = this.key(type, props);
    if (this.docs.has(`${type}:${key}`)) throw new Error('duplicate unique index [code 40105]');
    const id = `doc${++this.n}`;
    this.docs.set(`${type}:${key}`, { type, id, revision: 1, data: props });
    this.writes.push({ op: 'create', type, key, revision: 1 });
    this.balanceCredits -= 25_000_000n;
    if (this.failNextCreateAfterLanding) {
      this.failNextCreateAfterLanding = false;
      throw new Error('timeout waiting for the state transition result');
    }
    return { id };
  }
  async replace(type: string, id: string, revision: number, props: Record<string, unknown>): Promise<void> {
    const d = [...this.docs.values()].find((x) => x.id === id)!;
    if (revision !== d.revision + 1) throw new Error(`invalid revision ${revision}, current ${d.revision}`);
    d.revision = revision;
    d.data = props;
    this.writes.push({ op: 'replace', type, key: this.key(type, props), revision });
    this.balanceCredits -= 2_500_000n;
  }
  withRetries = PlatformClient.prototype.withRetries;
  async refreshNonce(): Promise<void> {}
}

/** The entries of talliesSet page `page` on the fake Platform. */
export const packed = (fake: FakePlatform, page = 0) => {
  const d = fake.docs.get(`talliesSet:${page}`)!;
  return { d, entries: decodeTallySet([d.data.b0 as Uint8Array, d.data.b1 as Uint8Array | undefined, d.data.b2 as Uint8Array | undefined]) };
};
