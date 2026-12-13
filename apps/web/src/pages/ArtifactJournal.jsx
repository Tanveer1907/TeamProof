import React, { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BookOpen, RefreshCw } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';
import './artifact-journal.css';

const prompts = {
  Research: {
    kinds: ['Notebook', 'Methodology', 'Dataset', 'Manuscript', 'Literature review'],
    reference: 'Notebook A · cell 8',
    change: 'Describe the revision to your method, data or analysis.',
    basis: 'What did you observe, and where is it recorded?',
    limits: 'Which conclusions still need replication or review?',
  },
  Design: {
    kinds: ['Prototype', 'Wireframe', 'Design system', 'Usability study', 'Accessibility'],
    reference: 'Prototype B · screen 4',
    change: 'Describe the design decision and the interaction it changes.',
    basis: 'What did a walkthrough or usability session reveal?',
    limits: 'Which effects or user needs remain untested?',
  },
};
const availability = { described: 'Described', unavailable: 'Unavailable', unsupported: 'Unsupported format' };

function RevisionForm({ data, save, saving, error }) {
  const { dna, domain } = data;
  const [requirement, setRequirement] = useState('');
  const selected = dna.requirements.find(item => item.id === requirement);
  const prompt = prompts[domain];
  function submit(event) {
    event.preventDefault();
    if (!selected || saving) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    for (const key of Object.keys(fields)) fields[key] = fields[key].trim();
    save({ ...fields, expectedRevision: data.latest, dnaId: dna.id });
  }

  return (
    <section className="at-card">
      <h2 id="journal-entry" tabIndex={-1}>Add a revision</h2>
      <p className="at-help">Project members can read saved entries. Corrections require a new revision.</p>
      <form autoComplete="off" onSubmit={submit}>
        <fieldset disabled={saving}>
          <label>Requirement
            <select name="requirementId" required value={requirement} onChange={event => setRequirement(event.target.value)}>
              <option value="" disabled>Choose from DNA version {dna.version}</option>
              {dna.requirements.map(item => <option key={item.id} value={item.id}>{item.id} · {item.text}</option>)}
            </select>
          </label>
          {selected && <p className="at-help"><strong>Acceptance criteria</strong> · {selected.acceptance}</p>}
          <label>Artifact type
            <select required name="kind" defaultValue="">
              <option value="" disabled>Choose a type</option>
              {prompt.kinds.map(kind => <option value={kind} key={kind}>{kind}</option>)}
            </select>
          </label>
          <label>Source reference
            <input required name="locator" maxLength={120} placeholder={prompt.reference} aria-describedby="journal-reference" />
          </label>
          <p id="journal-reference" className="at-help">Identify a location in plain text. Leave out web addresses and private file paths.</p>
          <label>Original availability
            <select required name="availability" defaultValue="">
              <option value="" disabled>Choose availability</option>
              {Object.entries(availability).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
            </select>
          </label>
          <label>Work date
            <input type="date" required name="workDate" max={new Date().toISOString().slice(0, 10)} aria-describedby="journal-date" />
          </label>
          <p id="journal-date" className="at-help">Use today’s date in UTC or an earlier date.</p>
          <label>Your role<input required name="role" maxLength={100} /></label>
          <label>What changed<textarea required name="change" rows={3} maxLength={800} placeholder={prompt.change} /></label>
          <label>Supporting observation<textarea required name="basis" rows={3} maxLength={600} placeholder={prompt.basis} /></label>
          <label>Limits<textarea required name="limitation" rows={2} maxLength={400} placeholder={prompt.limits} /></label>
          {error && <p role="alert">{error}</p>}
          <button className="at-primary" type="submit">{saving ? 'Saving…' : 'Save revision'}</button>
        </fieldset>
      </form>
    </section>
  );
}

const sourceLabels = {
  change: 'What changed', basis: 'Supporting observation', limitation: 'Limits', acceptance: 'Acceptance criteria',
};

function matchesRevision(draft, entry) {
  const ref = draft?.reference;
  return ref?.revision === entry.revision && ref.dnaVersion === entry.dnaVersion &&
    ref.requirementId === entry.requirementId && Object.hasOwn(sourceLabels, ref.field) &&
    typeof ref.excerpt === 'string' && ref.excerpt.trim() && entry[ref.field].includes(ref.excerpt) &&
    typeof draft.question === 'string' && draft.question.trim() &&
    draft.promptVersion === 'journal-question-1' &&
    ((draft.mode === 'on-device' && draft.provider === 'Apple Foundation Models') ||
      (draft.mode === 'fallback' && draft.provider === 'Local rules'));
}

function ReviewQuestion({ entry, path, onBlocked }) {
  const request = useRef(null);
  const [draft, setDraft] = useState(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    function clear() {
      request.current?.abort();
      request.current = null;
      setDraft(null);
      setPending(false);
      setError('');
    }
    document.addEventListener('visibilitychange', clear);
    window.addEventListener('pagehide', clear);
    return () => {
      request.current?.abort();
      document.removeEventListener('visibilitychange', clear);
      window.removeEventListener('pagehide', clear);
    };
  }, []);

  async function ask() {
    if (request.current || document.hidden) return;
    request.current = new AbortController();
    const { signal } = request.current;
    setPending(true);
    setDraft(null);
    setError('');
    try {
      const { data } = await api.post(path + '/question', { revision: entry.revision }, { signal, timeout: 30000 });
      if (signal.aborted) return;
      if (matchesRevision(data, entry)) setDraft(data);
      else setError('The draft could not be matched to this revision. Refresh the journal and try again.');
    } catch (err) {
      if (signal.aborted) return;
      if ([401, 403, 404].includes(err.status)) onBlocked('This revision is no longer available to you.');
      else if (err.status === 409) onBlocked('The approved citation is unavailable. Reload the journal to check it.');
      else if (err.status === 429) setError('Too many requests. Wait a minute before drafting another question.');
      else setError('Couldn’t draft a question. Check your connection to the local app and try again.');
    } finally {
      if (!signal.aborted) {
        request.current = null;
        setPending(false);
      }
    }
  }

  const reference = draft?.reference;
  return (
    <div className="journal-question">
      <p id={'question-help-' + entry.revision}>
        On request, TeamProof drafts one question on this device using a local model when available.
        Otherwise it uses local rules. Drafts are never saved and cannot approve or issue contributions.
      </p>
      <button type="button" onClick={ask} aria-disabled={pending} aria-describedby={'question-help-' + entry.revision}>
        Draft review question
      </button>
      {error && <p role="alert">{error}</p>}
      <div role="status" aria-atomic="true">
        {pending && <p>Drafting a question…</p>}
        {draft && (
          <div className="journal-draft">
            <div className="at-row">
              <strong>{draft.mode === 'fallback' ? 'Rule-based question' : 'On-device question'}</strong>
              <span>{draft.provider}</span>
            </div>
            <p><bdi>{draft.question}</bdi></p>
            <figure>
              <figcaption>
                Revision {reference.revision} · DNA version {reference.dnaVersion} · {reference.requirementId} · {sourceLabels[reference.field]}
              </figcaption>
              <blockquote><bdi>{reference.excerpt}</bdi></blockquote>
            </figure>
            <p>Check the draft against the cited text before using it in a review.</p>
          </div>
        )}
      </div>
    </div>
  );
}

