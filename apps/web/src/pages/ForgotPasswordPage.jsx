import { academic } from '../profile.js';
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, KeyRound, ShieldCheck } from 'lucide-react';
import './auth.css';
import { ThemeToggle } from '../components/ThemeToggle.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../services/api.js';

const input = 'mt-2 block w-full rounded-xl bg-transparent border border-[#A8BDB1] dark:border-[#586863] py-3 px-4 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600';
const accent = 'text-[#0B7652] dark:text-[#57D7A1]';

export function ForgotPasswordPage() {
  const { user, refreshUser } = useAuth();
  const [step, setStep] = useState('request');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  if (academic) return <main className="p-8"><h1>Email recovery is temporarily unavailable.</h1>
    <Link className="underline" to="/login">Return to sign in</Link></main>;

  function showStep(next) {
    setStep(next);
    setError('');
  }

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    setError('');
    setBusy(true);
    try {
      if (step === 'request') {
        await api.post('/auth/forgot-password', { email: fields.get('email') }, { timeout: 12000 });
        showStep('reset');
      } else {
        if (fields.get('confirm') !== fields.get('password')) return setError('Passwords must match.');
        await api.post('/auth/reset-password', {
          token: fields.get('code').trim(), newPassword: fields.get('password'),
        }, { timeout: 12000 });
        showStep('done');
        if (typeof BroadcastChannel !== 'undefined') {
          const channel = new BroadcastChannel('teamproof:session');
          channel.postMessage('changed');
          channel.close();
        }
        if (user) await refreshUser();
      }
    } catch (err) {
      setError(err.status ? err.message : 'Could not reach TeamProof. Please try again.');
    } finally { setBusy(false); }
  }

  return (
    <main className="tp-auth tp-recover min-h-screen bg-[#F7FAF8] dark:bg-[#111416] text-[#172B21] dark:text-[#F1F5F3] p-5 sm:p-8 flex flex-col">
      <header className="mx-auto max-w-6xl w-full flex items-center justify-between">
        <Link to="/" className="flex items-center gap-2 font-bold"><ShieldCheck className={accent} />TeamProof</Link>
        <ThemeToggle />
      </header>
      <section className="m-auto w-full max-w-md py-8">
        <div className="tp-auth-card bg-white dark:bg-[#1B2022] rounded-3xl border border-[#DFE9E1] dark:border-[#30383A] p-6 sm:p-9 shadow-sm">
          <div className={'flex items-center gap-2 text-sm font-semibold ' + accent}>
            {step === 'done' ? <CheckCircle2 size={18} /> : <KeyRound size={18} />} Account recovery
          </div>
          <h1 className="mt-3 mb-4 text-2xl font-bold tracking-tight" aria-live="polite">
            {step === 'done' ? 'Password updated' : step === 'request' ? 'Reset your password' : 'Choose a new password'}
          </h1>
          {step === 'done' ? <p>Sign in again with your new password on each device.</p> : (
            <form key={step} method="post" onSubmit={submit} className="space-y-5 text-sm">
              <p className="text-[#52665A] dark:text-[#B8C7BF] leading-relaxed">
                {step === 'request'
                  ? 'Enter your account email to request a recovery code.'
                  : 'If the account exists, use the latest recovery code sent to you. It expires after 15 minutes. Resetting signs you out on all devices.'}
              </p>
              {step === 'request' ? (
                <label className="block font-medium">Email address
                  <input className={input} type="email" name="email" autoComplete="email" maxLength={254} required />
                </label>
              ) : (
                <>
                  <label className="block font-medium">Recovery code
                    <input className={input} name="code" type="password" autoComplete="one-time-code" required />
                  </label>
                  <label className="block font-medium">New password
                    <input className={input} type="password" name="password" autoComplete="new-password" placeholder="At least 15 characters" minLength={15} maxLength={256} required />
                  </label>
                  <label className="block font-medium">Confirm new password
                    <input className={input} type="password" name="confirm" autoComplete="new-password" minLength={15} maxLength={256} required />
                  </label>
                </>
              )}
              {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
              <button className="tp-auth-submit" disabled={busy} aria-busy={busy}>
                {busy ? 'Please wait…' : step === 'request' ? 'Request recovery code' : 'Reset password'}
              </button>
              <button type="button" disabled={busy} onClick={() => showStep(step === 'request' ? 'reset' : 'request')}
                className={'block mx-auto font-semibold ' + accent}>
                {step === 'request' ? 'I already have a code' : 'Request another code'}
              </button>
            </form>
          )}
          <Link to="/login" className={'mt-6 border-t border-[#DFE9E1] dark:border-[#30383A] pt-5 text-sm font-semibold flex items-center gap-2 ' + accent}>
            <ArrowLeft size={16} /> Back to login
          </Link>
        </div>
      </section>
    </main>
  );
}

export default ForgotPasswordPage;
