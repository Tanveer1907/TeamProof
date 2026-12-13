import React, { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, CheckCircle2, Dna, History, Plus, Trash2 } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';
import './project-dna.css';
import { DnaAssistant } from './DnaAssistant.jsx';

const sections = [
  ['problem', 'Problem statement', 'What problem are you solving, and for whom?'],
  ['objectives', 'Objectives', 'What outcomes would make this project successful?'],
  ['approach', 'Approach', 'Outline the architecture, research method or design process.'],
  ['deliverables', 'Deliverables', 'What will the team produce?'],
  ['responsibilities', 'Responsibilities', 'Who owns each part of the work?'],
  ['decisions', 'Decisions', 'Record trade-offs and the reasons behind important choices.'],
];
const newRequirement = id => ({ id, text: '', acceptance: '' });

function createDraft(current) {
  return {
    parentId: current?.id ?? null,
    reason: '',
    content: current?.content ?? {
      domain: 'Software', problem: '', objectives: '', approach: '', deliverables: '',
      responsibilities: '', decisions: '', requirements: [newRequirement('R-1')],
    },
  };
}

function useRead(key, path) {
  return useQuery({
    queryKey: key,
    enabled: Boolean(path),
    queryFn: async ({ signal }) => (await api.get(path, { signal, timeout: 10000 })).data,
    retry: false,
    gcTime: 0,
    networkMode: 'always',
  });
}

function ReadStatus({ query }) {
  if (!query.isError) return <p role="status">Loading project details…</p>;
  return (
    <div className="dna-card" role="alert">
      <p>{query.error.status === 403 ? 'You no longer have access to this project.' : 'Couldn’t load this project information.'}</p>
      <button onClick={() => query.refetch()}>Try again</button>
    </div>
  );
}

function Snapshot({ content, reason }) {
  return (
    <section className="dna-card">
      <div className="dna-grid">
        {sections.map(([key, label]) => content[key] && (
          <div key={key}><h3>{label}</h3><p>{content[key]}</p></div>
        ))}
      </div>
      <h3 className="dna-rule">Requirements and acceptance criteria</h3>
      {content.requirements.map(item => (
        <div className="dna-criterion" key={item.id}>
          <strong>{item.id}</strong>
          <div><p>{item.text}</p><p className="dna-muted">{item.acceptance}</p></div>
        </div>
      ))}
      <h3 className="dna-rule">Reason for approval</h3>
      <p>{reason}</p>
    </section>
  );
}

function DraftForm({ draft, change, onReview, onDiscard }) {
  const { content, reason } = draft;
  const { requirements } = content;
  const [error, setError] = useState('');
  const edit = patch => change({ ...draft, content: { ...content, ...patch } });
  const addRequirement = () => {
    let next = 1;
    while (requirements.some(item => item.id === 'R-' + next)) next++;
    edit({ requirements: [...requirements, newRequirement('R-' + next)] });
  };
  const review = event => {
    event.preventDefault();
    const values = [...event.currentTarget.elements].filter(el => el.required);
    const blank = values.find(el => !el.value.trim());
    if (blank) {
      blank.focus();
      setError('Complete every required field with more than spaces.');
      return;
    }
    if (new Set(requirements.map(item => item.id)).size !== requirements.length) {
      setError('Each requirement needs a unique ID.');
      return;
    }
    onReview();
  };
  return (
    <form className="dna-card" onSubmit={review} autoComplete="off">
      <p className="dna-muted">Drafts stay in this tab only. Switching projects or leaving this page clears your draft.</p>
      <label>Domain
        <select value={content.domain} onChange={e => edit({ domain: e.target.value })}>
          {['Software', 'Research', 'Design'].map(domain => <option key={domain}>{domain}</option>)}
        </select>
      </label>
      <div className="dna-grid">
        {sections.map(([key, label, hint]) => (
          <label key={key}>{label}{key === 'decisions' && ' (optional)'}
            <textarea required={key !== 'decisions'} rows={3} maxLength={2000} value={content[key]}
              placeholder={hint} onChange={e => edit({ [key]: e.target.value })} />
          </label>
        ))}
      </div>
      <h3 className="dna-rule">Requirements</h3>
      <p className="dna-muted">Use a unique ID from R-1 to R-9999. Keep the same ID for the same requirement across versions.</p>
      {requirements.map((item, index) => {
        const update = patch => edit({ requirements: requirements.map((row, i) => i === index ? { ...row, ...patch } : row) });
        return (
          <fieldset key={index}>
            <legend className="sr-only">Requirement {index + 1}</legend>
            <div className="dna-row">
              <label>Requirement ID
                <input value={item.id} required pattern="R-[1-9][0-9]{0,3}" maxLength={6}
                  title="Use R-1 through R-9999" onChange={e => update({ id: e.target.value })} />
              </label>
              {requirements.length > 1 && (
                <button type="button" aria-label={'Remove requirement ' + (index + 1)}
                  onClick={() => edit({ requirements: requirements.filter((_, i) => i !== index) })}>
                  <Trash2 size={15} /> Remove
                </button>
              )}
            </div>
            <div className="dna-grid">
              <label>Requirement<textarea required rows={2} maxLength={500} value={item.text}
                onChange={e => update({ text: e.target.value })} /></label>
              <label>Acceptance criteria<textarea required rows={2} maxLength={500} value={item.acceptance}
                onChange={e => update({ acceptance: e.target.value })} /></label>
            </div>
          </fieldset>
        );
      })}
      <button type="button" disabled={requirements.length >= 30} onClick={addRequirement}><Plus size={16} /> Add requirement</button>
      <label>Reason for approval
        <textarea required rows={2} maxLength={300} value={reason} placeholder="Explain why this version is needed."
          onChange={e => change({ ...draft, reason: e.target.value })} />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="dna-row dna-rule">
        <button type="button" onClick={onDiscard}>Discard draft</button>
        <button className="dna-primary">Review draft <ArrowRight size={16} /></button>
      </div>
    </form>
  );
}

