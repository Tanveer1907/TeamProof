import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CircleDot, ExternalLink, GitBranch, GitCommitVertical, GitPullRequest,
  Inbox, Link2, RefreshCw, Unplug, Users,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';
import { usePinnedProject } from './useProjectSelection.js';
import { GitHubReview } from './GitHubReview.jsx';
import './github-fixtures.css';

const kinds = {
  commit: { label: 'Commit', icon: GitCommitVertical },
  pull_request: { label: 'Pull request', icon: GitPullRequest },
  issue: { label: 'Issue', icon: CircleDot },
};
const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const options = { retry: false, gcTime: 0, networkMode: 'always' };

function ReadState({ query, label }) {
  if (!query.isError) return <p className="gh-message" role="status">Loading {label}…</p>;
  return (
    <div className="gh-message" role="alert">
      <p>{[403, 404].includes(query.error.status)
        ? 'This project is no longer available to you.'
        : 'Couldn’t load ' + label + '. Please try again.'}</p>
      <button onClick={() => query.refetch()}>Try again</button>
    </div>
  );
}

function ActivityRow({ item, isLive }) {
  const {
    activityType, title, repository, occurredAt, refNumber,
    githubUsername, state, externalUrl, contributor, candidate,
  } = item;
  const { icon: Icon, label } = kinds[activityType];
  const username = /^[a-z0-9-]{1,39}$/i.test(githubUsername || '') ? '@' + githubUsername : 'Identity';
  const mappedPerson = contributor?.name || candidate?.name;
  const hasDate = Number.isFinite(Date.parse(occurredAt));
  return (
    <li className="gh-event">
      <span className="gh-icon" data-kind={activityType}><Icon size={20} aria-hidden="true" /></span>
      <div>
        <div className="gh-meta">
          <strong>{label}</strong>
          {refNumber && <code>{refNumber}</code>}
          {state && <span>{state}</span>}
          {isLive && externalUrl && (
            <a href={externalUrl} target="_blank" rel="noreferrer" aria-label={`View ${label} on GitHub`}>
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          )}
        </div>
        <h3 dir="auto">{title}</h3>
        <p className="gh-repo" dir="auto">{repository}</p>
      </div>
      <div className="gh-source">
        {hasDate && <time dateTime={occurredAt}>{when.format(new Date(occurredAt))}</time>}
        <p>{username} · <span>{mappedPerson ? mappedPerson : 'Unverified'}</span></p>
      </div>
    </li>
  );
}

function ActivityList({ query, type, author, isLive, connected, historical }) {
  if (!query.data || query.isFetching || query.isError) return <ReadState query={query} label="activity" />;
  const items = author && author !== 'all'
    ? query.data.filter(item => (item.githubUsername || '').toLowerCase() === author.toLowerCase())
    : query.data;
  if (!items.length) return (
    <div className="gh-message" role="status">
      <Inbox size={26} aria-hidden="true" />
      <h3>No matching activity</h3>
      <p>
        {type !== 'all' || (author && author !== 'all')
          ? 'Try another filter or choose All activity.'
          : isLive
            ? historical ? "No saved GitHub activity for this project." : (connected ? 'No real GitHub activity synced yet. Click Sync now to fetch commits, PRs, and issues.' : 'Connect a GitHub repository above to sync real commits, PRs, and issues.')
            : 'This project has no local GitHub fixtures.'}
      </p>
    </div>
  );
  return (
    <ol>
      {items.map(item => <ActivityRow key={item._id} item={item} isLive={isLive} />)}
    </ol>
  );
}

