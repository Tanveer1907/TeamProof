import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft, ArrowRight, AlertCircle, Inbox, FileText, FolderKanban, LockKeyhole,
  Pencil, RefreshCw, ScrollText, Stamp,
} from 'lucide-react';
import { api } from '../services/api.js';
import { useAuth } from '../context/AuthContext.jsx';
import { PassportMark } from '../components/PassportMark.jsx';
import { ReportButton } from './ReportButton.jsx';
import './passport.css';

const roles = { owner: 'Project owner', member: 'Member', faculty_reviewer: 'Faculty reviewer' };
const date = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

// Keep this projection separate from the project-backed history and its review links.
function retainedTotals({ items }) {
  return { items: items.map(({ domain, year, confirmation, count }) => {
    if (!['Software', 'Research', 'Design'].includes(domain) || typeof year !== 'string' ||
        !/^[0-9]{4}$/.test(year) || !['member', 'independent'].includes(confirmation) ||
        !Number.isSafeInteger(count) || count < 1) throw new Error('Invalid recognition summary');
    return { domain, year, confirmation, count };
  }) };
}

function useRead(section = '', after = null, enabled = true) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ['passport', user._id, section, after],
    enabled,
    queryFn: async ({ signal }) => {
      const url = '/passport/me' + (section ? '/' + section : '');
      const res = await api.get(url, { signal, timeout: 10000, params: after ? { after } : {} });
      return section === 'retained' ? retainedTotals(res.data) : res.data;
    },
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
    networkMode: 'always',
  });
}

function ReadState({ query, label, retry }) {
  if (query.isError) {
    return (
      <div className="pp-state" role="alert">
        <AlertCircle size={24} />
        <p>We couldn’t load {label}.</p>
        <button onClick={retry ?? (() => query.refetch())}><RefreshCw size={15} /> Try again</button>
      </div>
    );
  }
  return (
    <div className="pp-state" role="status">
      <span className="pp-skeleton motion-safe:animate-pulse" />
      Loading {label}…
    </div>
  );
}

function History({ section, first, title, icon: Icon, children, empty }) {
  // Going back must authorize page one again, even with a valid cursor.
  const [history, setHistory] = useState(first ? null : []);
  const cursors = history ?? [];
  const query = useRead(section, cursors.at(-1), history !== null);
  const current = history === null ? first : query.data;
  const waiting = history !== null && (!current || query.isFetching || query.isError);
  const heading = section === 'contributions' ? 'passport-official' : 'passport-' + section;
  const move = next => {
    setHistory(next ? [...cursors, next] : cursors.slice(0, -1));
    document.getElementById(heading)?.focus();
  };

  return (
    <section className="pp-panel" aria-labelledby={heading}>
      <h2 id={heading} tabIndex={-1}><Icon size={19} />{title}</h2>
      {waiting ? <ReadState query={query} label={title.toLowerCase()} /> : (
        current.items.length
          ? <ul>{current.items.map(children)}</ul>
          : <div className="pp-blank">
              <p className="pp-empty">{empty}</p>
              {section === 'contributions' && <Link to="/contributions">Review contributions <ArrowRight size={15} /></Link>}
            </div>
      )}
      {(cursors.length > 0 || current?.next) && (
        <nav aria-label={title + ' pages'} className="pp-pager">
          <button disabled={!cursors.length} onClick={() => move(null)} aria-label={'Previous ' + section}>
            <ArrowLeft size={15} /> Back
          </button>
          <span aria-live="polite">Page {cursors.length + 1}</span>
          <button disabled={waiting || !current?.next} onClick={() => move(current.next)} aria-label={'Next ' + section}>
            Next <ArrowRight size={15} />
          </button>
        </nav>
      )}
    </section>
  );
}

function ReviewLink({ item }) {
  const { user } = useAuth();
  const client = useQueryClient();
  // The URL carries an opaque tab-local handle. Only the signed-in cache knows its target.
  const [handle] = useState(() => '#review-' + crypto.randomUUID());
  const remember = () => client.setQueryData(['review-target', user._id, handle], {
    projectId: item.projectId, evidenceId: item.evidenceId,
  });
  return (
    <Link className="pp-review" to={'/contributions' + handle} onClick={remember}>
      {item.confirmation === 'pending' ? 'Review attribution' : 'Review sharing'} <ArrowRight size={15} />
    </Link>
  );
}

function recognition(item) {
  return (
    <li className="pp-row pp-recognition" key={item.evidenceId}>
      <div className="pp-details">
        <p className="pp-meta"><span>{item.projectTitle}</span><time dateTime={item.workDate}>{item.workDate}</time></p>
        <h3>{item.title}</h3>
        <p className="pp-role">{item.role}</p>
        <p>{item.description}</p>
        <p className="pp-source">
          {item.evidenceIdStr} · DNA v{item.dnaVersion} · {item.requirementId ?? 'Unplanned work'} · Event #{item.sequence}
        </p>
        {item.confirmation === 'pending'
          ? <ReviewLink item={item} />
          : <span className="pp-confirmed">{item.confirmation === 'member' ? 'Member confirmed' : 'Independently attested'}</span>}
        {item.confirmation !== 'pending' && (
          <div className="pp-actions">
            {item.confirmation === 'member' && <ReviewLink item={item} />}
            <ReportButton input={{ kind: 'contribution', projectId: item.projectId, evidenceId: item.evidenceId, sequence: item.sequence }} />
          </div>
        )}
      </div>
    </li>
  );
}

