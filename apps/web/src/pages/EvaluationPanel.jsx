import React, { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { LockKeyhole, Plus } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';
import './evaluation.css';
import { ReportButton } from './ReportButton.jsx';

const categories = [
  'Code quality', 'Implementation', 'Architecture', 'Documentation', 'Testing', 'Reliability',
  'UI/UX', 'Design quality', 'Research methodology', 'Individual contribution', 'Collaboration', 'Presentation',
];
const statuses = { unassessed: 'Unassessed', scored: 'Scored', na: 'Not applicable' };
const criterion = category => ({ category, weight: 1, status: 'unassessed', score: null, comment: '', evidenceId: null });

function SavedRevision({ review, evidence, readOnly }) {
  const { state, revision, reason, recordedAt, total, criteria } = review;
  return (
    <>
      <div className="ev-snapshot">
        <div>
          <div role="status"><h3>{state === 'draft' ? 'Draft' : 'Final'} revision {revision}</h3></div>
          <time dateTime={recordedAt}>{new Date(recordedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
          <p><bdi>{reason}</bdi></p>
        </div>
        <div className="ev-total">
          <span>Saved result</span>
          {total.value === null ? (
            <strong>{total.denominator ? 'Pending' : 'No applicable categories'}</strong>
          ) : (
            <>
              <strong>{total.value.toFixed(2)} / 10</strong>
              <p>Weighted sum ÷ applicable weight</p>
              <span>{total.numerator} / {total.denominator}</span>
            </>
          )}
        </div>
      </div>
      {readOnly && (
        <ol className="ev-readonly">
          {criteria.map(row => {
            const source = evidence.find(item => item._id === row.evidenceId);
            return (
              <li key={row.category}>
                <div><strong>{row.category}</strong>
                  <span>{row.status === 'scored' ? 'Score ' + row.score : statuses[row.status]} · Weight {row.weight}</span>
                </div>
                {row.comment && <p><bdi>{row.comment}</bdi></p>}
                {row.evidenceId && <p>{source ? source.evidenceIdStr + ' · ' + source.title : 'Evidence unavailable'}</p>}
              </li>
            );
          })}
        </ol>
      )}
    </>
  );
}

function Editor({ review, evidence, saving, save }) {
  const [rows, setRows] = useState(() => review?.criteria ?? [criterion('Documentation')]);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const focusRow = useRef(null);
  useEffect(() => {
    if (focusRow.current !== null) {
      document.getElementById('ev-category-' + focusRow.current)?.focus();
      focusRow.current = null;
    }
  }, [rows]);
  const update = (index, patch) => {
    setRows(current => current.map((row, i) => i === index ? { ...row, ...patch } : row));
    setError('');
  };
  const complete = rows.every(row => row.status !== 'unassessed') && rows.some(row => row.status === 'scored');
  const needsDraft = review?.state === 'final';

  function submit(event) {
    event.preventDefault();
    const state = event.nativeEvent.submitter?.value;
    if (saving || !['draft', 'final'].includes(state) || (state === 'final' && (!complete || needsDraft))) return;
    if (!reason.trim()) return setError('Explain this revision before saving.');
    if (rows.some(row => row.status !== 'unassessed' && !row.comment.trim())) {
      return setError('Add a comment to each scored or inapplicable category.');
    }
    if (rows.some(row => row.evidenceId && !evidence.some(item => item._id === row.evidenceId))) {
      return setError('Replace unavailable supporting evidence before saving.');
    }
    setError('');
    save({
      state, reason: reason.trim(),
      criteria: rows.map(row => ({
        category: row.category, weight: Number(row.weight), status: row.status,
        score: row.status === 'scored' ? Number(row.score) : null,
        comment: row.comment.trim(), evidenceId: row.evidenceId,
      })),
    });
  }

  return (
    <form autoComplete="off" onSubmit={submit}>
      <fieldset disabled={saving}>
        <legend>{review ? 'New revision' : 'Evaluation criteria'}</legend>
        <p className="ev-help">Weights start at 1. Use whole numbers up to 100. Each score needs evidence and a comment. Explain any category marked not applicable.</p>
        {rows.map((row, i) => (
          <fieldset className="ev-row" key={i}>
            <legend>Category {i + 1}</legend>
            <div className="ev-controls">
              <label>Category
                <select required id={'ev-category-' + i} value={row.category}
                  onChange={event => update(i, criterion(event.target.value))}>
                  <option disabled value="">Choose category</option>
                  {categories.map(category => (
                    <option key={category} value={category} disabled={rows.some((r, j) => j !== i && r.category === category)}>
                      {category}
                    </option>
                  ))}
                </select>
              </label>
              <label>Weight
                <input type="number" min="1" max="100" step="1" required value={row.weight}
                  onChange={event => update(i, { weight: event.target.value })} />
              </label>
              <label>Assessment
                <select value={row.status} onChange={event => update(i, { status: event.target.value, score: null })}>
                  {Object.entries(statuses).map(([status, label]) => <option key={status} value={status}>{label}</option>)}
                </select>
              </label>
              <label>Score
                <input type="number" min="1" max="10" step="1" placeholder="1–10" disabled={row.status !== 'scored'}
                  required={row.status === 'scored'} value={row.score ?? ''} onChange={event => update(i, { score: event.target.value })} />
              </label>
            </div>
            <label>Supporting evidence
              <select value={row.evidenceId ?? ''} required={row.status === 'scored'}
                onChange={event => update(i, { evidenceId: event.target.value || null })}>
                <option value="">{evidence.length ? 'Choose evidence' : 'No matching submissions'}</option>
                {row.evidenceId && !evidence.some(item => item._id === row.evidenceId) &&
                  <option value={row.evidenceId} disabled>Evidence unavailable</option>}
                {evidence.map(item => <option key={item._id} value={item._id}>{item.evidenceIdStr} · {item.title}</option>)}
              </select>
            </label>
            <label>Comment
              <textarea rows={2} value={row.comment} required={row.status !== 'unassessed'} maxLength={500}
                onChange={event => update(i, { comment: event.target.value })} />
            </label>
            {rows.length > 1 && (
              <button type="button" className="ev-remove" onClick={() => {
                focusRow.current = Math.min(i, rows.length - 2);
                setRows(rows.filter((_, j) => j !== i));
              }}>Remove category</button>
            )}
          </fieldset>
        ))}
        {rows.length < categories.length && (
          <button type="button" onClick={() => {
            focusRow.current = rows.length;
            setRows([...rows, criterion('')]);
          }}><Plus size={16} /> Add category</button>
        )}
        <label>Revision reason
          <textarea rows={2} required maxLength={400} value={reason} onChange={event => setReason(event.target.value)} />
        </label>
        <p className="ev-help">{needsDraft ? 'Save a new draft before finalizing again.'
          : 'Unassessed categories keep the result pending. Not applicable categories are excluded. A final needs at least one score.'}</p>
        {error && <p role="alert">{error}</p>}
        <div className="fw-actions">
          {saving && <p role="status">Saving revision…</p>}
          <button type="submit" value="draft">Save draft</button>
          <button type="submit" className="fw-primary" value="final" disabled={!complete || needsDraft}>Finalize evaluation</button>
        </div>
      </fieldset>
    </form>
  );
}

function SubjectReview({ userId, projectId, target, evidence, refresh }) {
  const [revision, setRevision] = useState(null);
  const [draftBase, setDraftBase] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState('');
  const request = useRef(null);
  const rechecking = useRef(false);
  const heading = useRef(null);
  const moveFocus = useRef(false);
  const path = '/projects/' + projectId + '/evaluations/' + target;
  const query = useQuery({
    queryKey: ['faculty', userId, projectId, 'evaluation', target, revision],
    queryFn: async ({ signal }) => (await api.get(revision ? path + '/history/' + revision : path,
      { signal, timeout: 10000 })).data,
    gcTime: 0, retry: false, networkMode: 'always', refetchOnWindowFocus: false,
  });
  const review = query.data?.review;
  const latest = query.data?.latest;
  useEffect(() => () => request.current?.abort(), []);
  // Recheck the workspace and its participant list once if the scoped reader loses access.
  useEffect(() => {
    if (query.isSuccess && !query.isFetching && !blocked) rechecking.current = false;
    if ([403, 404].includes(query.error?.status) && !rechecking.current) {
      rechecking.current = true;
      refresh();
    }
  }, [query.error, query.isSuccess, query.isFetching, blocked, refresh]);
  useEffect(() => {
    if (moveFocus.current && query.isSuccess && !query.isFetching && heading.current) {
      heading.current.focus();
      moveFocus.current = false;
    }
  }, [query.data, query.isSuccess, query.isFetching]);

  function move(next) {
    moveFocus.current = true;
    setRevision(next);
    setDraftBase(null);
    setError('');
  }

  async function save(input) {
    if (request.current || revision || query.isFetching || query.isError) return;
    request.current = new AbortController();
    const { signal } = request.current;
    setSaving(true);
    setError('');
    try {
      await api.post(path, { ...input, expectedRevision: latest }, { signal, timeout: 15000 });
      if (signal.aborted) return;
      move(null);
      await query.refetch();
    } catch (err) {
      if (signal.aborted) return;
      if (err.status === 400) setError('Check your scores, weights, evidence and reasons before saving.');
      else if ([401, 403, 404].includes(err.status)) {
        setBlocked('This private evaluation is unavailable.');
        rechecking.current = true;
        refresh();
      } else if (err.status === 409) setBlocked('The revision or its evidence changed. Reload and check the latest version.');
      else setBlocked('Couldn’t confirm the save. Reload and check the latest revision before trying again.');
    } finally {
      request.current = null;
      if (!signal.aborted) setSaving(false);
    }
  }

  if (blocked || query.isError) return (
    <div role="alert">
      <p>{blocked || ([403, 404].includes(query.error.status) ? 'This private evaluation is unavailable.'
        : query.error.status === 409 ? 'The supporting evidence changed. Reload to check access.' : 'Couldn’t load this evaluation.')}</p>
      <button disabled={query.isFetching} onClick={() => {
        move(null);
        setBlocked('');
        refresh();
      }}>Reload evaluation</button>
    </div>
  );
  if (!query.data) return <p role="status">Checking evaluation access…</p>;
  const readOnly = Boolean(revision) || (review?.state === 'final' && draftBase !== latest);
  return (
    <>
      {query.isFetching && <p role="status">Checking evaluation access…</p>}
      <div hidden={query.isFetching}>
        <div ref={heading} tabIndex={-1} className="ev-revision">
          {review ? (
            <SavedRevision review={review} evidence={evidence} readOnly={readOnly} />
          ) : <p className="ev-help">No saved revisions for this subject.</p>}
        </div>
        {review && (
          <nav aria-label="Evaluation revisions">
            <button type="button" disabled={saving || review.revision <= 1}
              onClick={() => move(review.revision - 1)}>Previous revision</button>
            {revision && <button type="button" onClick={() => move(null)}>Latest revision</button>}
            {!revision && readOnly && <ReportButton input={{ kind: 'faculty', projectId, target, revision: review.revision }} />}
            {!revision && readOnly && <button type="button" onClick={() => setDraftBase(latest)}>Start new draft</button>}
          </nav>
        )}
        {!readOnly && <Editor key={latest} review={review} evidence={evidence} saving={saving} save={save} />}
        {error && <p role="alert">{error}</p>}
      </div>
    </>
  );
}

export function EvaluationPanel({ projectId, subjects, evidence, refresh }) {
  const { user } = useAuth();
  const [target, setTarget] = useState('team');
  const people = subjects.filter(person => person._id !== user._id);
  const available = target === 'team' || people.some(person => person._id === target);
  const sources = evidence.filter(item => item.contributor?._id && item.contributor._id !== user._id &&
    (target === 'team' || item.contributor._id === target));
  useEffect(() => { if (!available) setTarget(''); }, [available]);
  return (
    <section className="fw-card ev-panel" aria-labelledby="ev-heading">
      <header>
        <div>
          <h2 id="ev-heading"><LockKeyhole size={17} /> Private evaluation</h2>
          <p className="ev-help">Only you can see your evaluations. Project and individual results stay separate.</p>
        </div>
        <label>Evaluation subject
          <select value={available ? target : ''} onChange={event => setTarget(event.target.value)}>
            {!available && <option value="" disabled>Choose a subject</option>}
            <option value="team">Project</option>
            {people.map(person => (
              <option key={person._id} value={person._id}>
                {person.name}{people.some(other => other._id !== person._id && other.name === person.name)
                  ? ' · ' + person._id.slice(-6) : ''}
              </option>
            ))}
          </select>
        </label>
      </header>
      {available ? (
        <SubjectReview key={target} userId={user._id} projectId={projectId} target={target} evidence={sources} refresh={refresh} />
      ) : <p role="alert">This participant is unavailable. Choose another subject.</p>}
    </section>
  );
}
