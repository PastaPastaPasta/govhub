// /p/h/<govHash> (canonical) and /p/<name> (slug; duplicate names get a chooser). The page leads with what a reader wants: the ask,
// whether it will be funded, the vote, the description and the discussion. Every check still runs (ui/trust/useProposalTrust.ts)
// and adds up to one badge; its detail is in the "How do we know?" drawer.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { urlClaimIdentity } from '@govhub/verify';
import { useApp } from '../app/context.tsx';
import { useForum } from '../app/forum.tsx';
import { IdentityName } from '../ui/Identity.tsx';
import { openSignIn } from '../ui/SignIn.tsx';
import type { Ownership } from '../ui/Ownership.tsx';
import { Discussion } from '../ui/Discussion.tsx';
import { proposalOwner } from '../lib/social.ts';
import { ErrorBoundary } from '../ui/ErrorBoundary.tsx';
import { ReadError } from '../ui/ReadError.tsx';
import { FundingMeter } from '../ui/FundingMeter.tsx';
import { LameDuckPageStatus } from '../ui/LameDuck.tsx';
import { StartsLaterPageStatus } from '../ui/StartsLater.tsx';
import { ClaimPanel, OwnerPost, OwnerValue, RejectedClaims, useOwnership, useOwnerPost } from '../ui/Ownership.tsx';
import { TrustBadge } from '../ui/trust/TrustBadge.tsx';
import { useProposalTrust } from '../ui/trust/useProposalTrust.ts';
import { VerificationDrawer } from '../ui/trust/VerificationDrawer.tsx';
import { OfflineSign, ProposalVotePanel } from '../ui/VotePanel.tsx';
import { useAsync } from '../ui/hooks.ts';
import type { Proposal, Sourced } from '../data/types.ts';
import type { DataSource } from '../data/repo.ts';
import { findOnOtherProfile } from '../data/elsewhere.ts';
import { PROFILES, saveErrorText } from '../config/registry.ts';
import { externalPageHost, formatDash, formatDate, formatDateTime, formatDuration, formatInt, shortHash, urlHost } from '../lib/format.ts';
import { passState, perPayment, votingDeadlineTime } from '../lib/governance.ts';
import { deriveRow, pickTally } from '../lib/view.ts';
import { isLowerBound } from '../verify/chain.ts';
import { collateralSettled } from '../verify/collateral.ts';
import { paymentsFact, thresholdFact } from '../verify/facts.ts';
import { useKeyring } from '../voting/KeyringContext.tsx';

export function ProposalByHash() {
  const { hash = '' } = useParams();
  const { source } = useApp();
  const [attempt, setAttempt] = useState(0); // Retry re-runs the read in place: no reload, so memory-only keys stay
  const h = /^[0-9a-fA-F]{64}$/.test(hash) ? hash.toLowerCase() : null;
  const load = useAsync(() => (h ? source.proposal(h) : Promise.resolve(null)), [source, h, attempt]);
  if (load.loading) return <Loading />;
  if (load.error) return <ReadError error={load.error} what="Platform" lead="The proposal could not be read" onRetry={() => setAttempt((n) => n + 1)} />;
  if (!load.data) return <NotFound what={`a proposal with hash ${shortHash(hash)}`} probe={h ? { key: h, has: async (s) => !!(await s.proposal(h)) } : null} />;
  return <ProposalView sp={load.data} />;
}

/**
 * /p/<name>, and /p/<identityId>/<name>: the URL govhub's wizard commits into new proposals (claim method 1). With an
 * identity, the proposals of that name whose hashed URL names it are preferred; the page's own claim check decides.
 */
