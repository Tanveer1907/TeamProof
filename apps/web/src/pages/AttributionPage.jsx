import React, { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import { GitPullRequest, History, RefreshCw } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';
import './attribution.css';
import { ArtifactJournal } from './ArtifactJournal.jsx';
import { SharePanel } from './SharePanel.jsx';

const states = {
  none: 'No attribution', requested: 'Recognition requested', pending: 'Awaiting confirmation',
  correction: 'Correction requested', confirmed: 'Confirmed', declined: 'Declined',
  disputed: 'Dispute open', responded: 'Leader responded', appealed: 'Awaiting mediation',
  mediated: 'Recommendation recorded',
};
const commands = {
  request: ['Request recognition', 'Recognition requested', 'Describe your role. Only the project leader can issue an attribution.'],
  issue: ['Issue attribution', 'Attribution issued', 'Issuing a version requires fresh confirmation, including after corrections.'],
  decline: ['Decline request', 'Request declined', 'Explain why this request was declined. The contributor may request recognition again.'],
  confirm: ['Confirm attribution', 'Contributor confirmed', 'Confirm only if the latest attribution describes your work accurately. Independent review is separate.'],
  correct: ['Request correction', 'Correction requested', 'Explain what needs to change. Recognition is suspended during correction.'],
  attest: ['Attest independently', 'Independently attested', 'Review the leader’s work independently. Only proceed if you have no conflict of interest.'],
  dispute: ['Open dispute', 'Dispute opened', 'Explain which part of the record you dispute. Recognition is suspended until a new attribution is confirmed.'],
  reply: ['Reply to dispute', 'Leader replied', 'You can reply once. Address the contributor’s concerns and explain any proposed changes.'],
  appeal: ['Request mediation', 'Mediation requested', 'Eligible project faculty will see this appeal note. Include enough context for them to review it without earlier private notes.'],
  recuse: ['Recuse myself', 'Reviewer recused', 'Explain why you are stepping aside. You will lose access to this appeal and cannot recommend an outcome.'],
  mediate: ['Record recommendation', 'Faculty recommendation added', 'Recommend a way forward. Your recommendation cannot grant recognition or confirm a contribution.'],
  withdraw: ['Return to correction', 'Dispute withdrawn', 'Explain what still needs correction. Closing this dispute keeps its history and does not restore recognition.'],
};

const disputeGuidance = {
  disputed: 'Recognition is suspended. The contributor can request mediation now, without waiting for a leader reply.',
  responded: 'The contributor can request mediation. The leader can issue a revised attribution for fresh confirmation.',
  appealed: 'A conflict-free faculty reviewer may recommend a resolution. If no reviewer is available, the appeal stays open until the contributor returns it to correction.',
  mediated: 'The recommendation is advisory. A new issuance needs fresh confirmation, with independent attestation for leader work.',
};

// Keep only the material needed for the authorized review, even in the query cache.
function scopeHistory(chain) {
  if (!chain.limited) return chain;
  if (chain.state === 'appealed') {
    const appeal = chain.events.find(event => event.action === 'appeal');
    return { ...chain, events: appeal ? [{ at: appeal.at, note: appeal.note }] : [] };
  }
  return { ...chain, events: chain.events.filter(event => ['issue', 'attest'].includes(event.action)) };
}

function useScopedRead(scope, path, select = value => value) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ['attribution', user._id, ...scope],
    enabled: Boolean(path), retry: false, gcTime: 0, networkMode: 'always',
    queryFn: async ({ signal }) => select((await api.get(path, { signal, timeout: 10000 })).data),
  });
}

function ReadState({ query }) {
  if (!query.isError) return <p role="status">Checking access…</p>;
  const message = query.error.status === 403 ? 'You don’t have access to this record.'
    : query.error.status === 404 ? 'This record is unavailable.' : 'Couldn’t load this information.';
  return (
    <div className="at-row" role="alert">
      {message}<button onClick={() => query.refetch()}>Try again</button>
    </div>
  );
}

