import React, { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BookOpen, Search } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';

export function DnaAssistant({ projectId, revision }) {
  const { user } = useAuth();
  // Remount before painting a different account, project or approved snapshot.
  return <Extracts key={[user._id, projectId, revision.id, revision.version].join('/')}
    account={user._id} projectId={projectId} revision={revision} />;
}

function Extracts({ account, projectId, revision }) {
  const client = useQueryClient();
  const request = useRef(null);
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const clear = () => {
      request.current?.abort();
      request.current = null;
      setQuestion('');
      setLoading(false);
      setResult(null);
      setError('');
    };
    document.addEventListener('visibilitychange', clear);
    window.addEventListener('pagehide', clear);
    return () => {
      request.current?.abort();
      document.removeEventListener('visibilitychange', clear);
      window.removeEventListener('pagehide', clear);
    };
  }, []);

  async function retrieve(purpose) {
    if (request.current) return;
    request.current = new AbortController();
    const { signal } = request.current;
    setResult(null);
    setError('');
    setLoading(true);
    const payload = { revisionId: revision.id, purpose };
    if (purpose === 'question') payload.question = question.trim();
    try {
      const url = '/projects/' + projectId + '/dna/' + revision.version + '/brief';
      const { data } = await api.post(url, payload, { signal, timeout: 10000 });
      if (signal.aborted) return;
      if (data.revisionId !== revision.id || data.version !== revision.version ||
          !['local', 'fallback'].includes(data.mode) || !Array.isArray(data.items) ||
          !data.items.every(item => [item.source, item.label, item.text].every(value => typeof value === 'string'))) {
        throw new Error('Invalid extract response');
      }
      setResult({ purpose, ...data });
    } catch (err) {
      if (signal.aborted) return;
      if ([403, 404].includes(err.status)) {
        setQuestion('');
        setError('This version is no longer available.');
        client.invalidateQueries({ queryKey: ['dna', account, projectId] });
      } else {
        setError(err.status === 429 ? 'Too many requests. Wait a moment and try again.'
          : 'Couldn’t load the extracts. Please try again.');
      }
    } finally {
      if (!signal.aborted) {
        request.current = null;
        setLoading(false);
      }
    }
  }

  return (
    <section className="dna-card" aria-labelledby="extract-title">
      <div className="dna-row">
        <h2 id="extract-title" className="font-semibold">Local extracts</h2>
        <button type="button" disabled={loading} onClick={() => retrieve('brief')}>
          <BookOpen size={16} /> Get project brief
        </button>
      </div>
      <p className="dna-muted mt-2">Search the approved plan for up to eight excerpts of 500 characters each. The plan doesn’t confirm completed work.</p>
      <form className="dna-row mt-4 items-end" autoComplete="off" onSubmit={event => {
        event.preventDefault();
        if (question.trim()) retrieve('question');
      }}>
        <label className="flex-1 basis-52">Search this version
          <input type="search" value={question} required maxLength={240} disabled={loading}
            placeholder="Enter keywords or a question" onChange={event => {
              setQuestion(event.target.value);
              setResult(null);
              setError('');
            }} />
        </label>
        <button className="dna-primary self-end" disabled={loading || !question.trim()}><Search size={16} /> Search</button>
      </form>
      {loading && <p className="dna-muted mt-4" role="status">Finding extracts…</p>}
      {error && <p role="alert">{error}</p>}
      {result && (
        <div className="dna-rule space-y-4" aria-live="polite">
          <h3>{result.purpose === 'brief' ? 'Brief extracts' : 'Search results'}</h3>
          {result.mode === 'fallback' && <p className="dna-muted">Showing the local fallback.</p>}
          {!result.items.length && <p>No matching extracts in this version.</p>}
          {result.items.map(item => (
            <figure key={item.source} className="border-l-2 border-[var(--dna-green)] pl-4">
              <figcaption className="dna-muted">Version {result.version} · {item.label} · {item.source}</figcaption>
              <blockquote className="mt-1 whitespace-pre-wrap">{item.text}</blockquote>
            </figure>
          ))}
        </div>
      )}
    </section>
  );
}