function RetainedRecognition({ query, refresh }) {
  return (
    <section className="pp-panel pp-retained" aria-labelledby="passport-retained">
      <div className="pp-retained-heading">
        <h2 id="passport-retained" tabIndex={-1}><LockKeyhole size={18} />Retained recognition</h2>
        <button type="button" onClick={refresh} disabled={query.isFetching}>
          <RefreshCw size={15} /> Refresh Passport
        </button>
      </div>
      <p className="pp-retained-help">
        After you leave a project, only you can see these totals. Both participants must have allowed private recognition for the same version.
      </p>
      {query.isError || !query.data || query.isFetching ? (
        <ReadState query={query} label="retained recognition" retry={refresh} />
      ) : !query.data.items.length ? (
        <p className="pp-empty">No retained recognition yet.</p>
      ) : (
        <ul>
          {query.data.items.map(({ year, domain, confirmation, count }) => (
            <li key={[year, domain, confirmation].join('-')} className="pp-row">
              <div className="pp-details">
                <h3><time dateTime={year}>{year}</time><span>{domain}</span></h3>
                <p>{confirmation === 'member' ? 'Member confirmed' : 'Independently attested'}</p>
              </div>
              <p className="pp-retained-count">
                <strong>{count}</strong> {count === 1 ? 'contribution' : 'contributions'}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function submission(item) {
  return (
    <li className="pp-row" key={item.evidenceId}>
      <span className="pp-file"><FileText size={18} /></span>
      <div className="pp-details">
        <p className="pp-meta">
          <span>{item.evidenceIdStr}</span>
          {item.submittedAt && <time dateTime={item.submittedAt}>{date.format(new Date(item.submittedAt))}</time>}
        </p>
        <h3>{item.title}</h3>
        <p>{item.projectTitle}</p>
        <details className="text-xs mt-2 text-[var(--muted)]">
          <summary className="cursor-pointer w-fit">Source details</summary>
          <p>Evidence ID <code>{item.evidenceId}</code></p>
        </details>
      </div>
      <span className="pp-status" data-state={item.reviewStatus}>{item.reviewStatus}</span>
    </li>
  );
}

function membership(item) {
  return (
    <li key={item.projectId} className="pp-row">
      <div className="pp-details">
        <h3>{item.title}</h3>
        <p>{roles[item.role]}</p>
      </div>
      <span className="pp-project-state" data-state={item.status}>{item.status}</span>
    </li>
  );
}

export function PassportPage() {
  const { user } = useAuth();
  const client = useQueryClient();
  const query = useRead();
  const retained = useRead('retained');
  // Membership can change in either direction. Retry active records and totals together.
  const refresh = () => client.invalidateQueries({ queryKey: ['passport', user._id] });
  if (query.isError || !query.data || query.isFetching) {
    return <div className="passport pp-panel"><ReadState query={query} label="your Passport" retry={refresh} /></div>;
  }
  const { profile, projects, legacyEvidence, officialContributions } = query.data;
  return (
    <article className="passport" aria-labelledby="passport-heading">
      <div className="pp-title">
        <h1 id="passport-heading">Contribution Passport</h1>
        <span><LockKeyhole size={13} /> Private</span>
      </div>
      <header className="pp-cover">
        <PassportMark />
        <div className="pp-identity">
          <div className="pp-avatar">{profile.avatar || <ScrollText size={30} />}</div>
          <div className="pp-person">
            <h2>{profile.name}</h2>
            {profile.bio && <p>{profile.bio}</p>}
            <Link to="/profile"><Pencil size={13} /> {profile.bio ? 'Edit profile' : 'Add a bio'}</Link>
          </div>
        </div>
        <dl className="pp-stats">
          {[
            ['Confirmed', officialContributions],
            ['Submissions', legacyEvidence],
            ['Memberships', projects],
          ].map(([label, result]) => (
            <div key={label}>
              <dt>{result.items.length === 1 && !result.next && label.endsWith('s') ? label.slice(0, -1) : label}</dt>
              <dd>{result.items.length}{result.next && <span aria-label="or more">+</span>}</dd>
            </div>
          ))}
        </dl>
      </header>
      <nav aria-label="Passport sections" className="pp-jump">
        <a href="#passport-official">Official contributions</a>
        <a href="#passport-retained">Retained recognition</a>
        <a href="#passport-requests">Confirmation requests</a>
        <a href="#passport-evidence">Evidence</a>
        <a href="#passport-projects">Memberships</a>
      </nav>
      <div className="pp-grid">
        <div className="pp-side">
          <History section="contributions" title="Official contributions" icon={Stamp} first={officialContributions}
            empty="No confirmed contributions yet in your current memberships. Recognition from former projects appears separately.">
            {recognition}
          </History>
          <div>
            <History section="evidence" title="Evidence history" icon={ScrollText} first={legacyEvidence}
              empty="Your submissions will appear here with their project and review status.">
              {submission}
            </History>
            <p className="pp-note">Reviews apply to individual evidence submissions. Only projects where you’re still a member appear here.</p>
          </div>
        </div>
        <div className="pp-side">
          <History section="requests" title="Confirmation requests" icon={Inbox}
            empty="You have no attributions waiting for your response.">
            {recognition}
          </History>
          <History section="projects" title="Project memberships" icon={FolderKanban} first={projects}
            empty="You have no active memberships. Join or create a project to get started.">
            {membership}
          </History>
          <RetainedRecognition query={retained} refresh={refresh} />
        </div>
      </div>
    </article>
  );
}
