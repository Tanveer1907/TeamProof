import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { reviewPatch } from '../services/patchReview.js';

export function PatchReview() {
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  function review(event) {
    event.preventDefault();
    const form = event.currentTarget;
    setError('');
    setResult(null);
    try { setResult(reviewPatch(form.querySelector('textarea').value)); }
    catch (err) { setError(err.message); }
    finally { form.reset(); }
  }
  return <details className="rounded-2xl border border-emerald-700/30 p-5 text-sm leading-6">
    <summary className="cursor-pointer font-semibold">Inspect a local patch</summary>
    <p className="my-3">Paste an authorized text diff without secrets. This check runs in this tab and clears the input. It cannot verify origin, correctness or credit.</p>
    <form method="post" onSubmit={review} autoComplete="off">
      <label>Git diff · up to 64 KiB<textarea required rows={5} spellCheck={false}
        className="block w-full bg-transparent border rounded-xl font-mono text-sm p-3 my-2" onChange={() => setResult(null)} /></label>
      <button type="submit" className="py-2 px-4 bg-emerald-800 text-white rounded-xl">Review locally</button>
    </form>
    <div role="status">
      {error && <p>{error}</p>}
      {result && <><h3>Local review prompts</h3>
        <p>{result.categories.join(' · ')}</p>
        <ul className="list-disc pl-5 my-3">{result.questions.map(q => <li key={q}>{q}</li>)}</ul>
        <Link to="/dna" className="underline">Open Project DNA and select this project</Link></>}
    </div>
  </details>;
}
