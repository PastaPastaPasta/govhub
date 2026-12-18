// /moderators: moderator elections. Open ones come from the same end-date scan as username contests and lead the page; every other
// contract whose seat was contested follows, its tallies read only for the rows on screen.
import { useMemo, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { ReadError } from '../ui/ReadError.tsx';
import { useAsync, useReveal } from '../ui/hooks.ts';
import { formatInt } from '../lib/format.ts';
import { useClockMs } from '../contests/useContests.ts';
import { useContestStates } from './ContestsPage.tsx';
import { electionHref, isContractId, type ElectionState } from '../moderators/model.ts';
import { ElectionCard } from '../moderators/ui.tsx';
import { useElectionSource } from '../moderators/useElections.ts';

export function ElectionsPage() {
  const src = useElectionSource();
  const nowMs = useClockMs();
  const [attempt, setAttempt] = useState(0);
  const open = useAsync(() => src.open(), [src, attempt]);
  const still = useMemo(() => (open.data ?? []).filter((e) => e.endsAt > nowMs), [open.data, nowMs]);
  const states = useContestStates<ElectionState>(
    src,
    useMemo(() => still.map((e) => e.target), [still]),
  );
  const openTargets = useMemo(() => (open.data ? new Set(still.map((e) => e.target)) : null), [open.data, still]);

  return (
    <section aria-labelledby="mod-title" className="list-section contests elections">
      <div className="list-head">
        <h1 id="mod-title">Moderator elections</h1>
        <p className="muted contests-intro">
          Apps on Dash Platform can let masternodes choose who moderates them. A team applies for an app’s moderator seat; if a second team applies before applications close, masternodes vote between them. A team that applies alone is seated without a vote.
        </p>
        <GoToContract />
      </div>

      <h2 className="contests-h2">
        Open for voting{open.data && <span className="count">{formatInt(still.length)}</span>}
      </h2>
      {open.loading ? (
        <div className="plist" aria-busy="true">
          {Array.from({ length: 2 }, (_, i) => (
            <div key={i} className="prow prow-skeleton" />
          ))}
        </div>
      ) : open.error ? (
        <ReadError error={open.error} what="Platform" lead="The open elections could not be read" onRetry={() => setAttempt((n) => n + 1)} />
      ) : still.length === 0 ? (
        <p className="empty" data-testid="elections-empty">
          No moderator election is open on {src.network} right now. One appears here as soon as a team applies for an app’s moderator seat.
        </p>
      ) : (
        <div className="plist" data-testid="open-elections">
          {still.map((e) => (
            <ElectionCard key={e.target} target={e.target} endsAt={e.endsAt} state={states.get(e.target)} nowMs={nowMs} />
          ))}
        </div>
      )}

      {/* until the open ones are known, an open election would be listed as a past one */}
      {openTargets && <PastElections openTargets={openTargets} nowMs={nowMs} />}
    </section>
  );
}

/** A box to open the election page of any contract, by its id. */
function GoToContract() {
  const nav = useNavigate();
  const [v, setV] = useState('');
  const [bad, setBad] = useState(false);
  const go = (e: FormEvent) => {
    e.preventDefault();
    const id = v.trim();
    if (!isContractId(id)) return setBad(true);
    nav(electionHref(id));
  };
  return (
    <form className="contests-search elections-go" onSubmit={go} role="search">
      <label>
        <span className="visually-hidden">Contract ID</span>
        <input
          type="search"
          value={v}
          onChange={(e) => {
            setV(e.target.value);
            setBad(false);
          }}
          placeholder="Contract ID"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={bad || undefined}
          data-testid="election-go"
        />
      </label>
      <button type="submit" className="btn">
        Open
      </button>
      {bad && (
        <p className="small error" role="alert">
          That is not a contract ID.
        </p>
      )}
    </form>
  );
}

function PastElections({ openTargets, nowMs }: { openTargets: ReadonlySet<string>; nowMs: number }) {
  const src = useElectionSource();
  const [attempt, setAttempt] = useState(0);
  const all = useAsync(() => src.targets(), [src, attempt]);
  const targets = useMemo(() => (all.data ?? []).filter((t) => !openTargets.has(t)), [all.data, openTargets]);
  const { count, sentinel } = useReveal(targets.length, 20);
  const revealed = useMemo(() => targets.slice(0, count), [targets, count]);
  const states = useContestStates<ElectionState>(src, revealed);
  return (
    <>
      <h2 className="contests-h2">
        Past elections{all.data && <span className="count">{formatInt(targets.length)}</span>}
      </h2>
      {all.loading ? (
        <p className="muted small center" aria-busy="true">
          <span className="spinner" aria-hidden="true" /> Reading past elections…
        </p>
      ) : all.error ? (
        <ReadError error={all.error} what="Platform" lead="The past elections could not be read" onRetry={() => setAttempt((n) => n + 1)} />
      ) : targets.length === 0 ? (
        <p className="empty">No earlier moderator elections on {src.network}.</p>
      ) : (
        <div className="plist" data-testid="past-elections">
          {revealed.map((t) => (
            <ElectionCard key={t} target={t} endsAt={null} state={states.get(t)} nowMs={nowMs} />
          ))}
        </div>
      )}
      <div ref={sentinel} className="sentinel" aria-hidden="true" />
    </>
  );
}
