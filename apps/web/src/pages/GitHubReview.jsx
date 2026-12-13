import React, { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, Files, GitMerge } from 'lucide-react';
import { api } from '../services/api.js';
import { useAuth } from '../context/AuthContext.jsx';
import { PatchReview } from './PatchReview.jsx';
import { GitHubSuggestion } from './GitHubSuggestion.jsx';

const types = { commit: 'Commit', pull_request: 'Pull request', issue: 'Issue' };
const signals = {
  mixed: 'Mixed changes', 'generated-only': 'Likely generated or vendored',
  review: 'Review needed', unknown: 'Insufficient context',
};

function References({ sources, truncated }) {
  return (
    <details className="gh-refs">
      <summary>Source references</summary>
      {truncated && <p>Only the first 20 references are shown. This group is incomplete.</p>}
      <ol>
        {sources.map(source => (
          <li key={source.id}>
            <strong>{types[source.type]}</strong>
            <p dir="auto">{source.title}</p>
            <dl>
              <dt>Local source</dt><dd>{source.id}</dd>
              <dt>External ID</dt><dd>{source.externalId}</dd>
              {source.headSha && <><dt>Head SHA</dt><dd>{source.headSha}</dd></>}
              <dt>Revision digest</dt><dd>{source.revisionDigest}</dd>
            </dl>
          </li>
        ))}
      </ol>
    </details>
  );
}

function Group({ group, projectId, canReview }) {
  const { sources, categories, signal, observations, questions, truncated } = group;
  const primary = sources.find(source => source.type === 'pull_request') || sources[0];
  const commit = sources.find(source => source.type === 'commit');
  const supported = categories.some(category => ['source', 'documentation', 'tests'].includes(category));
  return (
    <li className="gh-group">
      <div className="gh-meta">
        <strong>{types[primary.type]}</strong>
        <span>{signals[signal]}</span>
        {truncated && <span>Partial source list</span>}
      </div>
      <h3 dir="auto">{primary.title}</h3>
      {commit && commit !== primary && (
        <p className="gh-repo">Head commit · <bdi>{commit.title}</bdi></p>
      )}
      {categories.length > 0 && (
        <ul className="gh-categories" aria-label="File categories">
          {categories.map(category => <li key={category}>{category}</li>)}
        </ul>
      )}
      <div className="gh-findings">
        <div>
          <h4>Observations</h4>
          {observations.map((text, index) => <p key={index}>{text}</p>)}
          {signal === 'generated-only' && <p>Generated or vendored files alone are excluded from suggestions.</p>}
          {!observations.length && <p>There is too little file information to characterize this change.</p>}
        </div>
        <div>
          <h4>Open questions</h4>
          {questions.map((text, index) => <p key={index}>{text}</p>)}
          {!questions.length && <p>Which project requirement, if any, does this change support?</p>}
        </div>
      </div>
      <References sources={sources} truncated={truncated} />
      {canReview && commit && supported && ['review', 'mixed'].includes(signal) && (
        <GitHubSuggestion key={commit.id + commit.revisionDigest} projectId={projectId} commit={commit} />
      )}
    </li>
  );
}

export function GitHubReview({ projectId }) {
  const { user } = useAuth();
  const [cursors, setCursors] = useState([]);
  const after = cursors.at(-1);
  const heading = useRef(null);
  const query = useQuery({
    queryKey: ['github-fixture', user._id, projectId, 'review', after],
    queryFn: async ({ signal }) => {
      const { data } = await api.get('/projects/' + projectId + '/source-review', {
        params: after ? { after } : {}, signal, timeout: 10000,
      });
      return data;
    },
    gcTime: 0, retry: false, networkMode: 'always',
  });
  const ready = query.isSuccess && !query.isFetching;
  const next = ready && query.data.next;
  function move(cursor) {
    setCursors(current => cursor ? [...current, cursor] : current.slice(0, -1));
    heading.current?.focus();
  }

  return (
    <section className="gh-review" aria-labelledby="gh-groups">
      <div className="gh-intro">
        <h2 ref={heading} id="gh-groups" tabIndex={-1}><GitMerge size={18} aria-hidden="true" /> Source groups</h2>
        <p>Only signed synthetic events with complete receipts for the current repository appear here.
          A pull request joins a commit only when its current head matches the commit ID.</p>
        <p><strong>Unverified identity</strong> · File categories alone cannot establish impact, quality or authorship.</p>
      </div>
      {ready && query.data.canReview && <PatchReview />}
      {query.isError ? (
        <div className="gh-message" role="alert">
          <p>{query.error.status === 409 ? 'The repository binding changed or is ambiguous. Refresh to check it again.'
            : [403, 404].includes(query.error.status) ? 'You can no longer access this project.'
            : 'Couldn’t load source groups. Please try again.'}</p>
          <button onClick={() => query.refetch()}>Try again</button>
        </div>
      ) : !ready ? <p className="gh-message" role="status">Loading source groups…</p>
        : !query.data.groups.length ? (
          <div className="gh-message" role="status">
            <Files size={26} aria-hidden="true" />
            <h3>No source groups</h3>
            <p>Disconnected projects and older demo events have no eligible source groups.</p>
          </div>
        ) : (
          <>
            <p className="gh-guidance">{query.data.canReview
              ? 'As project leader, check the sources and unresolved questions before considering any attribution.'
              : 'The project leader must review these sources before considering any attribution.'}</p>
            <ol className="gh-groups">
              {query.data.groups.map(group => (
                <Group key={group.id} group={group} projectId={projectId} canReview={query.data.canReview} />
              ))}
            </ol>
          </>
        )}
      {(cursors.length > 0 || next) && (
        <nav className="gh-pager" aria-label="Source group pages">
          <button aria-label="Previous groups" disabled={!cursors.length || query.isFetching} onClick={() => move(null)}>
            <ArrowLeft size={16} /> Back
          </button>
          <span aria-live="polite">Page {cursors.length + 1}</span>
          <button aria-label="Next groups" disabled={!next} onClick={() => move(next)}>
            Next <ArrowRight size={16} />
          </button>
        </nav>
      )}
    </section>
  );
}
