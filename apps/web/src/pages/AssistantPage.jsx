import React, { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, BookOpen, RefreshCw, Sparkles } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';
import { usePinnedProject } from './useProjectSelection.js';
import './assistant.css';

const options = { gcTime: 0, retry: false, networkMode: 'always', refetchOnWindowFocus: false };
const reasons = {
  limit: 'The request limit is reached or another draft is in progress.',
  unavailable: 'Gemini did not return a complete response.',
  configuration: 'Gemini is unavailable for this project.',
  invalid: 'A generated response did not pass the citation checks.',
};

function Answer({ data }) {
  return (
    <section className="as-card as-answer" aria-label="Review results">
      <div className="as-row"><h2>{data.generated ? 'Review draft' : 'Source review'}</h2>
        <strong>{data.provider}</strong>
      </div>
      {data.reason && <p role="alert">{reasons[data.reason]} Showing local results.</p>}
      <p>{data.generated ? 'Review each excerpt in context. Actions and questions are model suggestions. Nothing is saved or approved.' :
        'These excerpts and prompts use local rules. No answer was generated.'}</p>
      {!data.sources.length && <p>Add project details or evidence to start a review.</p>}
      {data.findings.map((item, index) => (
        <div key={index} className="as-finding">
          {item.section && <h3 className="font-semibold mb-2">{item.section}</h3>}
          <small>{item.kind}</small>
          <p><bdi>{item.text}</bdi></p>
          {item.citations.map(id => {
            const source = data.sources.find(row => row.id === id);
            return source && <details key={id}>
              <summary>{source.label}</summary>
              <p><bdi>{source.excerpt}</bdi></p>
            </details>;
          })}
        </div>
      ))}
      {data.usage && <small>Reported usage · {data.usage.totalTokens} tokens</small>}
    </section>
  );
}

function Composer({ context, path, reload }) {
  const [mode, setMode] = useState(context.modes[0]);
  const [question, setQuestion] = useState('');
  const [selected, setSelected] = useState([]);
  const [external, setExternal] = useState(context.canGenerate);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState(null);
  const [error, setError] = useState('');
  const controller = useRef(null);
  const enabled = external && context.canGenerate;
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (!answer) return;
    const timer = setTimeout(reload, 90000);
    return () => clearTimeout(timer);
  }, [answer, reload]);

  function reset() {
    setConsent(false);
    setAnswer(null);
    setError('');
  }
  async function submit(event) {
    event.preventDefault();
    if (busy || question.trim().length < 3 || (enabled && (!consent || !selected.length))) return;
    setBusy(true);
    reset();
    const request = new AbortController();
    controller.current = request;
    try {
      const { data } = await api.post(path, {
        mode, question: question.trim(), provider: enabled ? 'gemini' : 'local',
        ...(selected.length ? { sourceIds: selected } : {}), ...(enabled ? { consent: true } : {}),
      }, { signal: request.signal, timeout: 26000 });
      if (!request.signal.aborted) setAnswer(data);
    } catch (err) {
      if (request.signal.aborted) return;
      if ([403, 409].includes(err.status)) return reload();
      setError(err.status === 400 ? 'Remove personal details, links or instructions to change assistant behavior.'
        : err.status === 429 ? 'Request limit reached. Try again in a minute.' : 'Review unavailable. Retry when ready.');
    } finally { if (!request.signal.aborted) setBusy(false); }
  }
  return (
    <div className="as-grid">
      <div>
        <form method="post" className="as-card" onSubmit={submit}>
          <fieldset disabled={busy}>
            <label>Purpose<select value={mode} onChange={e => { reset(); setMode(e.target.value); }}>
              {context.modes.map(name => <option key={name}>{name}</option>)}
            </select></label>
            <label>Your question<textarea rows={4} maxLength={300} required minLength={3}
              placeholder="Which evidence supports the project objective?"
              value={question} onChange={e => { reset(); setQuestion(e.target.value); }} /></label>
            {context.canGenerate ? (
              <>
                <label className="as-choice"><input type="checkbox" checked={external}
                  onChange={e => { reset(); setExternal(e.target.checked); }} /> Use Gemini for a review draft (preferred when available)</label>
                {enabled && <>
                  <p>Google may use unpaid requests to improve its products. Select up to six excerpts. Never include private or personal data.</p>
                  <label className="as-choice"><input type="checkbox" checked={consent}
                    disabled={!selected.length || question.trim().length < 3} onChange={e => setConsent(e.target.checked)} />
                    I authorize sending this synthetic question and these selected excerpts to Google for this request.</label>
                </>}
              </>
            ) : <p>{context.geminiAvailable ? 'Only the active project leader can request a Gemini draft.' :
              'Gemini is not configured for this project. Local review is available.'}</p>}
            <button className="as-submit" disabled={!context.sources.length || busy || question.trim().length < 3 ||
              (enabled && (!consent || !selected.length))}>
              {busy ? 'Checking sources…' : enabled ? 'Request Gemini draft' : 'Review sources'} <ArrowUpRight size={16} />
            </button>
          </fieldset>
          <div role="status">{busy ? 'Checking access and citations…' : answer && 'Review ready'}</div>
          {error && <p role="alert">{error}</p>}
        </form>
        {answer && <Answer data={answer} />}
      </div>
      <aside className="as-card" aria-label="Project sources">
        <div className="as-row"><h2><BookOpen size={18} /> Sources</h2>
          <button type="button" disabled={busy} onClick={() => reload()}><RefreshCw size={14} /> Refresh</button></div>
        <p>{selected.length} of 6 selected. {enabled ? 'Only checked excerpts are sent.' :
          'Leave unchecked to rank local excerpts by your question.'}</p>
        <p>Recent records only. Private-looking text is filtered. Attachments and original files are never opened.</p>
        <div className="as-sources">
          {context.sources.map(source => {
            const checked = selected.includes(source.id);
            return <label key={source.id} className="as-choice">
              <input type="checkbox" checked={checked} disabled={busy || (!checked && selected.length >= 6)}
                onChange={() => { reset(); setSelected(checked ? selected.filter(id => id !== source.id) : [...selected, source.id]); }} />
              <span><b>{source.label}</b><bdi>{source.excerpt}</bdi></span>
            </label>;
          })}
          {!context.sources.length && <p>No eligible excerpts yet. Add approved context or task details.</p>}
        </div>
      </aside>
    </div>
  );
}

