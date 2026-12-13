import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { LockKeyhole, RefreshCw } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';
import './share-panel.css';

const renewalMs = 20000;
const formatter = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
});

function Preview({ summary }) {
  return (
    <dl>
      <div><dt>Domain</dt><dd>{summary.domain}</dd></div>
      <div><dt>Work year</dt><dd>{summary.year}</dd></div>
      <div><dt>Confirmation</dt><dd>Member confirmed</dd></div>
      <div><dt>Evidence review</dt><dd>{summary.status}</dd></div>
    </dl>
  );
}

function reviewerName(reviewers, person) {
  return reviewers.some(other => other.id !== person.id && other.name === person.name)
    ? person.name + ' · ' + person.id.slice(-6) : person.name;
}

export function SharePanel({ projectId, evidenceId, recipientOnly = false }) {
  const { user } = useAuth();
  const { hash } = useLocation();
  const client = useQueryClient();
  const previouslyAllowed = useRef(false);
  // A lost grant can also mean loss of membership. Never retry an initially ineligible selection.
  const recheckScope = useCallback(() => {
    if (!previouslyAllowed.current) return;
    previouslyAllowed.current = false;
    for (const suffix of [['projects'], [projectId, 'evidence'], [projectId, evidenceId]]) {
      client.invalidateQueries({ queryKey: ['attribution', user._id, ...suffix], exact: true });
    }
  }, [client, user._id, projectId, evidenceId]);
  const path = '/projects/' + projectId + '/passport-shares/' + evidenceId;
  const [choice, setChoice] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(null);
  const query = useQuery({
    // The existing account focus check also invalidates this scoped attribution read.
    queryKey: ['attribution', user._id, projectId, evidenceId, 'sharing', recipientOnly],
    queryFn: async ({ signal }) => {
      const { data } = await api.get(path, { signal, timeout: 10000 });
      const { domain, year, confirmation, status } = data.summary;
      const summary = { domain, year, confirmation, status };
      const { mode } = data;
      if (!['Software', 'Research', 'Design'].includes(domain) ||
          typeof year !== 'string' || !/^[0-9]{4}$/.test(year) || confirmation !== 'member' ||
          !['Submitted', 'Verified', 'Needs Changes'].includes(status)) throw new Error('Invalid summary');
      if (recipientOnly) {
        if (mode !== 'recipient' || !Number.isFinite(Date.parse(data.expiresAt))) throw new Error('Invalid entry');
        return { mode, summary, expiresAt: data.expiresAt };
      }
      if (!['subject', 'leader'].includes(mode) || !/^[a-f0-9]{64}$/.test(data.version) ||
          !Array.isArray(data.reviewers) || (data.grant && !Number.isFinite(Date.parse(data.grant.expiresAt)))) {
        throw new Error('Invalid sharing options');
      }
      return { mode, summary, grant: data.grant, version: data.version, reviewers: data.reviewers };
    },
    gcTime: 0, retry: false, networkMode: 'always', refetchOnWindowFocus: false,
  });
  const { data, dataUpdatedAt, isFetching, isSuccess, refetch } = query;
  const expiresAt = data?.expiresAt ?? data?.grant?.expiresAt;
  const deadline = expiresAt ? Date.parse(expiresAt) : Infinity;
  const expires = deadline <= Date.now();
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (isSuccess && !isFetching) previouslyAllowed.current = true;
    if (query.error?.status === 403) recheckScope();
  }, [isSuccess, isFetching, query.error, recheckScope]);
  useEffect(() => {
    if (!isSuccess || saving || isFetching || error || expires) return;
    // Never extend the server deadline. A slow or failed renewal must hide the old view.
    const wait = Math.min(deadline, dataUpdatedAt + renewalMs) - Date.now();
    const timer = setTimeout(() => refetch(), Math.max(0, wait));
    return () => clearTimeout(timer);
  }, [isSuccess, isFetching, saving, dataUpdatedAt, error, expires, deadline, refetch]);
  useEffect(() => {
    if (!isSuccess || expires || choice?.version !== data?.version) setChoice(null);
  }, [isSuccess, expires, choice, data?.version]);

  function refresh() {
    setError('');
    setChoice(null);
    refetch();
  }

  async function change(action) {
    if (request.current || recipientOnly || !isSuccess || isFetching || deadline <= Date.now()) return;
    const input = { action, version: data.version };
    if (action === 'request') {
      if (!choice || choice.version !== data.version || !data.reviewers.some(person => person.id === choice.id)) return;
      input.recipient = choice.id;
    }
    request.current = new AbortController();
    const { signal } = request.current;
    setSaving(true);
    setChoice(null);
    try {
      await api.post(path, input, { signal, timeout: 15000 });
      if (!signal.aborted) await refetch();
    } catch (err) {
      if (signal.aborted) return;
      if (err.status === 403) {
        recheckScope();
        await refetch();
      } else if (err.status === 409) setError('Sharing changed. Refresh sharing to review the current permissions.');
      else if (err.status === 503) setError('The project is busy. Refresh sharing before trying again.');
      else setError('Couldn’t confirm the change. Refresh sharing before trying again.');
    } finally {
      request.current = null;
      if (!signal.aborted) setSaving(false);
    }
  }

  const reload = (
    <button type="button" onClick={refresh} disabled={saving || isFetching}>
      <RefreshCw size={15} /> Refresh sharing
    </button>
  );
  if (saving || isFetching || query.isPending) return (
    <p role="status" className="at-help share-check">{saving ? 'Updating sharing…' : 'Checking sharing permissions…'}</p>
  );
  if (query.isError || expires || error) {
    const unavailable = query.error?.status === 403 || expires;
    if (unavailable && !recipientOnly && !hash) return null;
    return (
      <div className="at-card at-row share-panel">
        <p role={unavailable ? 'status' : 'alert'}>{unavailable ? 'No Passport entry is available for this selection.'
          : error || 'Unable to check sharing. Please try again.'}</p>
        {reload}
      </div>
    );
  }
  const { grant, reviewers, mode, summary } = data;
  const person = grant && reviewers.find(item => item.id === grant.recipient);
  const chosen = choice && choice.version === data.version ? choice.id : '';
  return (
    <section className="at-card share-panel" aria-labelledby="share-heading">
      <div className="at-row">
        <h2 id="share-heading"><LockKeyhole size={17} />{recipientOnly ? 'Shared Passport entry' : 'Private Passport sharing'}</h2>
        {reload}
      </div>
      {!recipientOnly && (
        <p className="at-help">Project approval lets one assigned reviewer see these four fields. Access ends 24 hours after the request or sooner if withdrawn.</p>
      )}
      <Preview summary={summary} />
      {expiresAt && (
        <div className="at-row share-expiry">
          {grant && <strong role="status">{grant.state === 'pending' ? 'Awaiting project approval' : 'Sharing approved'}</strong>}
          <time dateTime={expiresAt}>Expires {formatter.format(deadline)}</time>
        </div>
      )}
      {grant ? (
        <div className="at-row share-actions">
          <p>Faculty recipient · <bdi>{person ? reviewerName(reviewers, person) : 'Unavailable'}</bdi></p>
          <div className="at-row">
            {mode === 'leader' && grant.state === 'pending' && person &&
              <button className="at-primary" onClick={() => change('approve')}>Approve sharing</button>}
            <button className="share-withdraw" onClick={() => change('withdraw')}>Withdraw sharing</button>
          </div>
        </div>
      ) : mode === 'subject' ? (
        reviewers.length ? (
          <div className="share-request">
            <label>Faculty recipient
              <select value={chosen} onChange={event => setChoice({ id: event.target.value, version: data.version })}>
                <option value="" disabled>Choose a reviewer</option>
                {reviewers.map(item => <option key={item.id} value={item.id}>{reviewerName(reviewers, item)}</option>)}
              </select>
            </label>
            <button className="at-primary" disabled={!chosen} onClick={() => change('request')}>Request sharing</button>
          </div>
        ) : <p className="at-help">No eligible faculty reviewers are assigned.</p>
      ) : mode === 'leader' && <p className="at-help">There is no active sharing request for this entry.</p>}
    </section>
  );
}
