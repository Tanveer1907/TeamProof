import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, RefreshCw, X } from 'lucide-react';
import { api } from '../services/api.js';
import { useAuth } from '../context/AuthContext.jsx';
import './faculty.css';
import { EvaluationPanel } from './EvaluationPanel.jsx';

const denied = 'You don’t have faculty access to this project.';
const readOptions = { gcTime: 0, retry: false, networkMode: 'always', refetchOnWindowFocus: false };
const statuses = [
  ['total', 'Total'], ['verified', 'Verified'], ['pending', 'Pending'], ['needsChanges', 'Needs changes'],
];

async function readWorkspace(projectId, signal) {
  const { data } = await api.get('/projects/' + projectId + '/faculty-workspace', { signal, timeout: 10000 });
  if (data.project._id !== projectId) throw new Error('Project changed');
  return {
    participants: data.students.length,
    ownerId: data.project.owner?._id,
    subjects: data.students.filter(person => ['student', 'project_owner'].includes(person.role))
      .map(({ _id, name }) => ({ _id, name })),
    summary: data.aiSummary,
    evidence: data.evidence.map(({ _id, title, category, description, evidenceIdStr, contributor, status, updatedAt }) =>
      ({ _id, title, category, description, evidenceIdStr, contributor, status, updatedAt })),
  };
}

function Summary({ summary, participants }) {
  return (
    <section className="fw-card fw-summary" aria-labelledby="fw-summary">
      <header>
        <h2 id="fw-summary">{summary.title}</h2>
        <p>Active participants · <strong>{participants}</strong> (excluding faculty reviewers)</p>
      </header>
      <dl className="fw-counts">
        {statuses.map(([field, label]) => (
          <div key={field} data-metric={field}>
            <dt>{label}</dt>
            <dd>{summary.verificationProgress[field]}</dd>
          </div>
        ))}
      </dl>
      {Object.keys(summary.distribution).length > 0 && (
        <dl className="fw-categories" aria-label="Submissions by category">
          {Object.entries(summary.distribution).map(([category, count]) => (
            <div key={category}><dt>{category}</dt><dd>{count}</dd></div>
          ))}
        </dl>
      )}
      <p>{summary.disclaimer}</p>
    </section>
  );
}