function ProjectDna({ project, account }) {
  const path = '/projects/' + project._id + '/dna';
  const [version, setVersion] = useState(null);
  const [draft, setDraft] = useState(null);
  const [review, setReview] = useState(false);
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(null);
  const heading = useRef(null);
  const key = ['dna', account, project._id];
  const latest = useRead(key, path);
  const history = useRead([...key, version], version ? path + '/' + version : null);
  const { current, canApprove } = latest.data || {};
  const row = version ? history.data?.revision : current;

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    heading.current?.focus();
  }, [review, Boolean(draft), version]);

  const closeDraft = () => {
    setDraft(null);
    setReview(false);
    setChecked(false);
    setError('');
  };
  const approve = async () => {
    if (!checked || request.current) return;
    request.current = new AbortController();
    const { signal } = request.current;
    setSaving(true);
    setError('');
    try {
      await api.post(path, { ...draft, reviewed: true }, { signal, timeout: 15000 });
      if (signal.aborted) return;
      closeDraft();
      await latest.refetch();
    } catch (err) {
      if (signal.aborted) return;
      setChecked(false);
      if ([409, 403].includes(err.status)) await latest.refetch();
      else setError(err.status === 400
        ? 'Check the draft fields and review again.'
        : 'Couldn’t confirm approval. Your draft is still here.');
    } finally {
      request.current = null;
      if (!signal.aborted) setSaving(false);
    }
  };

  if (!latest.data || latest.isFetching || latest.isError) return <ReadStatus query={latest} />;
  if (version && (!history.data || history.isFetching || history.isError)) return (
    <><ReadStatus query={history} /><button onClick={() => setVersion(null)}>Current version</button></>
  );

  const editing = Boolean(draft && canApprove);
  const stale = editing && draft.parentId !== (current?.id ?? null);
  const label = editing ? review ? 'Review draft' : 'Draft version ' + ((current?.version ?? 0) + 1)
    : row ? 'Version ' + row.version : 'No approved version yet';

  return (
    <>
      <header className="dna-cover">
        <div>
          <span>{editing ? 'Awaiting approval' : version ? 'Historical record' : row ? 'Current version' : 'Project brief'}</span>
          <h2 tabIndex={-1} ref={heading}>{label}</h2>
          <p>{review && editing ? draft.content.domain + ' · ' + project.title
            : row && !editing ? row.content.domain + ' · ' + row.title : project.title}</p>
        </div>
        {!editing && canApprove && !version && (
          <button onClick={() => setDraft(createDraft(current))}><Plus size={17} />{current ? 'Draft next version' : 'Create first version'}</button>
        )}
      </header>

      {stale && (
        <div className="dna-card" role="alert">
          <h3>The approved version changed</h3>
          <p>Compare the latest approved version below with your draft before editing again.</p>
          <h3 className="dna-rule">Version {current?.version} · {current?.content.domain}</h3>
          {current && <Snapshot content={current.content} reason={current.reason} />}
          <h3 className="dna-rule">Your draft · {draft.content.domain}</h3>
          <Snapshot content={draft.content} reason={draft.reason} />
          <div className="dna-row">
            <button onClick={closeDraft}>Discard draft</button>
            <button onClick={() => {
              setDraft({ ...draft, parentId: current?.id ?? null });
              setReview(false);
              setChecked(false);
            }}>Edit draft against latest version</button>
          </div>
        </div>
      )}
      {editing && !stale && !review && (
        <DraftForm draft={draft} change={setDraft} onDiscard={closeDraft} onReview={() => setReview(true)} />
      )}
      {editing && !stale && review && (
        <>
          <Snapshot content={draft.content} reason={draft.reason} />
          <div className="dna-card">
            <p>Approval locks this version of the project brief. Future edits require a new version.</p>
            <label className="dna-confirm"><input type="checkbox" checked={checked} disabled={saving}
              onChange={e => setChecked(e.target.checked)} /> I reviewed this version</label>
            {error && <p role="alert">{error}</p>}
            <div className="dna-row">
              <button disabled={saving} onClick={() => { setReview(false); setChecked(false); setError(''); }}>Edit draft</button>
              <button className="dna-primary" disabled={!checked || saving} onClick={approve}>
                <CheckCircle2 size={16} /> {saving ? 'Approving…' : 'Approve version'}
              </button>
            </div>
          </div>
        </>
      )}
      {!editing && row && (
        <>
          <div className="dna-row">
            <details>
              <summary>Approved {new Date(row.approvedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}</summary>
              <p>Approver ID <code>{row.approvedBy}</code></p>
              <p>Version ID <code>{row.id}</code></p>
              {row.parentId && <p>Parent ID <code>{row.parentId}</code></p>}
            </details>
            <nav className="dna-row" aria-label="Version history">
              {row.version > 1 && <button onClick={() => setVersion(row.version - 1)}><History size={16} /> Previous version</button>}
              {version && <button onClick={() => setVersion(null)}>Current version <ArrowRight size={16} /></button>}
            </nav>
          </div>
          <Snapshot content={row.content} reason={row.reason} />
          <DnaAssistant key={row.id} projectId={project._id} revision={row} />
        </>
      )}
      {!editing && !row && (
        <div className="dna-card">
          <h3>What belongs in Project DNA?</h3>
          <p>Capture the problem, objectives, requirements and delivery plan. Each approval preserves the context your team worked from.</p>
          {!canApprove && <p className="dna-muted">The project leader can create the first version.</p>}
        </div>
      )}
    </>
  );
}

export function ProjectDnaPage() {
  const { user } = useAuth();
  const [selected, setSelected] = useState('');
  const list = useRead(['user_projects', user._id], '/projects');
  const projects = list.data?.projects ?? [];
  useEffect(() => {
    if (!selected && projects.length) setSelected(projects[0]._id);
  }, [selected, projects]);
  const project = selected ? projects.find(item => item._id === selected) : projects[0];

  return (
    <article className="dna-page">
      <div className="dna-row">
        <h1><Dna size={25} /> Project DNA</h1>
        {projects.length > 0 && !list.isError && (
          <label className="dna-switch">Project
            <select value={project?._id ?? ''} onChange={e => setSelected(e.target.value)}>
              {!project && <option value="">Select a project</option>}
              {projects.map(item => <option key={item._id} value={item._id}>{item.title}</option>)}
            </select>
          </label>
        )}
      </div>
      {list.isLoading || list.isError ? <ReadStatus query={list} /> : project
        ? <ProjectDna key={user._id + project._id} account={user._id} project={project} />
        : <p>{projects.length ? 'Select an available project.' : 'Create or join a project to view its DNA.'}</p>}
    </article>
  );
}
