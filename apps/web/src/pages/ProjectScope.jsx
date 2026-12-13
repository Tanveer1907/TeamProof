import React from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';
import { usePinnedProject } from './useProjectSelection.js';
import './workspace.css';

export const workspaceQuery = { retry: false, gcTime: 0, networkMode: 'always', refetchOnWindowFocus: false };

export function ProjectScope({ children, actions }) {
  const { user } = useAuth();
  const list = useQuery({
    ...workspaceQuery, queryKey: ['workspace', user._id, 'list'],
    queryFn: async ({ signal }) => {
      const { data } = await api.get('/projects', { signal, timeout: 10000 });
      return data.projects.map(({ _id, title, description, status }) => ({ _id, title, description, status }));
    },
  });
  const [current, select] = usePinnedProject(list.data);
  if (list.isError) return <div role="alert" className="ws-bar">
    Couldn’t check current project access. <button onClick={() => list.refetch()}>Retry</button>
  </div>;
  if (!list.data) return <p role="status">Checking projects…</p>;
  return <>
    <div className="ws-bar">
      {list.data.length ? <label>Selected project
        <select value={current?._id ?? ''} disabled={list.isFetching} onChange={e => select(e.target.value)}>
          {!current && <option value="" disabled>Choose another project</option>}
          {list.data.map(p => <option key={p._id} value={p._id}>
            {p.title}{list.data.some(other => other.title === p.title && other._id !== p._id) ? ' · ' + p._id.slice(-6) : ''}
          </option>)}
        </select>
      </label> : <p>You have no active memberships.</p>}
      {actions ? actions(select) : <Link to="/workspace">Projects &amp; team</Link>}
    </div>
    {current ? <React.Fragment key={current._id}>{children(current)}</React.Fragment>
      : list.data.length > 0 && <p role="status">Your previous project is unavailable. Choose another project.</p>}
  </>;
}