function AppealNote({ appeal }) {
  return (
    <section className="at-card">
      <h2>Appeal note</h2>
      <p className="at-help">You can review the contributor’s appeal. Earlier private notes are hidden.</p>
      <p className="at-appeal-note"><bdi>{appeal.note}</bdi></p>
      <time dateTime={appeal.at}>{new Date(appeal.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
    </section>
  );
}

function Timeline({ events, limited }) {
  const { user } = useAuth();
  return (
    <section className="at-card">
      <h2><History size={18} /> {limited ? 'Attribution for review' : 'Attribution history'}</h2>
      {limited && <p className="at-help">Only the issued attribution and independent attestation are visible here.</p>}
      {!events.length && <p className="at-help">No actions yet. Evidence review and contribution confirmation are recorded separately.</p>}
      <ol>
        {events.map(({ sequence, action, at, actorId, note, details, retain }) => (
          <li key={sequence}>
            <div className="at-row">
              <h3>#{sequence} · {commands[action][1]}</h3>
              <time dateTime={at}>{new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
            </div>
            <p className="at-meta">{actorId === user._id ? 'You' : 'Actor'} · <code>{actorId}</code></p>
            {details && (
              <div className="at-claim">
                <strong>{details.role}</strong>
                <p>{details.description}</p>
                <p>Work date · {details.workDate}</p>
                <p>{details.requirementId ? 'Requirement · ' + details.requirementId : 'Unplanned work · ' + details.unplannedReason}</p>
                {details.source && (
                  <details>
                    <summary>Signed fixture reference</summary>
                    <p>GitHub identity unverified. The leader reviewed a local fixture.</p>
                    <p>Source <code>{details.source.id}</code></p>
                    <p>Revision <code>{details.source.revisionDigest}</code></p>
                  </details>
                )}
                <p className="at-meta">DNA revision · <code>{details.dnaId}</code></p>
              </div>
            )}
            <p><span className="at-meta">Note · </span><bdi>{note}</bdi></p>
            {retain === true && <p className="at-meta">This participant allowed private recognition for this version.</p>}
          </li>
        ))}
      </ol>
    </section>
  );
}

function IssueFields({ revision }) {
  const [requirement, setRequirement] = useState('');
  const item = revision.content.requirements.find(row => row.id === requirement);
  return (
    <>
      <label>Role<input name="role" maxLength={120} required /></label>
      <label>Description<textarea name="description" rows={3} maxLength={1000} required /></label>
      <label>Work date<input name="workDate" type="date" aria-describedby="at-date-hint" max={new Date().toISOString().slice(0, 10)} required /></label>
      <p id="at-date-hint" className="at-help">Use today’s date in UTC or an earlier date.</p>
      <label>Requirement
        <select name="requirement" value={requirement} onChange={e => setRequirement(e.target.value)} required>
          <option value="" disabled>Choose from DNA version {revision.version}</option>
          {revision.content.requirements.map(row => <option key={row.id} value={row.id}>{row.id} · {row.text}</option>)}
          <option value="unplanned">Unplanned work</option>
        </select>
      </label>
      {item && <p className="at-help">DNA version {revision.version} · {item.text}</p>}
      {requirement === 'unplanned' && <label>Unplanned reason<textarea name="reason" maxLength={300} required /></label>}
    </>
  );
}

function RecognitionConsent({ action, ownWork }) {
  const [allowed, setAllowed] = useState(false);
  const permission = {
    issue: ownWork ? 'An independent reviewer must also agree when attesting to your work.'
      : 'The contributor must also agree when confirming this version.',
    confirm: 'Your project leader agreed when issuing this version. You decide whether to include it.',
    attest: 'The leader agreed when issuing their own work. Your independent agreement is also required.',
  };
  return (
    <div className="at-retain">
      <label className="at-check">
        <input type="checkbox" name="retain" autoComplete="off" aria-describedby="at-retain-help"
          checked={allowed} onChange={event => setAllowed(event.target.checked)} />
        Allow private recognition
      </label>
      <p id="at-retain-help">
        {permission[action]} After membership ends, only the contributor sees totals by domain, work year and confirmation type.
        This is optional for each version and does not affect ordinary recognition.
      </p>
    </div>
  );
}

function ActionPanel({ projectId, contributorId, chain, send, saving, error }) {
  const { user } = useAuth();
  const [choice, setChoice] = useState('');
  const actions = chain.actions;
  const action = actions.includes(choice) ? choice : actions[0];
  const issuing = action === 'issue';
  const needsDeclaration = action === 'attest' || action === 'mediate';
  const issue = chain.events.find(event => event.action === 'issue');
  const ownWork = user._id === contributorId;
  // A promotion after someone else issued the work cannot substitute for the contributor's consent.
  const canRetain = issuing || (issue?.retain === true && Boolean(contributorId) &&
    ((action === 'confirm' && ownWork) || (action === 'attest' && issue.actorId === contributorId)));
  const dna = useScopedRead([projectId, 'dna'], issuing ? '/projects/' + projectId + '/dna' : null);
  const current = dna.data?.current;

  const submit = event => {
    event.preventDefault();
    if (saving || !actions.includes(action) || (issuing && (!current || dna.isFetching || dna.isError))) return;
    const form = new FormData(event.currentTarget);
    const body = { action, expectedSequence: chain.sequence, note: form.get('note').trim() };
    if (needsDeclaration) body.conflictFree = form.has('conflictFree');
    if (canRetain && form.has('retain')) body.retain = true;
    if (issuing) {
      const planned = form.get('requirement') !== 'unplanned';
      body.details = {
        dnaId: current.id,
        requirementId: planned ? form.get('requirement') : null,
        unplannedReason: planned ? '' : form.get('reason').trim(),
        role: form.get('role').trim(), description: form.get('description').trim(), workDate: form.get('workDate'),
      };
    }
    send(body);
  };

  return (
    <section className="at-card">
      <h2>Your next action</h2>
      {!actions.length ? (
        <p className="at-help">{chain.state === 'pending'
          ? 'Waiting for the contributor or an eligible independent reviewer to respond.'
          : 'There are no actions available to you on this record.'}</p>
      ) : (
        <form autoComplete="off" onSubmit={submit}>
          <label>Action
            <select disabled={saving} value={action} onChange={e => setChoice(e.target.value)}>
              {actions.map(code => <option key={code} value={code}>{commands[code][0]}</option>)}
            </select>
          </label>
          <p id="at-action-help" className={action === 'appeal' ? 'at-disclosure' : 'at-help'}>{commands[action][2]}</p>
          {issuing && (dna.isError || !dna.data || dna.isFetching) && <ReadState query={dna} />}
          {issuing && dna.isSuccess && !current && <p>Approve a version of <Link to="/dna">Project DNA</Link> before issuing.</p>}
          {(!issuing || (current && !dna.isError)) && (
            <fieldset key={action + (issuing ? current.id : '')} disabled={saving || (issuing && dna.isFetching)}>
              {issuing && <IssueFields revision={current} />}
              <label>Note<textarea name="note" rows={3} maxLength={500} aria-describedby="at-action-help" required /></label>
              {needsDeclaration && (
                <label className="at-check"><input type="checkbox" name="conflictFree" required /> I have no conflict of interest</label>
              )}
              {canRetain && <RecognitionConsent action={action} ownWork={ownWork} />}
              {error && <p role="alert">{error}</p>}
              <button type="submit" className="at-primary">{saving ? 'Saving…' : commands[action][0]}</button>
            </fieldset>
          )}
        </form>
      )}
    </section>
  );
}

function Attribution({ projectId, evidence }) {
  const client = useQueryClient();
  const { user } = useAuth();
  const path = '/projects/' + projectId + '/attributions/' + evidence._id;
  const chain = useScopedRead([projectId, evidence._id], path, scopeHistory);
  const [archive, setArchive] = useState(null);
  const limited = chain.data?.limited;
  const mediation = limited && chain.data.state === 'appealed';
  const cursors = !limited && archive?.sequence === chain.data?.sequence ? archive?.cursors ?? [] : [];
  const before = cursors.at(-1);
  const earlier = useScopedRead([projectId, evidence._id, 'history', before],
    before && !chain.isError && !chain.isFetching ? path + '/history/' + before : null);
  const page = before ? earlier.data?.events : chain.data?.events;
  function move(next) {
    setArchive({ sequence: chain.data.sequence, cursors: next });
    if (!next.length) chain.refetch();
    document.getElementById('history-start')?.focus();
  }
  const request = useRef(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [receipt, setReceipt] = useState(null);
  const receiptHeading = useRef(null);
  useEffect(() => { receiptHeading.current?.focus(); }, [receipt]);
  useEffect(() => {
    if (receipt && chain.isSuccess && chain.data.sequence > receipt.sequence) setReceipt(null);
  }, [receipt, chain.isSuccess, chain.data]);
  useEffect(() => () => request.current?.abort(), []);

  function refresh() {
    setNotice('');
    setError('');
    client.invalidateQueries({ queryKey: ['attribution', user._id, projectId, 'dna'] });
    chain.refetch();
  }

  async function send(body) {
    if (request.current || chain.isFetching || chain.isError) return;
    request.current = new AbortController();
    const { signal } = request.current;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const { data } = await api.post(path, body, { signal, timeout: 15000 });
      if (signal.aborted) return;
      // Recusal and recommendation end the reviewer's access on the next read.
      if (data.recorded) setReceipt({
        sequence: body.expectedSequence,
        message: body.action === 'recuse' ? 'Recusal recorded' : 'Recommendation recorded',
      });
      await chain.refetch();
    } catch (err) {
      if (signal.aborted) return;
      if (err.status === 400) {
        setError(body.action === 'issue'
          ? 'Check the fields and work date. Use Refresh to load the latest Project DNA, then review the requirement again.'
          : 'Enter a note with more than spaces and check your response.');
      } else {
        setNotice(err.status === 409 ? 'This record changed. Check the latest history before continuing.'
          : 'Couldn’t confirm the update. Check the latest history before trying again.');
        await chain.refetch();
      }
    } finally {
      request.current = null;
      if (!signal.aborted) setSaving(false);
    }
  }

  if (receipt) return (
    <section className="at-card at-receipt">
      <div role="status">
        <h2 ref={receiptHeading} tabIndex={-1}>{receipt.message}</h2>
        <p>Your response was saved. You can no longer review this appeal.</p>
      </div>
      <button type="button" disabled={saving || chain.isFetching} onClick={refresh}>
        <RefreshCw size={15} /> Refresh
      </button>
    </section>
  );
  // The recipient may read a shared summary without any access to attribution history.
  if (chain.isError && chain.error.status === 403 && user.role === 'faculty') {
    return <SharePanel projectId={projectId} evidenceId={evidence._id} recipientOnly />;
  }
  if (chain.isError || !chain.data) return <ReadState query={chain} />;
  if (mediation && !page.length) return <p role="alert">This appeal is unavailable.</p>;
  const { state, sequence } = chain.data;
  return (
    <>
      {chain.isFetching && <ReadState query={chain} />}
      <div hidden={chain.isFetching}>
        <header className="at-banner">
          <div>
            <span>{evidence.evidenceIdStr} · {evidence.contributor?.name ?? 'Contributor unavailable'}</span>
            <h2>{evidence.title}</h2>
            <p>Evidence review · {evidence.status}</p>
          </div>
          <strong role="status">{states[state]}</strong>
        </header>
        <div className="at-row at-tools">
          <span>{notice && <span role="alert">{notice}</span>}</span>
          <button type="button" disabled={saving} onClick={refresh}>
            <RefreshCw size={15} /> Refresh
          </button>
        </div>
        {!before && !saving && !chain.isFetching && state === 'confirmed' && page[0]?.action === 'confirm' &&
          <SharePanel key={sequence} projectId={projectId} evidenceId={evidence._id} />}
        {disputeGuidance[state] && <p className="at-disclosure at-dispute">{disputeGuidance[state]}</p>}
        <div className="at-grid">
          <div id="history-start" tabIndex={-1}>
            {!limited && (before || page?.at(-1)?.sequence > 1) && (
              <nav className="at-row at-tools" aria-label="Attribution history pages">
                <button disabled={!before} onClick={() => move(cursors.slice(0, -1))}>Newer events</button>
                <span>Page {cursors.length + 1}</span>
                <button disabled={!page?.length || page.at(-1).sequence <= 1 || earlier.isFetching || earlier.isError || saving}
                  onClick={() => move([...cursors, page.at(-1).sequence])}>Older events</button>
              </nav>
            )}
            {mediation ? <AppealNote appeal={page[0]} />
              : before && (!page || earlier.isError || earlier.isFetching)
                ? <ReadState query={earlier} /> : <Timeline events={page} limited={limited} />}
          </div>
          {before ? (
            <section className="at-card">
              <h2>Earlier history</h2>
              <p>Review the current record before taking action.</p>
              <button className="at-primary" onClick={() => move([])}>Return to latest</button>
            </section>
          ) : (
            <ActionPanel key={sequence + '-' + Boolean(limited)} projectId={projectId} contributorId={evidence.contributor._id}
              chain={chain.data} send={send} saving={saving} error={error} />
          )}
        </div>
      </div>
    </>
  );
}

function Choice({ label, rows, value, onChange }) {
  return (
    <label>{label}
      <select value={value} onChange={e => onChange(e.target.value)}>
        {!rows.some(row => row._id === value) && <option value="">Select {label.toLowerCase()}</option>}
        {rows.map(row => <option key={row._id} value={row._id}>{row.evidenceIdStr ? row.evidenceIdStr + ' · ' : ''}{row.title}</option>)}
      </select>
    </label>
  );
}

function MissingTarget() {
  return (
    <div className="at-card at-target" role="alert">
      <p>This review link has expired or the record is no longer available.</p>
      <Link to="/passport">Return to Passport</Link>
    </div>
  );
}

function EvidenceView({ projectId, evidence }) {
  const [journal, setJournal] = useState(false);
  const eligible = ['Research and Planning', 'UI/UX Design'].includes(evidence.category);
  return (
    <>
      {eligible && (
        <div className="journal-toggle" role="group" aria-label="Evidence view">
          <button aria-pressed={!journal} onClick={() => setJournal(false)}>Attribution</button>
          <button aria-pressed={journal} onClick={() => setJournal(true)}>Revision journal</button>
        </div>
      )}
      {eligible && journal
        ? <ArtifactJournal projectId={projectId} evidence={evidence} />
        : <Attribution projectId={projectId} evidence={evidence} />}
    </>
  );
}

function Selection({ target }) {
  const [project, setProject] = useState(target?.projectId ?? '');
  const [evidence, setEvidence] = useState(target?.evidenceId ?? '');
  const projects = useScopedRead(['projects'], '/projects', data =>
    data.projects.map(({ _id, title }) => ({ _id, title })));
  const projectId = project || projects.data?.[0]?._id;
  const authorizedProject = projects.data?.some(row => row._id === projectId) && !projects.isError;
  const records = useScopedRead([projectId, 'evidence'], authorizedProject ? '/projects/' + projectId + '/evidence' : null,
    data => data.evidence.map(({ _id, title, evidenceIdStr, contributor, status, category }) =>
      ({ _id, title, evidenceIdStr, contributor: { _id: contributor?._id, name: contributor?.name }, status, category })));
  const row = evidence ? records.data?.find(item => item._id === evidence) : records.data?.[0];
  // Pin the initial selection so a newly submitted item cannot silently change the subject.
  useEffect(() => {
    if (!project && projectId) setProject(projectId);
    if (!evidence && row) setEvidence(row._id);
  }, [project, projectId, evidence, row]);
  if (target) {
    if (projects.isError || !projects.data) return <ReadState query={projects} />;
    if (!authorizedProject) return <MissingTarget />;
    if (records.isError || !records.data) return <ReadState query={records} />;
    if (!row) return <MissingTarget />;
    return (
      <>
        <div className="at-row at-target">
          <span>{projects.data.find(item => item._id === projectId).title}</span>
          <Link to="/passport">Return to Passport</Link>
        </div>
        <EvidenceView key={projectId + row._id} projectId={projectId} evidence={row} />
      </>
    );
  }
  return (
    <>
      <div className="at-selectors">
        {projects.data?.length && !projects.isError ? (
          <Choice label="Project" rows={projects.data} value={projectId}
            onChange={id => { setProject(id); setEvidence(''); }} />
        ) : projects.isSuccess ? <p>Create or join a project to begin.</p> : <ReadState query={projects} />}
        {authorizedProject && (records.data?.length && !records.isError ? (
          <Choice label="Evidence" rows={records.data} value={evidence || row?._id || ''} onChange={setEvidence} />
        ) : records.isSuccess ? <p>Submit evidence to start an attribution.</p> : <ReadState query={records} />)}
      </div>
      {authorizedProject && row && !records.isError && (
        <EvidenceView key={projectId + row._id} projectId={projectId} evidence={row} />
      )}
    </>
  );
}

function Review({ handle }) {
  const client = useQueryClient();
  const { user } = useAuth();
  // A reload or a different account has no target. Never substitute another record.
  const [target] = useState(() => client.getQueryData(['review-target', user._id, handle]));
  return target?.projectId && target?.evidenceId ? <Selection target={target} /> : <MissingTarget />;
}

export function AttributionPage() {
  const { hash, search } = useLocation();
  return (
    <article className="at-page">
      <h1><GitPullRequest size={25} /> Contributions</h1>
      <p className="at-help">Review individual work against its source evidence and approved project context.</p>
      {search ? <MissingTarget /> : hash ? <Review key={hash} handle={hash} /> : <Selection />}
    </article>
  );
}
