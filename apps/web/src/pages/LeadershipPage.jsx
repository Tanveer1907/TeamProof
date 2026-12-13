import React, { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { History, RefreshCw, UserRoundCheck } from 'lucide-react';
import { api } from '../services/api.js';
import { useAuth } from '../context/AuthContext.jsx';
import './leadership.css';

const verbs = { offer: 'Offer leadership', accept: 'Accept leadership', cancel: 'Cancel offer', decline: 'Decline offer' };
const events = { offer: 'Leadership offered', accept: 'Leadership accepted', cancel: 'Offer cancelled', decline: 'Offer declined' };
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const readOptions = { retry: false, gcTime: 0, networkMode: 'always' };

function ReadState({ query }) {
  if (!query.isError) return <p role="status">Checking project access…</p>;
  return (
    <div className="lead-row" role="alert">
      <p>{query.error.status === 403 ? 'You no longer have access to this project.' : 'Couldn’t load leadership information.'}</p>
      <button onClick={() => query.refetch()}>Try again</button>
    </div>
  );
}

function Transfer({ record, name, send, busy }) {
  const { actions, pending, members, ownerId } = record;
  const eligible = members.filter(m => m.role === 'member' && m.id !== ownerId);
  const [recipient, setRecipient] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const expiry = pending && Date.parse(pending.expiresAt);
  const [expired, setExpired] = useState(() => pending && expiry <= Date.now());

  useEffect(() => {
    if (!pending || expired) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [pending, expiry, expired]);

  const offering = actions.includes('offer');
  const receiving = actions.includes('accept');
  const target = pending?.to || recipient;
  const recipientValid = eligible.some(member => member.id === target);
  const confirmable = (offering || receiving) && !expired && eligible.length > 0;
  return (
    <section className="lead-card" aria-labelledby="lead-transfer">
      <h2 id="lead-transfer">{offering ? 'Transfer leadership' : pending ? 'Leadership offer' : 'Your access'}</h2>
      {offering && (eligible.length ? (
        <label>Recipient
          <select disabled={busy} value={recipient} onChange={event => {
            setRecipient(event.target.value);
            setConfirmed(false);
          }}>
            <option value="">Select a team member</option>
            {eligible.map(member => <option key={member.id} value={member.id}>{name(member.id)}</option>)}
          </select>
        </label>
      ) : <p>No eligible recipients. An active team member is required.</p>)}
      {!offering && !pending && <p>Only the current owner can offer leadership. Your own transfer history appears here.</p>}
      {pending && (
        <>
          <p><strong>{name(pending.from)}</strong> offered leadership to <strong>{name(pending.to)}</strong>.</p>
          <p>{expired ? 'Expired' : 'Expires'} <time dateTime={pending.expiresAt}>{date.format(new Date(pending.expiresAt))}</time>.</p>
          {expired && <p role="status">The project owner must cancel this offer before making another.</p>}
        </>
      )}
      {(pending || confirmable) && (
        <p className="lead-impact">
          {offering && 'The recipient has seven days to respond. '}
          Acceptance gives the recipient control of project settings, DNA approval and contribution issuance.
          The former owner stays on the team as a member and loses those permissions.
        </p>
      )}
      {confirmable && (
        <label className="lead-check">
          <input type="checkbox" checked={confirmed} disabled={busy || !recipientValid}
            onChange={event => setConfirmed(event.target.checked)} />
          I understand the transfer
        </label>
      )}
      <div className="lead-buttons">
        {actions.map(action => {
          const needsConfirmation = action === 'offer' || action === 'accept';
          const blocked = needsConfirmation && (!confirmable || !recipientValid || !confirmed);
          return (
            <button key={action} className={needsConfirmation ? 'lead-primary' : ''}
              disabled={busy || blocked || (expired && action === 'decline')}
              onClick={() => { setConfirmed(false); send(action, recipient); }}>
              {verbs[action]}
            </button>
          );
        })}
      </div>
    </section>
  );
}

function Leadership({ projectId, account }) {
  const client = useQueryClient();
  const url = '/projects/' + projectId;
  const query = useQuery({
    ...readOptions,
    queryKey: ['leadership', account, projectId],
    queryFn: async ({ signal }) => {
      const options = { signal, timeout: 10000 };
      const [record, team] = await Promise.all([
        api.get(url + '/leadership', options),
        api.get(url + '/members', options),
      ]);
      const members = team.data.members.filter(row => row.user?._id)
        .map(({ user, role }) => ({ id: user._id, name: user.name, role }));
      return { ...record.data, members };
    },
  });
  const request = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => request.current?.abort(), []);

  async function send(action, recipientId) {
    if (request.current || query.isFetching || !query.data.actions.includes(action)) return;
    const payload = { action, expectedRevision: query.data.revision };
    if (action === 'offer') payload.recipientId = recipientId;
    request.current = new AbortController();
    const { signal } = request.current;
    setBusy(true);
    setError('');
    try {
      await api.post(url + '/leadership', payload, { signal, timeout: 15000 });
      if (signal.aborted) return;
      if (action === 'accept') {
        client.invalidateQueries({ predicate: ({ queryKey }) => queryKey[1] === account &&
          ['user_projects', 'passport', 'attribution', 'dna'].includes(queryKey[0]) });
      }
    } catch (err) {
      if (signal.aborted) return;
      setError(err.status === 409 ? 'The offer changed or expired. Review the latest status.'
        : err.status === 403 ? 'The transfer is no longer permitted.'
        : 'Couldn’t confirm the update. Review the history before trying again.');
    } finally {
      if (!signal.aborted) await query.refetch();
      request.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  if (!query.data || query.isError || query.isFetching) return <ReadState query={query} />;
  const { ownerId, revision, history, members } = query.data;
  const name = id => {
    const person = members.find(member => member.id === id);
    if (!person) return 'Account ' + id;
    return members.some(other => other.name === person.name && other.id !== person.id)
      ? person.name + ' · ' + id : person.name;
  };
  return (
    <>
      <header className="lead-owner lead-row">
        <div><span>Current owner</span><h2>{name(ownerId)}</h2></div>
        <button disabled={busy} onClick={() => { setError(''); query.refetch(); }}><RefreshCw size={16} /> Refresh</button>
      </header>
      {busy && <p role="status">Updating leadership…</p>}
      {error && <p role="alert">{error}</p>}
      <div className="lead-grid">
        <Transfer key={revision} record={query.data} name={name} send={send} busy={busy} />
        <section className="lead-card">
          <h2><History size={18} /> Transfer history</h2>
          {!history.length && <p>No transfer events are visible to you yet.</p>}
          <ol>
            {history.map(event => (
              <li key={event.revision}>
                <div className="lead-row">
                  <strong>{events[event.action]}</strong>
                  <time dateTime={event.at}>{date.format(new Date(event.at))}</time>
                </div>
                <p>From {name(event.from)} to {name(event.to)}</p>
                <p className="lead-meta">Revision {event.revision} · Recorded by {name(event.actor)}</p>
              </li>
            ))}
          </ol>
          {history.length === 20 && <p className="lead-meta">Showing the latest 20 events visible to you.</p>}
        </section>
      </div>
    </>
  );
}

export function LeadershipPage() {
  const { user } = useAuth();
  const [selection, setSelection] = useState('');
  const projects = useQuery({
    ...readOptions,
    queryKey: ['leadership', user._id, 'projects'],
    queryFn: async ({ signal }) => {
      const { data } = await api.get('/projects', { signal, timeout: 10000 });
      return data.projects.map(({ _id, title }) => ({ id: _id, title }));
    },
  });
  const active = selection || projects.data?.[0]?.id;
  useEffect(() => {
    if (!selection && active) setSelection(active);
  }, [active, selection]);
  const available = projects.data?.some(project => project.id === active);
  return (
    <article className="lead-page">
      <div className="lead-row">
        <h1><UserRoundCheck size={24} /> Project leadership</h1>
        {!projects.isError && projects.data?.length > 0 && (
          <label className="lead-select">Project
            <select value={available ? active : ''} onChange={event => setSelection(event.target.value)}>
              {!available && <option value="">Select a project</option>}
              {projects.data.map(project => <option key={project.id} value={project.id}>{project.title}</option>)}
            </select>
          </label>
        )}
      </div>
      {projects.isError || !projects.data ? <ReadState query={projects} /> : available
        ? <Leadership key={active} projectId={active} account={user._id} />
        : <p>{projects.data.length ? 'Select an active project.' : 'Create or join a project to view its leadership.'}</p>}
    </article>
  );
}