export function AssistantPage() {
  const { user } = useAuth();
  const projects = useQuery({ ...options, queryKey: ['assistant', user._id, 'assistant-project-list'],
    queryFn: async ({ signal }) => (await api.get('/projects', { signal })).data.projects.map(({ _id, title }) => ({ _id, title })),
  });
  const [selection, setSelection] = usePinnedProject(projects.data);
  const projectId = selection?._id;
  const authorized = projects.isSuccess && projects.data.some(row => row._id === projectId);
  const path = '/projects/' + projectId + '/assistant';
  const query = useQuery({ ...options, enabled: Boolean(authorized), queryKey: ['assistant', user._id, 'assistant-sources', projectId],
    queryFn: async ({ signal }) => (await api.get(path, { signal, timeout: 10000 })).data,
  });
  return (
    <div className="as-page">
      <div className="as-row">
        <div><h1><Sparkles size={23} /> Project assistant</h1>
          <p>Explore cited records and prepare questions for human review.</p></div>
        {!projects.isFetching && projects.isSuccess && projects.data.length > 0 && <label>Assistant project
          <select value={authorized ? projectId : ''} onChange={e => setSelection(e.target.value)}>
            {!authorized && <option disabled value="">Select a project</option>}
            {projects.data.map(row => <option value={row._id} key={row._id}>{row.title}
              {projects.data.some(other => other.title === row.title && other._id !== row._id) ? ' · ' + row._id.slice(-6) : ''}
            </option>)}
          </select></label>}
      </div>
      {projects.isFetching || query.isFetching ? <p role="status">Reading permitted sources…</p> :
        projects.isError || query.isError ? <div role="alert">Unable to access this project. <button onClick={() => {
          projects.refetch();
          if (authorized) query.refetch();
        }}>Retry</button></div> :
          !authorized ? <p>Choose an active membership or create a project to begin.</p> :
            <Composer key={projectId} context={query.data} path={path} reload={query.refetch} />}
    </div>
  );
}