export function ProposalByName() {
  const { name = '', identity } = useParams();
  const { source, registry } = useApp();
  const [attempt, setAttempt] = useState(0);
  const load = useAsync(() => source.byName(name), [source, name, attempt]);
  if (load.loading) return <Loading />;
  if (load.error) return <ReadError error={load.error} what="Platform" lead="The proposal could not be read" onRetry={() => setAttempt((n) => n + 1)} />;
  const all = load.data ?? [];
  const named = identity ? all.filter((s) => urlClaimIdentity(s.value.url, s.value.name, registry.forum.claimPortals) === identity) : [];
  const list = named.length ? named : all;
  if (list.length === 0) return <NotFound what={`a proposal named "${name}"`} probe={{ key: name, has: async (s) => (await s.byName(name)).length > 0 }} />;
  if (list.length === 1) return <ProposalView sp={list[0]!} />;
  return (
    <section className="page-narrow">
      <h1>{list.length} proposals are named {name}</h1>
      <p className="muted">Names aren't unique in Dash governance. Pick one:</p>
      <ul className="chooser">
        {list.map((s) => (
          <li key={s.value.govHash}>
            <Link to={`/p/h/${s.value.govHash}`}>
              {formatDash(s.value.paymentAmount)}, {formatDate(s.value.startEpoch)} to {formatDate(s.value.endEpoch)}
            </Link>{' '}
            <span className="mono-ish muted small">{shortHash(s.value.govHash, 10)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Loading() {
  return (
    <p className="muted center pad" aria-busy="true">
      <span className="spinner" aria-hidden="true" /> Loading the proposal…
    </p>
  );
}

/** `probe.key` names what `probe.has` looks for: a new key asks again. */
function NotFound({ what, probe }: { what: string; probe: { key: string; has: (s: DataSource) => Promise<boolean> } | null }) {
  const { mode, registry, switchProfile } = useApp();
  const [switchError, setSwitchError] = useState<string | null>(null);
  // A link shared from another network: ask the other profiles (live data only; the fixture snapshot is one network's).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const other = useAsync(() => (mode === 'live' && probe ? findOnOtherProfile(registry.profile, probe.has) : Promise.resolve(null)), [mode, registry.profile, probe?.key]);
  const here = PROFILES[registry.profile].label;
  const there = other.data ? PROFILES[other.data] : null;
  if (there) {
    return (
      <section className="page-narrow" data-testid="elsewhere">
        <h1>This proposal is on {there.label}</h1>
        <p>
          You are viewing {here}, which has no record of {what}. {there.label} has it.
        </p>
        <p className="form-actions elsewhere-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              try {
                switchProfile(there.id);
              } catch (e) {
                setSwitchError(saveErrorText(e));
              }
            }}
          >
            Switch to {there.label}
          </button>
          <Link to="/">Stay on {here}</Link>
        </p>
        {switchError && (
          <p className="error" role="alert">
            {switchError}
          </p>
        )}
      </section>
    );
  }
  return (
    <section className="page-narrow">
      <h1>Not found</h1>
      <p>
        Platform has no record of {what} on {here}. It may not be published yet. <Link to="/">Back to active proposals</Link>
      </p>
      {probe && other.loading && (
        <p className="muted small" aria-busy="true">
          <span className="spinner" aria-hidden="true" /> Checking the other networks…
        </p>
      )}
    </section>
  );
}

/**
 * Masternode owners without an open keyring get a pointer, and offline signing (the key never enters the page); with a keyring, the
 * vote panel right below is the call to action.
 */
function VoteCta({ proposal, active }: { proposal: Proposal; active: boolean }) {
  const k = useKeyring();
  if (!active || k.status === 'open') return null;
  return (
    <div className="p-vote-cta">
      <p className="small muted">
        {k.status === 'locked' || k.status === 'error' ? (
          <>
            <Link to="/masternodes">Unlock your keyring</Link> to vote here.
          </>
        ) : (
          <>
            Own a masternode? <Link to="/masternodes">Add your voting key</Link> to vote here.
          </>
        )}
      </p>
      <OfflineSign proposal={proposal} />
    </div>
  );
}

export function ProposalView({ sp }: { sp: Sourced<Proposal> }) {
  const { source, gov, params, checks } = useApp();
  const k = useKeyring();
  const p = sp.value;
  const now = source.now();
  const [talliesAttempt, setTalliesAttempt] = useState(0);
  const tallies = useAsync(() => source.tallies([p.govHash]), [source, p.govHash, talliesAttempt]);
  const cycle = gov.cycle.data ?? null;
  // The Platform tally document while it is current (the recount is checked against that proven record), the bridge's once Platform falls behind.
  const row = useMemo(() => deriveRow(sp, tallies.data ?? new Map(), gov.bridgeTallies, cycle, params, now, 'platform'), [sp, tallies.data, gov.bridgeTallies, cycle, params, now]);
  const trust = useProposalTrust(p, row, tallies.loading);
  const [drawer, setDrawer] = useState(false);
  const check = checks.state(p);

  const own = useOwnership(p, trust.collateral.verdict);
  const ownerId = own.verdict?.owner?.identityId ?? null;
  const post = useOwnerPost(p.govHash, ownerId);
  const featured = useMemo(() => proposalOwner(ownerId), [ownerId]);
  // Known to be unclaimed (owner read and collateral check done, as the latter can reveal a method-3 owner; not a failed read): the
  // claim is how anyone gets to write the description, so it sits where the description goes rather than in the sidebar. The place is
  // decided once per proposal and shown only then, since a form moved mid-edit (a recheck, a late owner) would reset.
  const settled = !own.loading && (!!trust.collateral.verdict || !!trust.collateral.error);
  const unclaimed = settled && !own.error && !ownerId;
  const [claimPlace, setClaimPlace] = useState<{ govHash: string; about: boolean } | null>(null);
  useEffect(() => {
    if (settled && claimPlace?.govHash !== p.govHash) setClaimPlace({ govHash: p.govHash, about: unclaimed });
  }, [settled, unclaimed, claimPlace, p.govHash]);
  // `#describe` (the "proposal is live" card's "Write the description"): the owner gets the editor, open and focused; anyone else
  // the step before it (sign in, accept the naming, or claim), next to where the description goes
  const loc = useLocation();
  const navigate = useNavigate();
  const { session, moderation } = useForum();
  const descriptionLoading = ownerId ? !post.current || !moderation.ready : !settled && !own.error;
  const hasDescription = post.current && post.state?.post && post.state.body !== null;
  const describe = loc.hash === '#describe';
  const isOwner = !!session && !!ownerId && session.identityId === ownerId;
  // only once ownership is known and someone is signed in: during the read even the real owner looks like "not the owner", and a
  // signed-out reader's next step is the sign-in above, not a claim form
  const describeStep = describe && !isOwner && !own.loading && !own.error && !!session;
  const claimAbout = describeStep ? true : claimPlace?.govHash === p.govHash ? claimPlace.about : null;
  const claim = <ClaimPanel p={p} own={own} collateral={trust.collateral.verdict} describe={describeStep} />;

  const t = row.tally?.value;
  const active = p.endEpoch > now;
  // Only link a URL that is the hash-committed one (the synchronous check passed), and only an outside page: a link back to
  // Governance (often the default for a proposal made here) would just reload this page.
  const host = row.content.ok ? externalPageHost(p.url) : null;
  const sched = row.schedule;
  const chain = trust.chain.report;
  // The proven threshold replaces the bridge's once the chain is verified.
  const threshold = thresholdFact(chain, row.threshold);
  const paid = paymentsFact(chain);
  // Proven data decides "in the next budget" once the badge is Verified; until then it is the fresher tally's flag (as on the list),
  // under a lesser badge.
  const inBudget = trust.funded ?? !!pickTally(row.platformTally, row.bridgeTally)?.value.inNextBudget;
  // Not due until a later superblock, by the schedule: "not in the next budget" is no warning, and the next deadline is not its own.
  const later = row.startsLater && !trust.funded ? row.startsLater : null;
  const state = t && row.absYes !== null && threshold ? passState(row.absYes, threshold.value, later ? undefined : inBudget) : null;
  // Nothing left that can pay it: the list's estimate (with its slack) and, once there is one, the verified chain's "N more possible"
  // fact must both say so, so the page never shows "0 more possible" next to a passing bar, nor "1 payment left" above "no more".
  const payments = chain?.payments ?? null;
  // whether voting is offered: the proven record's flag, never a newer bridge tally's alone
  const gateInBudget = trust.funded ?? !!(row.platformTally ?? row.tally)?.value.inNextBudget;
  const lameDuck = row.lameDuck && !gateInBudget && (!payments || payments.remainingEstimate <= 0);
  // the verified chain's schedule once there is one (the deadline height is then proven, its time Core's own estimate)
  const untilDeadline = chain ? chain.schedule.deadlineEstTime - now : cycle ? votingDeadlineTime(cycle.value, params) - now : null;

  return (
    <article className="proposal">
      <p className="crumbs">
        <Link to={active ? '/' : '/past'}>‹ {active ? 'Active proposals' : 'Past proposals'}</Link>
      </p>
      {check.status === 'failed' && (
        <p className="invalid-banner" role="alert" data-testid="invalid-banner">
          <b>This proposal failed verification:</b> {check.reason}.{' '}
          {row.content.ok ? 'It is hidden from the proposal lists.' : 'It is hidden from the proposal lists and its link is disabled.'}{' '}
          <button type="button" className="linkish" onClick={() => setDrawer(true)}>
            See what failed
          </button>
        </p>
      )}

      <header className="p-hero">
        <div className="p-title">
          <h1>{p.name}</h1>
          <TrustBadge level={trust.aggregate.level} reason={trust.aggregate.reason} onOpen={() => setDrawer(true)} />
        </div>
        <div className="p-owner">
          <OwnerValue p={p} own={own} />
          <RejectedClaims own={own} />
        </div>
      </header>

      <div className="p-layout">
        <div className="p-main">
          <section className="panel p-ask" aria-label="Funding">
            <p className="p-amount">
              <span className="num">{formatDash(p.paymentAmount)}</span> <span className="p-per">{sched?.oneTime ? 'one payment' : perPayment(params)}</span>
            </p>
            {sched && !sched.oneTime && sched.total > 0 && (
              <p className="muted">
                {sched.remaining === 0 ? 'No payments left' : `${formatInt(sched.remaining)} of ${formatInt(sched.total)} payments left`}, {formatDash(p.paymentAmount * sched.total)} in total
              </p>
            )}
            {lameDuck ? (
              <LameDuckPageStatus
                total={sched?.total ?? 0}
                paid={payments ? { count: payments.paid.length, atLeast: isLowerBound(payments), firm: payments.othersComplete !== false && !payments.anchor?.weak } : null}
                endEpoch={p.endEpoch}
                counting={!chain && !trust.chain.error && !trust.chain.unavailable}
              />
            ) : state && threshold && row.absYes !== null ? (
              <FundingMeter absYes={row.absYes} threshold={threshold.value} state={state} />
            ) : (
              <p className="muted">{tallies.loading ? 'Reading the votes…' : t ? 'Waiting for the budget cycle' : 'No votes counted yet'}</p>
            )}
            {later && <StartsLaterPageStatus later={later} />}
            {active && !lameDuck && !later && t && (
              <p className="p-status">
                {inBudget ? <span className="tag tag-pass">In the next budget</span> : state?.passing ? <span className="tag tag-warn">Passing, but the next budget is full</span> : null}
                {untilDeadline !== null && (
                  <span className="muted">{untilDeadline > 0 ? `Voting closes in ${formatDuration(untilDeadline)}` : 'Voting for this payout has closed; new votes count toward the next one'}</span>
                )}
              </p>
            )}
            {t && (
              <p className={`p-votes${lameDuck ? ' p-votes-dim' : ''}`} data-testid="p-votes" aria-label={`Masternode votes, weighted: ${t.yesWeighted} yes, ${t.noWeighted} no, ${t.abstainWeighted} abstain`}>
                <span>
                  <b>{formatInt(t.yesWeighted)}</b> yes
                </span>
                <span>
                  <b>{formatInt(t.noWeighted)}</b> no
                </span>
                <span>
                  <b>{formatInt(t.abstainWeighted)}</b> abstain
                </span>
                <span className="muted small" data-testid="p-voters" title={`${formatInt(t.yesCount)} yes, ${formatInt(t.noCount)} no, ${formatInt(t.abstainCount)} abstain; counted at block ${formatInt(t.asOfHeight)}`}>
                  {formatInt(t.yesCount + t.noCount + t.abstainCount)} masternodes voted; evonodes count 4 times
                </span>
                {lameDuck && <span className="small muted">These votes no longer affect payment.</span>}
              </p>
            )}
            {tallies.error && <ReadError error={tallies.error} what="Platform" lead="The tally could not be read" onRetry={() => setTalliesAttempt((n) => n + 1)} />}
            <VoteCta proposal={p} active={active && !lameDuck} />
          </section>

          {active && !lameDuck && k.status === 'open' && (
            <ErrorBoundary what="masternode voting">
              <ProposalVotePanel proposal={p} onVerify={() => setDrawer(true)} />
            </ErrorBoundary>
          )}

          <section className="p-about" aria-labelledby="about-title">
            <h2 id="about-title">About this proposal</h2>
            {/* first under the heading: what loads below (the description) never pushes it out of view */}
            {describe && !isOwner && <DescribeGuide own={own} ownerId={ownerId} />}
            {ownerId && (
              <ErrorBoundary what="owner's description">
                <OwnerPost
                  govHash={p.govHash}
                  ownerId={ownerId}
                  post={post}
                  trustLevel={trust.aggregate.level}
                  autoEdit={describe}
                  onAutoEdit={() => navigate({ pathname: loc.pathname, search: loc.search, hash: '' }, { replace: true })}
                />
              </ErrorBoundary>
            )}
            {descriptionLoading && (
              <p className="muted" role="status">
                <span className="spinner" aria-hidden="true" /> Loading description…
              </p>
            )}
            {!hasDescription && (host || !descriptionLoading) && (
              <p className="muted" data-testid="about-none">
                {host ? (
                  <>
                    The owner describes it on their own page:{' '}
                    <a href={p.url} target="_blank" rel="noopener noreferrer nofollow ugc" className="ext">
                      {host}
                      <span className="visually-hidden"> (opens another site)</span>
                    </a>
                  </>
                ) : !row.content.ok && p.url ? (
                  'The proposal’s link isn’t shown: its data didn’t pass the hash check.'
                ) : p.url && !urlHost(p.url) ? (
                  'The proposal’s link isn’t a web address.'
                ) : (collateralSettled(trust.collateral.verdict) && !own.loading && !own.error && !ownerId) || (post.current && post.state && !post.state.post && !post.state.error) ? (
                  'The owner set no description.'
                ) : (
                  '\u00a0'
                )}
              </p>
            )}
            {claimAbout === true && claim}
          </section>

          <ErrorBoundary what="discussion">
            <Discussion
              govHash={p.govHash}
              featured={featured}
              composerNote={unclaimed ? "This posts a comment in the discussion. Only the proposal's owner can write the description above." : undefined}
            />
          </ErrorBoundary>
        </div>

        <aside className="p-side" aria-label="Summary">
          <section className="panel">
            <h2 className="panel-title">Summary</h2>
            <dl className="kv" data-testid="summary">
              {paid && (
                <div>
                  <dt>Paid so far</dt>
                  <dd>
                    {paid.made.text}, {paid.remaining.text}
                  </dd>
                </div>
              )}
              <div>
                <dt>Runs</dt>
                <dd>
                  {formatDate(p.startEpoch)} to {formatDate(p.endEpoch)}
                </dd>
              </div>
              {host && (
                <div>
                  <dt>Website</dt>
                  <dd>
                    <a href={p.url} target="_blank" rel="noopener noreferrer nofollow ugc" className="ext">
                      {host}
                    </a>
                  </dd>
                </div>
              )}
              <div>
                <dt>Submitted</dt>
                <dd>{formatDateTime(p.time)}</dd>
              </div>
            </dl>
            <button type="button" className="linkish small" onClick={() => setDrawer(true)}>
              Hashes, raw data and every check
            </button>
          </section>
          {claimAbout === false && claim}
        </aside>
      </div>

      <VerificationDrawer sp={sp} trust={trust} cycle={cycle?.value ?? null} open={drawer} onClose={() => setDrawer(false)} />
    </article>
  );
}

/**
 * Arrived to write the description but cannot yet: says what comes first, with that step right below it (or the sign-in). Accepting
 * a naming takes focus itself (the button); otherwise this note does.
 */
function DescribeGuide({ own, ownerId }: { own: Ownership; ownerId: string | null }) {
  const { session } = useForum();
  const ref = useRef<HTMLDivElement>(null);
  const named = own.verdict?.named ?? null;
  const accepting = !!session && !!named && !named.accepted && named.identityId === session.identityId;
  const key = own.loading ? 'loading' : own.error ? 'error' : !session ? 'signin' : accepting ? 'accept' : ownerId ? 'other' : 'claim';
  useEffect(() => {
    if (key === 'loading' || key === 'accept') return;
    ref.current?.scrollIntoView({ block: 'center' });
    ref.current?.focus({ preventScroll: true });
  }, [key]);
  return (
    <div ref={ref} tabIndex={-1} className="notice-box describe-guide" data-testid="describe-guide" data-step={key}>
      {key === 'loading' && <p className="muted">Checking who owns this proposal…</p>}
      {key === 'error' && (
        <>
          <p>
            <b>Could not check who owns this proposal</b> ({own.error}), so the way to its description is not known yet.
          </p>
          <p className="form-actions">
            <button type="button" className="btn" onClick={own.reload} data-testid="describe-retry">
              Try again
            </button>
          </p>
        </>
      )}
      {key === 'signin' && (
        <>
          <p>
            {ownerId ? (
              <>
                <b>To write the description, sign in as the proposal's owner,</b> <IdentityName id={ownerId} />. The editor opens here once you have.
              </>
            ) : named ? (
              <>
                <b>To write the description, sign in as the identity its link names,</b> <IdentityName id={named.identityId} />. You accept ownership once, then the
                editor opens here.
              </>
            ) : (
              <>
                <b>No one has claimed this proposal yet.</b> If you created it, sign in to claim it with a signature from its payment address; once the claim is confirmed
                you can write the description here.
              </>
            )}
          </p>
          <p className="form-actions">
            <button type="button" className="btn btn-primary" onClick={openSignIn} data-testid="describe-signin">
              Sign in
            </button>
          </p>
        </>
      )}
      {key === 'accept' && (
        <p>
          <b>One step first: accept ownership below.</b> The proposal's link names your identity; once the acceptance is confirmed, the description editor opens here.
        </p>
      )}
      {key === 'other' && ownerId && (
        <p>
          <b>Only the proposal's owner can write its description:</b> <IdentityName id={ownerId} />. Sign in as that identity to write it
          {/* an accepted naming (method 1) is the strongest proof: no claim can outrank it, and none is offered */}
          {own.verdict?.owner?.method === 1 ? '.' : ', or, if the proposal is yours and this owner is not, publish a stronger claim below.'}
        </p>
      )}
      {key === 'claim' && (
        <p>
          <b>Only the proposal's owner can write its description.</b> If you created it, claim it below with a signature from its payment address; the description editor
          opens here once the claim is confirmed.
        </p>
      )}
    </div>
  );
}

