import React, { useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../services/api.js';
import { useAuth } from '../context/AuthContext.jsx';

function Proposal({ projectId, proposal, onIssue, sending }) {
  const { source, evidence, dna, questions, observations } = proposal;
  const [requirement, setRequirement] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const [error, setError] = useState('');
  const selected = dna.requirements.find(item => item.id === requirement);
  const dateHint = useId();

  function submit(event) {
    event.preventDefault();
    if (!reviewed || !selected || sending) return;
    const fields = new FormData(event.currentTarget);
    const role = fields.get('role').trim();
    const description = fields.get('description').trim();
    const note = fields.get('note').trim();
    if (!role || !description || !note) {
      setError('Enter a role, description and note with more than spaces.');
      return;
    }
    setReviewed(false);
    onIssue('/projects/' + projectId + '/attributions/' + evidence.id, {
      action: 'issue', expectedSequence: proposal.sequence, note,
      details: {
        role, description, workDate: fields.get('workDate'), dnaId: dna.id,
        requirementId: selected.id, unplannedReason: '',
        source: { id: source.id, revisionDigest: source.revisionDigest, reviewed: true },
      },
    });
  }

  return (
    <>
      <h4>Proposed attribution</h4>
      <div className="gh-findings">
        <div>
          <strong>Linked evidence · {evidence.reference}</strong>
          <p dir="auto">{evidence.title}</p>
          <p><bdi>{evidence.contributorName}</bdi> · {evidence.reviewStatus}</p>
        </div>
        <div>
          <strong>Commit · <code>{source.externalId.slice(0, 7)}</code></strong>
          <p dir="auto">{source.title}</p>
          <p>GitHub identity remains unverified. Check the person’s actual role against the evidence.</p>
        </div>
      </div>
      <ul className="gh-checks">
        {[...observations, ...questions].map((line, index) => <li key={index}>{line}</li>)}
      </ul>
      <form autoComplete="off" onSubmit={submit} onChange={event => {
        if (event.target.type !== 'checkbox') setReviewed(false);
        setError('');
      }}>
        <fieldset disabled={sending}>
          <label>Requirement
            <select required value={requirement} onChange={event => setRequirement(event.target.value)}>
              <option value="" disabled>Choose from DNA version {dna.version}</option>
              {dna.requirements.map(item => <option key={item.id} value={item.id}>{item.id} · {item.text}</option>)}
            </select>
          </label>
          {selected && (
            <div className="gh-criteria">
              <p><strong>DNA v{dna.version} · {selected.id}</strong> · {selected.text}</p>
              <strong>Acceptance criteria</strong>
              <p>{selected.acceptance}</p>
              <p>{selected.matches.length ? 'Shared terms include ' + selected.matches.join(', ') + '.' : 'No shared terms found.'} Check relevance and outcomes independently.</p>
            </div>
          )}
          <div className="gh-draft-row">
            <label>Role<input name="role" required maxLength={120} placeholder="Describe this person’s responsibility" /></label>
            <label>Work date<input name="workDate" type="date" required aria-describedby={dateHint}
              max={new Date().toISOString().slice(0, 10)} /></label>
          </div>
          <p id={dateHint}>Use today’s date in UTC or an earlier date.</p>
          <label>Description<textarea name="description" rows={3} required maxLength={1000}
            placeholder="Describe the work supported by this evidence and any limits." /></label>
          <label>Note<textarea name="note" rows={2} required maxLength={500}
            placeholder="Explain why this attribution is appropriate." /></label>
          {proposal.reopensConfirmed && (
            <p role="alert">Issuing this revision will suspend recognition until the attribution is confirmed again.</p>
          )}
          <label className="gh-check"><input type="checkbox" checked={reviewed} required
            onChange={event => setReviewed(event.target.checked)} /> I reviewed the evidence and the proposed role</label>
          {error && <p role="alert">{error}</p>}
          <button type="submit" disabled={!reviewed || !selected || sending}>{sending ? 'Issuing…' : 'Issue for confirmation'}</button>
        </fieldset>
      </form>
    </>
  );
}

function SuggestionRead({ projectId, commit }) {
  const { user } = useAuth();
  const client = useQueryClient();
  const request = useRef(null);
  const [sending, setSending] = useState(false);
  const [issued, setIssued] = useState(false);
  const [error, setError] = useState('');
  const query = useQuery({
    queryKey: ['github-fixture', user._id, projectId, 'suggestion', commit.id, commit.revisionDigest],
    queryFn: async ({ signal }) => {
      const url = '/projects/' + projectId + '/source-review/' + commit.id + '/suggestion';
      const { data } = await api.get(url, { signal, timeout: 10000 });
      if (data.source.id !== commit.id || data.source.revisionDigest !== commit.revisionDigest) {
        throw new Error('Source changed');
      }
      return data;
    },
    enabled: !issued, gcTime: 0, retry: false, networkMode: 'always',
  });
  useEffect(() => () => request.current?.abort(), []);

  async function issue(path, body) {
    if (request.current || query.isFetching || query.isError) return;
    request.current = new AbortController();
    const { signal } = request.current;
    setSending(true);
    setError('');
    try {
      await api.post(path, body, { signal, timeout: 15000 });
      if (signal.aborted) return;
      setIssued(true);
      client.invalidateQueries({ queryKey: ['attribution', user._id, projectId] });
      client.invalidateQueries({ queryKey: ['passport', user._id] });
    } catch (err) {
      if (signal.aborted) return;
      if (err.status === 400) {
        setError('Check the fields and date. Refresh if Project DNA has changed.');
      } else {
        setError(err.status === 409 ? 'The source or attribution changed. Review again before issuing.'
          : 'Couldn’t confirm issuance. Check the attribution history before trying again.');
        await query.refetch();
      }
    } finally {
      request.current = null;
      if (!signal.aborted) setSending(false);
    }
  }

  if (issued) return <p role="status">Awaiting confirmation</p>;
  if (query.isError) return (
    <div role="alert">
      <h4>Suggestion unavailable</h4>
      <p>{query.error.status === 409
        ? 'This step requires a signed commit, a current member mapping, evidence from that member, approved software DNA and an attribution eligible for issue.'
        : [403, 404].includes(query.error.status) ? 'Only the current project leader can review an eligible source.'
        : 'Couldn’t check this source. Refresh to load the current version.'}</p>
      <button onClick={() => query.refetch()}>Try again</button>
    </div>
  );
  if (!query.data || query.isFetching) return <p role="status">Checking evidence and eligibility…</p>;
  return (
    <>
      <Proposal key={[query.data.evidence.id, query.data.dna.id, query.data.sequence].join('/')}
        projectId={projectId} proposal={query.data} onIssue={issue} sending={sending} />
      {error && <p role="alert">{error}</p>}
    </>
  );
}

export function GitHubSuggestion({ projectId, commit }) {
  const [expanded, setExpanded] = useState(false);
  const panel = useId();
  return (
    <div className="gh-suggestion">
      <button aria-expanded={expanded} aria-controls={panel} onClick={() => setExpanded(value => !value)}>
        {expanded ? 'Close suggestion' : 'Review suggestion'}
      </button>
      <div id={panel} hidden={!expanded}>
        {expanded && <SuggestionRead projectId={projectId} commit={commit} />}
      </div>
    </div>
  );
}