function LiveConnectionPanel({ projectId, currentUserId, statusData, activities, onChanged }) {
  const [selectedRepo, setSelectedRepo] = useState('');
  const [ghUsername, setGhUsername] = useState('');
  const [memberId, setMemberId] = useState('');
  const [feedback, setFeedback] = useState(null);

  const membersQuery = useQuery({
    ...options,
    queryKey: ['github-live', projectId, 'members'],
    enabled: Boolean(projectId),
    queryFn: async ({ signal }) => {
      const { data } = await api.get(`/projects/${projectId}/members`, { signal, timeout: 10000 });
      return data.members || [];
    },
  });

  const members = membersQuery.data || [];
  const isOwner = members.some(m => (m.user?._id || m._id) === currentUserId && m.role === 'owner');

  const reposQuery = useQuery({
    ...options,
    queryKey: ['github-live', projectId, 'repos'],
    enabled: Boolean(projectId) && !statusData.connected,
    queryFn: async ({ signal }) => {
      const { data } = await api.get(`/projects/${projectId}/github/repositories`, { signal, timeout: 15000 });
      return data;
    },
  });

  const connectMutation = useMutation({
    mutationFn: async (repo) => {
      const { data } = await api.post(`/projects/${projectId}/github/connect`, {
        installationId: reposQuery.data?.installationId,
        repositoryId: repo.id,
        fullName: repo.fullName,
        defaultBranch: repo.defaultBranch,
        htmlUrl: repo.htmlUrl,
      });
      return data;
    },
    onSuccess: () => {
      setFeedback({ ok: true, text: 'Repository connected. Click Sync now to import commits and pull requests.' });
      onChanged();
    },
    onError: (err) => {
      setFeedback({ ok: false, text: err.response?.data?.error || err.message || 'Failed to connect repository.' });
    },
  });

  const syncMutation = useMutation({
    mutationFn: async () => {
      const { data } = await api.post(`/projects/${projectId}/github/sync`);
      return data;
    },
    onSuccess: (data) => {
      const completed = data.syncedAt ? when.format(new Date(data.syncedAt)) : '';
      setFeedback({ ok: data.success !== false,
        text: [data.message || 'Repository synchronized.', completed].filter(Boolean).join(' · ') });
      onChanged();
    },
    onError: (err) => {
      setFeedback({ ok: false, text: err.response?.data?.error || err.message || 'Failed to synchronize repository.' });
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: async () => {
      const { data } = await api.post(`/projects/${projectId}/github/disconnect`);
      return data;
    },
    onSuccess: () => {
      setFeedback({ ok: true, text: 'Repository disconnected.' });
      onChanged();
    },
    onError: (err) => {
      setFeedback({ ok: false, text: err.response?.data?.error || err.message || 'Failed to disconnect repository.' });
    },
  });

  const mapMutation = useMutation({
    mutationFn: async () => {
      const { data } = await api.post(`/projects/${projectId}/github/map-contributor`, {
        githubUsername: ghUsername.trim(),
        userId: memberId,
      });
      return data;
    },
    onSuccess: () => {
      setGhUsername('');
      setFeedback({ ok: true, text: 'Contributor mapping saved.' });
      onChanged();
    },
    onError: (err) => {
      setFeedback({ ok: false, text: err.response?.data?.error || err.message || 'Failed to map contributor.' });
    },
  });

  const repos = reposQuery.data?.repositories || [];
  const unmappedLogins = [...new Set(
    (activities || []).map(a => a.githubUsername).filter(Boolean)
  )];

  return (
    <section className="gh-panel" aria-label="GitHub repository connection">
      <div className="gh-panel-head">
        <div>
          <strong>
            {statusData.connected ? `Connected: ${statusData.repository}` : 'Connect a GitHub Repository'}
          </strong>
          <p className="gh-repo">
            {statusData.connected
              ? `Manual sync · ${statusData.branch || 'main'} and deployment/teamproof-production`
              : 'Select a repository accessible to the TeamProof GitHub App.'}
          </p>
        </div>
        <div className="gh-panel-actions">
          {statusData.connected ? (
            <>
              <button type="button" disabled={syncMutation.isPending} onClick={() => syncMutation.mutate()}>
                <RefreshCw size={15} aria-hidden="true" />
                {syncMutation.isPending ? 'Syncing…' : 'Sync now'}
              </button>
              <button type="button" className="gh-btn-danger" disabled={disconnectMutation.isPending}
                onClick={() => disconnectMutation.mutate()}>
                <Unplug size={15} aria-hidden="true" /> Disconnect
              </button>
            </>
          ) : (
            <>
              <button type="button" className="gh-btn-secondary" disabled={reposQuery.isFetching}
                onClick={() => reposQuery.refetch()}>
                <RefreshCw size={15} aria-hidden="true" /> Refresh repos
              </button>
              {statusData.installUrl && (
                <a href={statusData.installUrl} target="_blank" rel="noreferrer">
                  Configure GitHub App
                </a>
              )}
            </>
          )}
        </div>
      </div>

      {feedback && (
        <p role={feedback.ok ? 'status' : 'alert'}
          className={`gh-feedback ${feedback.ok ? 'gh-feedback-ok' : 'gh-feedback-error'}`}>
          {feedback.text}
        </p>
      )}

      {!statusData.connected && (
        reposQuery.isError ? (
          <p role="alert" className="gh-feedback gh-feedback-error">
            {reposQuery.error?.response?.data?.error || 'Could not load repositories from GitHub App installation.'}
          </p>
        ) : (
          <div className="gh-panel-grid">
            <label>Repository
              <select value={selectedRepo} onChange={e => setSelectedRepo(e.target.value)}>
                <option value="">{repos.length ? 'Choose a repository…' : 'No repositories available'}</option>
                {repos.map(r => <option key={r.id} value={String(r.id)}>{r.fullName}</option>)}
              </select>
            </label>
            <div />
            <button type="button" disabled={!isOwner || !selectedRepo || connectMutation.isPending}
              onClick={() => {
                const repo = repos.find(r => String(r.id) === selectedRepo);
                if (repo) connectMutation.mutate(repo);
              }}>
              <Link2 size={15} aria-hidden="true" />
              {connectMutation.isPending ? 'Connecting…' : 'Connect repository'}
            </button>
          </div>
        )
      )}

      {statusData.connected && (
        <div className="gh-mappings">
          <strong><Users size={14} aria-hidden="true" /> Contributor Mappings</strong>
          {!membersQuery.isLoading && !isOwner && (
            <p className="gh-repo">Only the project leader can save or change contributor mappings.</p>
          )}
          {(statusData.contributorMappings || []).length > 0 && (
            <ul className="gh-mappings-list gh-mapping-list">
              {statusData.contributorMappings.map(m => (
                <li key={m.githubUsername}>
                  @{m.githubUsername} → {m.user?.name || m.user?.email || 'Member'}
                </li>
              ))}
            </ul>
          )}
          <div className="gh-panel-grid">
            <label>GitHub Username
              <input
                list={`gh-logins-${projectId}`}
                placeholder="e.g. Tanveer1907"
                value={ghUsername}
                onChange={e => setGhUsername(e.target.value)}
              />
              <datalist id={`gh-logins-${projectId}`}>
                {unmappedLogins.map(login => <option key={login} value={login} />)}
              </datalist>
            </label>
            <label>TeamProof Member
              <select value={memberId} onChange={e => setMemberId(e.target.value)} disabled={membersQuery.isLoading}>
                <option value="">{membersQuery.isLoading ? 'Loading members…' : 'Select member…'}</option>
                {members.map(m => (
                  <option key={m.user?._id || m._id} value={m.user?._id || m._id}>
                    {m.user?.name || m.user?.email} ({m.role})
                  </option>
                ))}
              </select>
            </label>
            <button type="button" disabled={!isOwner || !ghUsername.trim() || !memberId || mapMutation.isPending}
              onClick={() => mapMutation.mutate()}>
              {mapMutation.isPending ? 'Saving…' : 'Map contributor'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

export function GitHubActivityPage() {
  const { user } = useAuth();
  const [type, setType] = useState('all');
  const [author, setAuthor] = useState('all');
  const client = useQueryClient();
  const [showReview, setReview] = useState(false);

  const projects = useQuery({
    ...options,
    queryKey: ['github-fixture', user._id, 'projects'],
    queryFn: async ({ signal }) => {
      const { data } = await api.get('/projects', { signal, timeout: 10000 });
      return data.projects.map(({ _id, title }) => ({ _id, title }));
    },
  });
  const [current, setSelected] = usePinnedProject(projects.data);
  const id = current?._id;
  const available = projects.isSuccess && Boolean(id);

  const status = useQuery({
    ...options,
    queryKey: ['github-status', user._id, id],
    enabled: available,
    queryFn: async ({ signal }) => {
      const { data } = await api.get('/projects/' + id + '/github/status', { signal, timeout: 10000 });
      return data;
    },
  });

  const review = Boolean(status.data?.fixture && showReview);
  const historical = status.data?.historical;
  const isLive = status.data ? status.data.fixture === false : false;
  const connected = Boolean(status.data?.connected);

  const activity = useQuery({
    ...options,
    queryKey: ['github-fixture', user._id, id, type, isLive ? 100 : 50],
    enabled: available && status.isSuccess && !review,
    queryFn: async ({ signal }) => {
      const { data } = await api.get('/projects/' + id + '/github/activity', {
        signal, timeout: 10000, params: { type, limit: isLive ? 100 : 50 },
      });
      return data.activities.map((item) => {
        if (!Object.hasOwn(kinds, item.activityType)) throw new Error('Unknown activity type');
        return item;
      });
    },
  });

  const authorCounts = (activity.data || []).reduce((acc, item) => {
    const login = (item.githubUsername || '').toLowerCase();
    if (!login) return acc;
    if (!acc[login]) acc[login] = { commit: 0, pull_request: 0, issue: 0 };
    acc[login][item.activityType] = (acc[login][item.activityType] || 0) + 1;
    return acc;
  }, {});
  const authorLogins = Object.keys(authorCounts).sort();

  function refreshAll() {
    if (review) client.invalidateQueries({ queryKey: ['github-fixture', user._id, id, 'review'] });
    projects.refetch();
    if (available) status.refetch();
    if (available && status.isSuccess && !review) activity.refetch();
  }

  return (
    <article className="gh-fixtures">
      <header>
        <h1><GitBranch size={25} aria-hidden="true" /> GitHub activity</h1>
        {available && <span>{status.isError ? 'Status unavailable' : !status.data ? 'Checking integration'
          : historical ? 'Saved activity' : isLive ? (connected ? 'Connected' : 'Disconnected') : 'Local fixtures'}</span>}
      </header>
      {available && status.isSuccess && (
        <p>{historical
          ? status.data.outsideScope
            ? 'This project shows saved GitHub activity only. Manual sync is restricted to the approved project.'
            : 'Live sync is disabled on this server. Refresh reloads saved events. A deployment administrator must configure the GitHub App to import new activity.'
          : isLive
            ? 'Commit counts alone do not establish contribution credit.'
            : 'Explore sample repository events. Live sync is off.'}</p>
      )}
      {!projects.data || projects.isError ? <ReadState query={projects} label="projects" />
        : !projects.data.length ? <p className="gh-message">Create or join a project to view its activity.</p> : (
          <>
            {status.data?.fixture && <div className="gh-mode" role="group" aria-label="Activity view">
              <button aria-pressed={!review} onClick={() => setReview(false)}>Event list</button>
              <button aria-pressed={review} onClick={() => setReview(true)}>Change review</button>
            </div>}
            <div className={review ? 'gh-tools gh-review-tools' : 'gh-tools'}>
              <label>Project
                <select value={available ? id : ''} onChange={event => {
                  setSelected(event.target.value);
                  setType('all');
                  setAuthor('all');
                }}>
                  {!available && <option value="">Select a project</option>}
                  {projects.data.map(item => <option key={item._id} value={item._id}>{item.title}</option>)}
                </select>
              </label>
              {!review && (
                <label>Type
                  <select value={type} onChange={event => { setType(event.target.value); setAuthor('all'); }}>
                    <option value="all">All activity</option>
                    <option value="commit">Commits</option>
                    <option value="pull_request">Pull requests</option>
                    <option value="issue">Issues</option>
                  </select>
                </label>
              )}
              <button disabled={projects.isFetching || activity.isFetching} onClick={refreshAll}>
                <RefreshCw size={16} aria-hidden="true" /> Refresh
              </button>
            </div>
            {available && isLive && !historical && !review && (
              <LiveConnectionPanel
                projectId={id}
                currentUserId={user._id}
                statusData={status.data}
                activities={activity.data}
                onChanged={refreshAll}
              />
            )}
            {available && isLive && !review && authorLogins.length > 0 && (
              <div className="gh-panel" aria-label="GitHub contributor filter">
                <div className="gh-panel-head">
                  <strong>Activity by GitHub Author</strong>
                  <label>Filter author
                    <select value={author} onChange={e => setAuthor(e.target.value)}>
                      <option value="all">All authors ({(activity.data || []).length})</option>
                      {authorLogins.map(login => {
                        const c = authorCounts[login];
                        return (
                          <option key={login} value={login}>
                            @{login} ({c.commit} commits, {c.pull_request} PRs)
                          </option>
                        );
                      })}
                    </select>
                  </label>
                </div>
                <ul className="gh-mapping-list">
                  {authorLogins.map(login => {
                    const c = authorCounts[login];
                    return (
                      <li key={login}>
                        @{login}: {c.commit} commits · {c.pull_request} PRs{c.issue ? ` · ${c.issue} issues` : ''}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {!available ? <p className="gh-message" role="alert">Choose an available project.</p>
              : projects.isFetching ? <ReadState query={projects} label="projects" />
              : !status.isSuccess ? <ReadState query={status} label="GitHub status" />
              : review ? <GitHubReview key={id} projectId={id} /> : (
                <section className="gh-results" aria-labelledby="gh-feed">
                  <div className="gh-heading"><h2 id="gh-feed">Recent events</h2><span>Up to {isLive ? 100 : 50} · Newest first</span></div>
                  <ActivityList historical={historical} query={activity} type={type} author={author} isLive={isLive} connected={connected} />
                </section>
              )}
          </>
        )}
    </article>
  );
}