function ReviewDialog({ item, projectId, userId, isFaculty, checking, close, finish }) {
  const dialog = useRef(null);
  const request = useRef(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const canReview = isFaculty && item.contributor?._id && item.contributor._id !== userId &&
    typeof item.updatedAt === 'string' && Number.isFinite(Date.parse(item.updatedAt));
  const historyQuery = useQuery({
    ...readOptions,
    queryKey: ['faculty-evidence-history', projectId, item._id],
    enabled: !checking && Boolean(item._id),
    queryFn: async ({ signal }) => {
      const { data } = await api.get('/projects/' + projectId + '/evidence/' + item._id, { signal, timeout: 10000 });
      return data.reviews || [];
    },
  });
  useLayoutEffect(() => {
    const node = dialog.current;
    if (checking) return;
    node.showModal();
    return () => node.close();
  }, [checking]);
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event) {
    event.preventDefault();
    if (request.current || !canReview || checking) return;
    const form = new FormData(event.currentTarget);
    const comment = form.get('comment').trim();
    const decision = form.get('decision');
    if (comment.length < 3) return setError('Enter at least three characters explaining your decision.');
    request.current = new AbortController();
    const { signal } = request.current;
    setSaving(true);
    setError('');
    try {
      // Ordinary members can review evidence elsewhere. Recheck faculty access for this screen.
      const current = await readWorkspace(projectId, signal);
      if (signal.aborted) return;
      const row = current.evidence.find(source => source._id === item._id);
      if (!row || row.contributor?._id !== item.contributor._id || row.updatedAt !== item.updatedAt || row.status !== item.status) {
        return finish('The submission changed. Open the current evidence to review it again.', true);
      }
      await api.post('/projects/' + projectId + '/evidence/' + item._id + '/reviews',
        { decision, comment, workspaceUpdatedAt: item.updatedAt }, { signal, timeout: 15000 });
      if (!signal.aborted) finish('Review saved.');
    } catch (err) {
      if (signal.aborted) return;
      if (err.status === 400) setError('Check your decision and review comment.');
      else if (err.status === 409) finish('The evidence changed. Inspect the latest submission before reviewing it again.', true);
      else finish([403, 404].includes(err.status) ? 'This review is no longer available.'
        : 'Couldn’t confirm the review. Check the current submission before trying again.', true);
    } finally {
      request.current = null;
      if (!signal.aborted) setSaving(false);
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby="fw-dialog-title" onCancel={event => {
      event.preventDefault();
      if (!saving) close();
    }}>
      <header>
        <h2 id="fw-dialog-title">Evidence review</h2>
        <button type="button" disabled={saving} aria-label="Close review" onClick={close}><X size={18} /></button>
      </header>
      <p className="fw-source">{item.evidenceIdStr} · {item.category} · {item.status}</p>
      <h3>{item.title}</h3>
      <p>Submitted by <bdi>{item.contributor?.name || 'Contributor unavailable'}</bdi></p>
      <p className="fw-description"><bdi>{item.description}</bdi></p>
      {historyQuery.data && historyQuery.data.length > 0 && (
        <section aria-label="Existing review history" className="fw-history">
          <h4>Review history ({historyQuery.data.length})</h4>
          <ul>
            {historyQuery.data.map(rev => (
              <li key={rev._id}>
                <strong>{rev.decision}</strong> · {rev.reviewer?.name || 'Reviewer'} ({rev.reviewer?.role === 'faculty' ? 'Faculty' : 'Student'})
                {rev.comment && <p><bdi>{rev.comment}</bdi></p>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {!canReview ? (
        <p>
          {!isFaculty
            ? 'Only an assigned faculty reviewer can submit faculty reviews from this workspace.'
            : item.contributor?._id === userId
              ? 'You cannot review your own evidence.'
              : 'This submission cannot be reviewed.'}
        </p>
      ) : (
        <form autoComplete="off" onSubmit={submit}>
          <fieldset disabled={saving}>
            <legend>Decision</legend>
            <div className="fw-options">
              <label><input name="decision" type="radio" value="Verified" required />Verify evidence</label>
              <label><input name="decision" type="radio" value="Needs Changes" required />Request changes</label>
            </div>
            <label>Review comment
              <textarea name="comment" required minLength={3} rows={4} aria-describedby="fw-comment-help" />
            </label>
            <p id="fw-comment-help">Project members can read this comment. This review creates a notification for the contributor.</p>
            {error && <p role="alert">{error}</p>}
            <div className="fw-actions">
              <button type="button" onClick={close}>Cancel</button>
              <button className="fw-primary" type="submit">{saving ? 'Saving…' : 'Submit review'}</button>
            </div>
          </fieldset>
        </form>
      )}
    </dialog>
  );
}

function FacultyReview({ data, projectId, userId, checking, refresh }) {
  const { user } = useAuth();
  const evaluator = user.role === 'faculty' && data.ownerId && data.ownerId !== user._id;
  const [selection, setSelection] = useState(null);
  const [notice, setNotice] = useState(null);
  const row = selection && data.evidence.find(item => item._id === selection.id && item.updatedAt === selection.updatedAt);
  useEffect(() => {
    if (selection && !row) {
      setSelection(null);
      setNotice({ message: 'The submission changed. Open the current evidence to review it again.', error: true });
    }
  }, [selection, row]);

  function finish(message, error = false) {
    setSelection(null);
    setNotice({ message, error });
    refresh();
  }

  return (
    <div hidden={checking}>
      <Summary summary={data.summary} participants={data.participants} />
      <section className="fw-card fw-records" aria-labelledby="fw-records">
        <h2 id="fw-records">Evidence submissions</h2>
        {notice && <p role={notice.error ? 'alert' : 'status'}>{notice.message}</p>}
        {!data.evidence.length ? <p>No team evidence submitted yet.</p> : (
          <table aria-labelledby="fw-records">
            <thead><tr><th>Submission</th><th>Contributor</th><th>Status</th><th>Review</th></tr></thead>
            <tbody>
              {data.evidence.map(item => (
                <tr key={item._id}>
                  <th scope="row">
                    <bdi id={'fw-item-' + item._id}>{item.title}</bdi>
                    <span className="fw-source"><strong>{item.evidenceIdStr}</strong> · {item.category}</span>
                  </th>
                  <td><bdi>{item.contributor?.name || 'Contributor unavailable'}</bdi></td>
                  <td><span className="fw-badge" data-status={item.status}>{item.status}</span></td>
                  <td><button aria-haspopup="dialog" aria-describedby={'fw-item-' + item._id} onClick={() => {
                    setNotice(null);
                    setSelection({ id: item._id, updatedAt: item.updatedAt });
                  }}>Open evidence<ChevronRight size={15} /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {evaluator && <EvaluationPanel key={data.ownerId} projectId={projectId} subjects={data.subjects}
        evidence={data.evidence} refresh={refresh} />}
      {row && <ReviewDialog item={row} projectId={projectId} userId={userId} isFaculty={evaluator}
        checking={checking} close={() => setSelection(null)} finish={finish} />}
    </div>
  );
}

export function FacultyWorkspacePage() {
  const { user } = useAuth();
  const client = useQueryClient();
  const [choice, setChoice] = useState(null);
  const scope = ['faculty', user._id];
  const projects = useQuery({
    ...readOptions, queryKey: [...scope, 'projects'],
    queryFn: async ({ signal }) => {
      const { data } = await api.get('/projects', { signal, timeout: 10000 });
      return data.projects.map(({ _id, title }) => ({ _id, title }));
    },
  });
  const options = projects.isSuccess ? projects.data : [];
  // Pin the first choice once. A removed project must never switch the reviewer to another one.
  const selected = choice ?? options[0]?._id;
  const projectId = options.some(item => item._id === selected) ? selected : '';
  useEffect(() => {
    if (projects.isSuccess && choice !== projectId) setChoice(projectId);
  }, [projects.isSuccess, choice, projectId]);
  const workspace = useQuery({
    ...readOptions, queryKey: [...scope, projectId], enabled: Boolean(projectId),
    queryFn: ({ signal }) => readWorkspace(projectId, signal),
  });
  const refresh = () => client.invalidateQueries({ queryKey: scope });
  const checking = projects.isFetching || workspace.isFetching;
  const ready = projectId && workspace.isSuccess;
  const issue = projects.isError ? 'Unable to load your projects. Try Refresh.'
    : !options.length ? 'Join a project to open the faculty workspace.'
      : !projectId ? 'Choose a project to review its evidence.'
        : workspace.error?.status === 403 ? denied
          : 'Unable to load the faculty workspace. Please try again.';

  return (
    <article className="fw-page">
      <div className="fw-heading">
        <h1>{ready ? 'Faculty workspace' : 'Faculty review'}</h1>
        <div className="fw-controls">
          <label>Project
            <select value={projectId} onChange={event => setChoice(event.target.value)} disabled={!options.length}>
              {!projectId && <option value="" disabled>Choose a project</option>}
              {options.map(item => <option key={item._id} value={item._id}>{item.title}</option>)}
            </select>
          </label>
          <button type="button" onClick={refresh} disabled={checking}><RefreshCw size={16} />Refresh</button>
        </div>
      </div>
      {checking && <p role="status">Checking project access…</p>}
      {!checking && !ready && <p role="alert">{issue}</p>}
      {ready && <FacultyReview key={projectId} data={workspace.data} projectId={projectId}
        userId={user._id} checking={checking} refresh={refresh} />}
    </article>
  );
}

export default FacultyWorkspacePage;
