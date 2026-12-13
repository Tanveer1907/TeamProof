import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api, cancelSessionRequests } from '../services/api.js';

const AuthContext = createContext(undefined);
const refreshKey = 'teamproof:refresh-session';
const logoutKey = 'teamproof:logout-pending';

// The only persisted flag prevents restoring an unrevoked cookie after a failed logout.
function logoutPending() {
  try { return localStorage.getItem(logoutKey) === '1'; }
  catch { return false; }
}

export const AuthProvider = ({ children }) => {
  const client = useQueryClient();
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(logoutPending);
  const current = useRef(null);
  const revision = useRef(0);
  const changing = useRef(false);
  const channel = useRef(null);

  const applyUser = useCallback(next => {
    revision.current++;
    if (!next || next._id !== current.current?._id) {
      cancelSessionRequests();
      client.cancelQueries();
      client.clear();
    }
    current.current = next;
    setUser(next);
    setChecking(Boolean(next && document.hidden));
    setLoading(false);
  }, [client]);

  const refreshUser = useCallback(async () => {
    if (changing.current) return;
    if (logoutPending()) {
      setLogoutFailed(true);
      applyUser(null);
      return;
    }
    const request = ++revision.current;
    if (current.current) setChecking(true);
    try {
      const res = await api.get('/auth/me', { timeout: 10000 });
      if (request !== revision.current) return;
      const next = res.data.user;
      if (current.current?._id === next._id) {
        // Recheck memberships too, even when returning from another window in the same tab.
        const scope = { predicate: ({ queryKey }) =>
          ['passport', 'dna', 'attribution', 'leadership', 'faculty', 'github-fixture', 'workspace', 'assistant', 'user_projects', 'notifications'].includes(queryKey[0]) && queryKey[1] === next._id };
        await client.cancelQueries(scope);
        if (request !== revision.current) return;
        await client.invalidateQueries(scope);
        if (request !== revision.current) return;
      }
      applyUser(next);
    } catch {
      if (request === revision.current) applyUser(null);
    }
  }, [applyUser, client]);

  useEffect(() => {
    const expire = () => applyUser(null);
    const resume = () => {
      if (current.current && !document.hidden) refreshUser();
    };
    const conceal = () => {
      if (current.current) {
        revision.current++;
        // Hide private content before the browser freezes its history snapshot.
        flushSync(() => setChecking(true));
      }
    };
    const onVisibility = () => document.hidden ? conceal() : resume();
    const onChange = () => {
      if (changing.current) return;
      setLogoutFailed(logoutPending());
      refreshUser();
    };
    const onStorage = event => {
      if (event.key === logoutKey || event.key === refreshKey) onChange();
    };
    if (typeof BroadcastChannel !== 'undefined') {
      channel.current = new BroadcastChannel('teamproof:session');
      channel.current.onmessage = onChange;
    }
    window.addEventListener('teamproof:expired', expire);
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', resume);
    window.addEventListener('pagehide', conceal);
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', onVisibility);
    refreshUser();
    return () => {
      revision.current++;
      cancelSessionRequests();
      channel.current?.close();
      window.removeEventListener('teamproof:expired', expire);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', resume);
      window.removeEventListener('pagehide', conceal);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [applyUser, refreshUser]);

  // Password changes and closure already revoke the server session. Clear the
  // initiating tab immediately and ask sibling tabs to revalidate their cookie.
  const notifyChange = () => {
    if (channel.current) return channel.current.postMessage('changed');
    try {
      localStorage.setItem(refreshKey, '1');
      localStorage.removeItem(refreshKey);
    } catch { /* Focus and visibility handlers still recheck access. */ }
  };
  const sessionRevoked = () => {
    applyUser(null);
    notifyChange();
  };

  const markLogout = pending => {
    try {
      if (pending) localStorage.setItem(logoutKey, '1');
      else localStorage.removeItem(logoutKey);
    } catch { /* Storage may be unavailable. The local account still stays cleared. */ }
    channel.current?.postMessage('changed');
  };

  const signIn = async (path, credentials) => {
    if (changing.current) throw new Error('A session change is already in progress.');
    changing.current = true;
    applyUser(null);
    try {
      const res = await api.post(path, credentials);
      applyUser(res.data.user);
      setLogoutFailed(false);
      markLogout(false);
    } finally {
      changing.current = false;
    }
  };

  const login = (email, password) => signIn('/auth/login', { email, password });
  const register = (name, email, password) => signIn('/auth/register', { name, email, password });

  const logout = async () => {
    if (changing.current) return false;
    changing.current = true;
    applyUser(null);
    markLogout(true);
    try {
      await api.post('/auth/logout', {}, { timeout: 10000 });
      markLogout(false);
      setLogoutFailed(false);
      return true;
    } catch (err) {
      if (err.status === 401) {
        markLogout(false);
        setLogoutFailed(false);
        return true;
      }
      setLogoutFailed(true);
      return false;
    } finally {
      changing.current = false;
    }
  };

  const updateProfile = async (name, bio) => {
    const beforeSave = revision.current;
    const res = await api.patch('/auth/profile', { name, bio });
    if (beforeSave !== revision.current) {
      await refreshUser();
      return;
    }
    if (res.data.user._id !== current.current?._id) {
      applyUser(null);
      throw new Error('Your session changed. Please sign in again.');
    }
    applyUser(res.data.user);
    notifyChange();
    await client.invalidateQueries({ queryKey: ['passport', res.data.user._id] });
  };

  return (
    <AuthContext.Provider value={{ user, loading, login, register, logout, logoutFailed, refreshUser, updateProfile, sessionRevoked }}>
      {/* Preserve unsaved forms while verifying the active cookie on return. */}
      {checking && (
        <div role="status" className="min-h-screen grid place-items-center text-sm dark:text-white">
          Checking your session…
        </div>
      )}
      <div hidden={checking}>{children}</div>
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within an AuthProvider');
  return context;
};
