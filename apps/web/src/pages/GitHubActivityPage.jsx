import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleDot, GitBranch, GitCommitVertical, GitPullRequest, Inbox, RefreshCw } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';
import { GitHubReview } from './GitHubReview.jsx';
import './github-fixtures.css';

// The previous integration screen is preserved at 4c5c673. This route only reads local fixtures.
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

function ActivityRow({ item }) {
  const { activityType, title, repository, occurredAt, refNumber, githubUsername, state } = item;
  const { icon: Icon, label } = kinds[activityType];
  const username = /^[a-z0-9-]{1,39}$/i.test(githubUsername || '') ? '@' + githubUsername : 'Identity';
  const hasDate = Number.isFinite(Date.parse(occurredAt));
  return (
    <li className="gh-event">
      <span className="gh-icon" data-kind={activityType}><Icon size={20} aria-hidden="true" /></span>
      <div>
        <div className="gh-meta">
          <strong>{label}</strong>
          {refNumber && <code>{refNumber}</code>}
          {state && <span>{state}</span>}
        </div>
        <h3 dir="auto">{title}</h3>
        <p className="gh-repo" dir="auto">{repository}</p>
      </div>
      <div className="gh-source">
        {hasDate && <time dateTime={occurredAt}>{when.format(new Date(occurredAt))}</time>}
        <p>{username} · <span>Unverified</span></p>
      </div>
    </li>
  );
}

function ActivityList({ query, type }) {
  if (!query.data || query.isFetching || query.isError) return <ReadState query={query} label="activity" />;
  if (!query.data.length) return (
    <div className="gh-message" role="status">
      <Inbox size={26} aria-hidden="true" />
      <h3>No matching activity</h3>
      <p>{type === 'all' ? 'This project has no local GitHub fixtures.' : 'Try another type or choose All activity.'}</p>
    </div>
  );
  return (
    <ol>
      {query.data.map(item => <ActivityRow key={item._id} item={item} />)}
    </ol>
  );
}

export function GitHubActivityPage() {
  const { user } = useAuth();
  const [selected, setSelected] = useState('');
  const [type, setType] = useState('all');
  const client = useQueryClient();
  const [review, setReview] = useState(false);
  const projects = useQuery({
    ...options,
    queryKey: ['github-fixture', user._id, 'projects'],
    queryFn: async ({ signal }) => {
      const { data } = await api.get('/projects', { signal, timeout: 10000 });
      return data.projects.map(({ _id, title }) => ({ id: _id, title }));
    },
  });
  const id = selected || projects.data?.[0]?.id;
  useEffect(() => {
    if (!selected && id) setSelected(id);
  }, [selected, id]);
  const available = projects.isSuccess && projects.data.some(item => item.id === id);
  const activity = useQuery({
    ...options,
    queryKey: ['github-fixture', user._id, id, type],
    enabled: available && !review,
    queryFn: async ({ signal }) => {
      const { data } = await api.get('/projects/' + id + '/github/activity', {
        signal, timeout: 10000, params: { type, limit: 50 },
      });
      return data.activities.map(({ _id, activityType, title, repository, occurredAt, refNumber, githubUsername, state }) => {
        if (!Object.hasOwn(kinds, activityType)) throw new Error('Unknown activity type');
        return { _id, activityType, title, repository, occurredAt, refNumber, githubUsername, state };
      });
    },
  });

  return (
    <article className="gh-fixtures">
      <header>
        <h1><GitBranch size={25} aria-hidden="true" /> GitHub activity</h1>
        <span>Local fixtures</span>
      </header>
      <p>Explore sample repository events. Live sync is off. These records don’t establish authorship or award contribution credit.</p>
      {!projects.data || projects.isError ? <ReadState query={projects} label="projects" />
        : !projects.data.length ? <p className="gh-message">Create or join a project to view its activity.</p> : (
          <>
            <div className="gh-mode" role="group" aria-label="Activity view">
              <button aria-pressed={!review} onClick={() => setReview(false)}>Event list</button>
              <button aria-pressed={review} onClick={() => setReview(true)}>Change review</button>
            </div>
            <div className={review ? 'gh-tools gh-review-tools' : 'gh-tools'}>
              <label>Project
                <select value={available ? id : ''} onChange={event => {
                  setSelected(event.target.value);
                  setType('all');
                }}>
                  {!available && <option value="">Select a project</option>}
                  {projects.data.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
                </select>
              </label>
              {!review && (
                <label>Type
                  <select value={type} onChange={event => setType(event.target.value)}>
                    <option value="all">All activity</option>
                    <option value="commit">Commits</option>
                    <option value="pull_request">Pull requests</option>
                    <option value="issue">Issues</option>
                  </select>
                </label>
              )}
              <button disabled={projects.isFetching || activity.isFetching}
                onClick={() => {
                  if (review) client.invalidateQueries({ queryKey: ['github-fixture', user._id, id, 'review'] });
                  projects.refetch();
                  if (available && !review) activity.refetch();
                }}>
                <RefreshCw size={16} aria-hidden="true" /> Refresh
              </button>
            </div>
            {!available ? <p className="gh-message" role="alert">Choose an available project.</p>
              : projects.isFetching ? <ReadState query={projects} label="projects" />
              : review ? <GitHubReview key={id} projectId={id} /> : (
                <section className="gh-results" aria-labelledby="gh-feed">
                  <div className="gh-heading"><h2 id="gh-feed">Recent events</h2><span>Up to 50 · Newest first</span></div>
                  <ActivityList query={activity} type={type} />
                </section>
              )}
          </>
        )}
    </article>
  );
}