function Entry({ entry, path, onBlocked }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <li>
      <div className="at-row">
        <h3>Revision {entry.revision}</h3>
        <time dateTime={entry.recordedAt}>Recorded {new Date(entry.recordedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
      </div>
      <div className="journal-citation">
        <strong>{entry.kind} · {entry.locator}</strong>
        <p>Original · {availability[entry.availability]}</p>
        <p>Reported role · {entry.role}</p>
        <p>Work date · {entry.workDate}</p>
      </div>
      <dl>
        <dt>What changed</dt><dd>{entry.change}</dd>
        <dt>Supporting observation</dt><dd>{entry.basis}</dd>
        <dt>Limits</dt><dd>{entry.limitation}</dd>
        <dt>DNA version {entry.dnaVersion} · {entry.requirementId}</dt><dd>{entry.requirementText}</dd>
        <dt>Acceptance criteria</dt><dd>{entry.acceptance}</dd>
      </dl>
      <details name="journal-review" onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary>Review notes and questions</summary>
        {entry.findings.map((line, i) => <p key={i}>{line}</p>)}
        {entry.questions.map((line, i) => <p key={i}>{line}</p>)}
        {expanded && <ReviewQuestion entry={entry} path={path} onBlocked={onBlocked} />}
      </details>
    </li>
  );
}

export function ArtifactJournal({ projectId, evidence }) {
  const { user } = useAuth();
  const [cursors, setCursors] = useState([]);
  const before = cursors.at(-1);
  const path = '/projects/' + projectId + '/evidence/' + evidence._id + '/journal';
  const query = useQuery({
    queryKey: ['attribution', user._id, projectId, evidence._id, 'journal', before],
    queryFn: async ({ signal }) => (await api.get(before ? path + '/before/' + before : path,
      { signal, timeout: 10000 })).data,
    retry: false, gcTime: 0, networkMode: 'always',
  });
  const request = useRef(null);
  const heading = useRef(null);
  const focusHistory = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState('');
  useEffect(() => () => request.current?.abort(), []);
  const { data } = query;
  useEffect(() => {
    if (focusHistory.current && query.isSuccess && !query.isFetching && heading.current) {
      heading.current.focus();
      focusHistory.current = false;
    }
  }, [data, query.isSuccess, query.isFetching, blocked]);

  async function save(body) {
    if (request.current || query.isFetching || !data.canAppend || before) return;
    request.current = new AbortController();
    const { signal } = request.current;
    setSaving(true);
    setError('');
    try {
      await api.post(path, body, { signal, timeout: 15000 });
      if (signal.aborted) return;
      focusHistory.current = true;
      await query.refetch();
    } catch (err) {
      if (signal.aborted) return;
      if (err.status === 400) setError('Check all fields. Use a plain text reference and a valid work date.');
      else if (err.status === 409) setBlocked('The journal or Project DNA changed. Reload and review the current version before entering a revision.');
      else if ([403, 404].includes(err.status)) setBlocked('This revision is no longer available to you.');
      else setBlocked('Couldn’t confirm the save. Reload the journal and check the latest entry before trying again.');
    } finally {
      request.current = null;
      if (!signal.aborted) setSaving(false);
    }
  }

  function move(next) {
    setCursors(next);
    setError('');
    focusHistory.current = true;
  }

  if (blocked || query.isError) return (
    <div className="at-card at-row" role="alert">
      <p>{blocked || (query.error.status === 409 ? 'A historical revision or its approved citation is unavailable.'
        : [403, 404].includes(query.error.status) ? 'You cannot access this journal.' : 'Couldn’t load the journal.')}</p>
      <button disabled={query.isFetching} onClick={async () => {
        await query.refetch();
        setBlocked('');
      }}>Reload journal</button>
    </div>
  );
  if (!data) return <p role="status">Loading the journal…</p>;

  return (
    <div className="artifact-journal">
      {query.isFetching && <p role="status">Refreshing the journal…</p>}
      <div hidden={query.isFetching}>
        <div className="at-banner">
          <div>
            <span>{data.domain} · {evidence.evidenceIdStr}</span>
            <h2>{evidence.title}</h2>
            <p>Evidence contributor · <bdi>{evidence.contributor?.name || 'Name unavailable'}</bdi></p>
            <p>These entries describe reported work. They do not establish authorship or confirm a contribution.</p>
          </div>
          <button disabled={saving} onClick={() => query.refetch()}><RefreshCw size={16} /> Refresh</button>
        </div>
        {before ? (
          <div className="journal-intro at-row">
            <p>Viewing earlier revisions.</p>
            <button onClick={() => move([])}>Latest revisions</button>
          </div>
        ) : data.canAppend && data.dna ? (
          <button className="journal-skip" onClick={() => document.getElementById('journal-entry')?.focus()}>
            Go to revision form
          </button>
        ) : (
          <div className="journal-intro">
            <strong>Read-only journal</strong>
            <p>{data.dna ? 'Only the contributor can add revisions.'
              : 'Adding revisions requires approved ' + data.domain + ' Project DNA.'}</p>
          </div>
        )}
        <div className={!before && data.canAppend && data.dna ? 'journal-columns' : 'journal-history'}>
          <section className="at-card">
            <h2 tabIndex={-1} ref={heading}><BookOpen size={18} /> Revision history</h2>
            {!data.entries.length && <p className="at-help">No revisions recorded yet.</p>}
            <ol>
              {data.entries.map(entry => (
                <Entry entry={entry} key={entry.revision + ':' + query.dataUpdatedAt} path={path} onBlocked={setBlocked} />
              ))}
            </ol>
            {(before || data.older) && (
              <nav className="at-row" aria-label="Revision history pages">
                <button disabled={!before} onClick={() => move(cursors.slice(0, -1))}>Newer revisions</button>
                <button disabled={!data.older || saving} onClick={() => move([...cursors, data.older])}>Older revisions</button>
              </nav>
            )}
          </section>
          {!before && data.canAppend && data.dna && (
            <RevisionForm key={data.latest + ':' + data.dna.id} data={data} save={save} saving={saving} error={error} />
          )}
        </div>
      </div>
    </div>
  );
}
