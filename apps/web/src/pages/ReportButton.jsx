import React, { useEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { FileText, Printer, X } from 'lucide-react';
import { api } from '../services/api.js';
import paper from './report-sheet.css?inline';
import './report-sheet.css';

const titles = { contribution: 'Contribution report', faculty: 'Confidential assessment', progress: 'Project progress' };
const date = iso => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function Sheet({ report: r }) {
  return <article className="tp-paper">
    <header><strong>TeamProof</strong><span>Private · {date(r.generatedAt)}</span></header>
    <h2>{titles[r.kind]}</h2>
    {r.projectTitle && <p><bdi>{r.projectTitle}</bdi></p>}
    {r.kind === 'contribution' && <>
      <h3>{r.domain} · {r.year}</h3>
      <p>{r.confirmation === 'independent' ? 'Independently attested' : 'Member confirmed'}</p>
      <div className="tp-fact"><b>{r.reference} · Evidence review</b><span>{r.status}</span></div>
      <p>One selected contribution from your Passport. The source label is local to this report. Confirmation records a human decision about the work. It carries no institutional grade or public verification.</p>
    </>}
    {r.kind === 'faculty' && <>
      <h3>{r.scope === 'team' ? 'Team assessment' : <bdi>{r.subject}</bdi>} · Final revision {r.revision}</h3>
      <p>Recorded {date(r.recordedAt)} · Human evaluation</p>
      <p><bdi>{r.reason}</bdi></p>
      <div className="tp-fact"><b>Weighted result · {r.total.numerator} ÷ {r.total.denominator}</b><strong>{r.total.value.toFixed(2)} / 10</strong></div>
      {r.criteria.map(row => <section key={row.category}>
        <h3>{row.category} · {row.status === 'na' ? 'Not applicable' : row.score + '/10 · Weight ' + row.weight}</h3>
        <p><bdi>{row.comment}</bdi></p>
        {row.source && <small>{row.source.reference} · Current evidence review · {row.source.status}</small>}
      </section>)}
      <p>Evaluator copy only. No release to students or project leaders.</p>
    </>}
    {r.kind === 'progress' && <>
      <p>Project status · {r.status}</p>
      {['tasks', 'milestones', 'evidence'].map(group => <section key={group}>
        <h3>{group[0].toUpperCase() + group.slice(1)}</h3>
        {Object.entries(r[group]).map(([label, value]) => <div key={label} className="tp-fact">
          <span>{label.replaceAll('_', ' ')}</span><b>{value}</b>
        </div>)}
      </section>)}
      <p>Counts reflect current workspace records. They do not establish individual credit.</p>
    </>}
    <footer>Prepared from authorized records · Private use only</footer>
  </article>;
}

// Print from a separate blank document. No workspace DOM, routing parameters,
// hyperlinks, scripts or identifiers are serialized into the printable frame.
function printSheet(report) {
  const frame = document.createElement('iframe');
  frame.title = 'Private print document';
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals');
  frame.style.cssText = 'position:fixed;width:1px;height:1px;right:0;bottom:0;border:0;opacity:0;pointer-events:none';
  document.body.append(frame);
  try {
    const doc = frame.contentDocument;
    doc.title = 'TeamProof';
    const style = doc.createElement('style');
    style.textContent = paper;
    doc.head.append(style);
    const mount = doc.createElement('main');
    doc.body.append(mount);
    const root = createRoot(mount);
    flushSync(() => root.render(<Sheet report={report} />));
    frame.contentWindow.print();
    root.unmount();
  } finally { frame.remove(); }
}

function Preview({ input, close }) {
  const dialog = useRef(null);
  const active = useRef(null);
  const [view, setView] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const payload = JSON.stringify(input);
  async function check(version) {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setView(null);
    try {
      const { data } = await api.post('/reports', { ...JSON.parse(payload), version },
        { signal: controller.signal, timeout: 12000 });
      if (controller.signal.aborted || document.hidden) return;
      if (data.report?.kind !== input.kind || !/^[a-f0-9]{64}$/.test(data.version) ||
          (version && version !== data.version)) throw new Error();
      if (version) printSheet(data.report);
      setView(data);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err.status === 409 ? 'The records changed. Request a fresh preview.' :
        'Report unavailable. Check access and try again.');
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  useEffect(() => {
    const el = dialog.current;
    el.showModal();
    check();
    const dismiss = () => { if (document.hidden) close(); };
    const timer = setTimeout(close, 90000);
    document.addEventListener('visibilitychange', dismiss);
    window.addEventListener('pagehide', close);
    return () => {
      active.current?.abort();
      clearTimeout(timer);
      el.close();
      document.removeEventListener('visibilitychange', dismiss);
      window.removeEventListener('pagehide', close);
    };
  }, [payload]);
  return createPortal(<dialog ref={dialog} className="tp-preview" aria-label={titles[input.kind]} onCancel={close}>
    <div className="tp-tools">
      <b>Report preview</b>
      <button type="button" onClick={close} aria-label="Close report"><X size={19}/></button>
    </div>
    {busy && <p role="status">Checking your access…</p>}
    {error && <p role="alert">{error} <button type="button" onClick={() => check()}>Retry preview</button></p>}
    {view && <><Sheet report={view.report} />
      <p>Access is checked again before printing. Saved copies cannot be recalled. Disable browser headers and footers when saving.</p>
      <button className="tp-print" type="button" onClick={() => check(view.version)}><Printer size={16}/> Print or save PDF</button></>}
  </dialog>, document.body);
}

export function ReportButton({ input }) {
  const [open, setOpen] = useState(false);
  return <><button className="tp-report" type="button" onClick={() => setOpen(true)}>
    <FileText size={15}/>{titles[input.kind]}</button>
    {open && <Preview key={JSON.stringify(input)} input={input} close={() => setOpen(false)} />}</>;
}
