import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarDays, Plus, RefreshCw, Users } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';
import { useProjectCreation } from './useProjectCreation.js';
import { ProjectScope, workspaceQuery } from './ProjectScope.jsx';
import { ReportButton } from './ReportButton.jsx';
import './workspace.css';

const roles = { owner: 'Project leader', member: 'Member', faculty_reviewer: 'Faculty reviewer' };
const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

function CreateForm({ path, action, children, onCreated }) {
  const { user } = useAuth();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const creation = useProjectCreation();
  const pending = useRef(null);
  useEffect(() => () => pending.current?.abort(), []);
  const submit = async event => {
    event.preventDefault();
    if (pending.current) return;
    const form = event.currentTarget;
    const body = Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, value.trim()]));
    if ((body.title && body.title.length < (path === '/projects' ? 3 : 2)) ||
        body.title === '' || (path === '/projects' && body.description.length < 5)) {
      setError('Check the length of the title and description without surrounding spaces.');
      return;
    }
    if (body.email) body.email = body.email.toLowerCase();
    const controller = new AbortController();
    pending.current = controller;
    setError('');
    setBusy(true);
    try {
      const { data } = await api.post(path, body, {
        signal: controller.signal, timeout: 15000,
        ...(path === '/projects' && { headers: creation.headers(body) }),
      });
      creation.committed();
      if (controller.signal.aborted) return;
      form.reset();
      onCreated(data);
      await client.invalidateQueries({ predicate: ({ queryKey: [scope, id] }) => id === user._id &&
        ['workspace', 'user_projects', 'leadership', 'passport', 'faculty', 'attribution'].includes(scope) });
    } catch (err) {
      if (controller.signal.aborted) return;
      setError([400, 403, 404, 409].includes(err.status) ? err.message :
        'Couldn’t confirm the save. Refresh the workspace before trying again.');
      if ([403, 404].includes(err.status)) client.invalidateQueries({ queryKey: ['workspace', user._id] });
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return <form onSubmit={submit}>
    <fieldset disabled={busy}>{children}
      {error && <p role="alert">{error}</p>}
      <button type="submit">{busy ? 'Saving…' : action}</button>
    </fieldset>
  </form>;
}

function NewProject({ select }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? 'Cancel' : <><Plus size={16}/>New project</>}
    </button>
    {open && <CreateForm path="/projects" action="Create project" onCreated={({ project }) => {
      select(project._id);
      setOpen(false);
    }}>
      <label>Project title<input name="title" required minLength={3} maxLength={150} /></label>
      <label>Project description<textarea name="description" required minLength={5} maxLength={2000} rows={3}/></label>
    </CreateForm>}
  </>;
}

function LeaveProject({ path }) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function leave(e) {
    e.preventDefault();
    if (busy || e.currentTarget.elements.answer.value !== 'LEAVE') return;
    setBusy(true);
    try {
      await api.post(path + '/leave', { confirm: 'LEAVE' });
      window.location.replace('/passport');
    } catch (error) {
      setMessage(error.status === 409 ? 'Resolve any leadership transfer first.' : 'Check your membership and retry.');
      setBusy(false);
      client.invalidateQueries({ queryKey: ['workspace'] });
    }
  }
  return <details className="mt-6 text-sm">
    <summary className="cursor-pointer font-medium">Leave this project</summary>
    <p className="my-2">You will lose workspace access and sharing permissions. Only jointly authorized private recognition totals can remain on your Passport. Your earlier decisions stay in project history.</p>
    <form onSubmit={leave}><label>Type LEAVE to confirm
      <input name="answer" autoComplete="off" required pattern="LEAVE" className="border rounded p-2 bg-transparent"/>
    </label><button type="submit" disabled={busy}>End membership</button></form>
    {message && <p role="alert">{message}</p>}
  </details>;
}

function Workspace({ project }) {
  const { user } = useAuth();
  const [notice, setNotice] = useState('');
  const path = '/projects/' + project._id;
  const details = useQuery({
    ...workspaceQuery, queryKey: ['workspace', user._id, project._id],
    queryFn: async ({ signal }) => {
      const [team, goals] = await Promise.all(['members', 'milestones'].map(url =>
        api.get(path + '/' + url, { signal, timeout: 10000 })));
      const members = team.data.members.filter(row => row.user)
        .map(({ role, user }) => ({ role, id: user._id, name: user.name }));
      const me = members.find(m => m.id === user._id);
      if (!me) throw new Error('Membership ended');
      return { members, milestones: goals.data.milestones, leader: me.role === 'owner' };
    },
  });
  if (details.isError) return <p role="alert">Workspace unavailable. Refresh to check project access.</p>;
  if (!details.data) return <p role="status">Checking team access…</p>;
  const { members, milestones, leader } = details.data;
  return <div hidden={details.isFetching}>
    <header className="ws-summary">
      <span>{project.status} · {leader ? 'Leading this project' : 'Team access'}</span>
      <h2>{project.title}</h2>
      <p>{project.description}</p>
      <nav aria-label="Project actions">
        <Link to="/tasks">Open tasks</Link>
        <Link to="/evidence">View evidence</Link>
        <ReportButton input={{ kind: 'progress', projectId: project._id }}/>
      </nav>
    </header>
    {notice && <p className="ws-notice" role="status">{notice}</p>}
    <div className="ws-grid">
      <section>
        <h2><Users size={19}/> Team <small>{members.length}</small></h2>
        <ul>{members.map(person => <li key={person.id}>
          <bdi>{person.name}{members.some(m => m.name === person.name && m.id !== person.id) ? ' · ' + person.id.slice(-6) : ''}</bdi>
          <span>{roles[person.role]}</span>
        </li>)}</ul>
        {leader && <CreateForm path={path + '/members'} action="Add member" onCreated={() => setNotice('Member added.')}>
          <label>Member email<input type="email" name="email" required maxLength={254}/></label>
          <label>Member role<select name="role">
            <option value="member">Member</option>
            <option value="faculty_reviewer">Faculty reviewer</option>
          </select></label>
          <p>Adding a registered account grants immediate access. Reviewers need a faculty account.</p>
        </CreateForm>}
      </section>
      <section>
        <h2><CalendarDays size={19}/> Milestones <small>{milestones.length}</small></h2>
        {milestones.length ? <ol>{milestones.map(goal => <li key={goal._id}>
          <div><bdi>{goal.title}</bdi>{goal.description && <p>{goal.description}</p>}</div>
          <span>{goal.status.replaceAll('_', ' ')}{goal.dueDate && ' · ' + date.format(new Date(goal.dueDate))}</span>
        </li>)}</ol> : <p>No milestones yet.</p>}
        {leader && <CreateForm path={path + '/milestones'} action="Create milestone" onCreated={() => setNotice('Milestone created.')}>
          <label>Milestone title<input name="title" required minLength={2} maxLength={150}/></label>
          <label>Due date<input type="date" name="dueDate"/></label>
          <label>Milestone description<textarea rows={2} name="description" maxLength={1000}/></label>
        </CreateForm>}
      </section>
    </div>
    {!leader && <LeaveProject path={path}/>}
  </div>;
}

export function WorkspacePage() {
  const client = useQueryClient();
  const { user } = useAuth();
  return <article className="ws-page">
    <div className="ws-head">
      <h1>Projects &amp; team</h1>
      <button onClick={() => client.invalidateQueries({ queryKey: ['workspace', user._id] })}>
        <RefreshCw size={15}/>Refresh workspace
      </button>
    </div>
    <ProjectScope actions={select => <NewProject select={select}/>}>
      {project => <Workspace project={project}/>}
    </ProjectScope>
  </article>;
}
