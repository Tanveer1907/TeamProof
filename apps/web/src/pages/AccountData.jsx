import React, { useState } from 'react';
import { api } from '../services/api.js';
import { useAuth } from '../context/AuthContext.jsx';

export function AccountData() {
  const { user, sessionRevoked } = useAuth();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const action = event.nativeEvent.submitter?.value;
    if (busy || !['delete','export'].includes(action)) return;
    const password = form.elements.password.value;
    const confirm = form.elements.confirm.value;
    if (action === 'delete' && confirm !== 'DELETE') return setMessage('Enter DELETE to confirm removal.');
    setBusy(true);
    setMessage('');
    try {
      const { data } = await api.post('/account', { action, password, ...(action === 'delete' ? { confirm } : {}) });
      if (action === 'delete') return sessionRevoked();
      if (!form.isConnected || document.hidden || !form.closest('details')?.open ||
          form.closest('[hidden]') || data.profile?.email !== user.email) {
        setMessage('This download was cancelled. Check the current account before retrying.');
        return;
      }
      const file = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = file;
      a.download = 'teamproof-private-profile.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(file), 1000);
      setMessage('Private download requested. Store the file securely.');
    } catch (err) { setMessage(err.message); }
    finally { form.reset(); setBusy(false); }
  }
  return <details onToggle={event => {
    if (!event.currentTarget.open) {
      event.currentTarget.querySelector('form')?.reset();
      setMessage('');
    }
  }} className="mt-5 rounded-2xl border bg-white dark:bg-[#1B2022] p-5 text-sm dark:text-white dark:border-slate-700">
    <summary className="font-bold cursor-pointer">Privacy and account data</summary>
    <p className="my-4">Export your profile and retained recognition totals. This excludes private project records, files and evaluations. Edit profile details above.</p>
    <form method="post" onSubmit={submit} aria-busy={busy}>
      <label>Verify your password<input type="password" name="password" autoComplete="current-password" required maxLength={256}
        className="block rounded-lg border dark:border-slate-600 p-2 my-2 w-full bg-transparent focus-visible:ring-2 focus-visible:ring-emerald-500" /></label>
      <button type="submit" value="export" disabled={busy} className="rounded-lg p-3 bg-emerald-800 text-white">Download private data</button>
      <p className="my-4">After leaving all projects, you can permanently remove your profile and sign-in access. Existing project history, earlier decisions and previously downloaded copies remain. This action cannot be undone.</p>
      <label>Type DELETE to confirm<input type="text" name="confirm" autoComplete="off" maxLength={6}
        className="block rounded-lg border dark:border-slate-600 p-2 my-2 w-full bg-transparent focus-visible:ring-2 focus-visible:ring-emerald-500" /></label>
      <button type="submit" value="delete" disabled={busy} className="rounded-lg p-3 text-white bg-red-800">Delete account</button>
      <p role="status" className="mt-3">{busy ? 'Checking your account…' : message}</p>
    </form>
  </details>;
}
