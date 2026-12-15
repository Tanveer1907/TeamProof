import { academic } from '../profile.js';
import React, { useState } from 'react';
import { NavLink, useNavigate, Link } from 'react-router-dom';
import { ShieldCheck, AlertCircle, ArrowRight, Eye, EyeOff } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { PassportMark } from '../components/PassportMark.jsx';
import './auth.css';
import { ThemeToggle } from '../components/ThemeToggle.jsx';

export const LoginPage = () => {
  const { login, logout, logoutFailed } = useAuth();
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      await login(email, password);
      navigate('/dashboard');
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Login failed. Please verify credentials.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="tp-auth">
      <header className="tp-auth-nav">
        <Link to="/"><ShieldCheck size={20} aria-hidden="true" /> Back to Home</Link>
        <ThemeToggle />
      </header>
      <section className="tp-auth-entry" aria-labelledby="account-title">
        <div className="tp-auth-heading">
          <PassportMark />
          <div className="tp-auth-brand"><ShieldCheck size={19} aria-hidden="true" /> Contribution Passport</div>
          <h1 id="account-title">Sign in to TeamProof</h1>
          <p>Open your private Passport and project workspace.</p>
        </div>
        <div className="tp-auth-card">
          {logoutFailed && (
            <div role="alert" className="mb-4 rounded-lg border border-amber-500 p-3 text-sm">
              Sign-out couldn’t be confirmed. Your server session may still be active.
              <button className="block underline font-semibold mt-2" onClick={logout}>Retry sign-out</button>
            </div>
          )}
          {error && (
            <div className="tp-auth-error" role="alert">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <form method="post" className="space-y-4" onSubmit={handleSubmit}>
            <div>
              <label htmlFor="account-email" className="block text-xs font-bold text-[#172B21] dark:text-[#F1F5F3] uppercase tracking-wider mb-1.5">
                University Email Address
              </label>
              <input
                id="account-email" type="email" autoComplete="username" maxLength={254}
                required
                placeholder="student@university.edu"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="tp-auth-field"
              />
            </div>

            <div>
              <div className="flex flex-wrap gap-2 items-center justify-between mb-1.5">
                <label htmlFor="account-password" className="block text-xs font-bold text-[#172B21] dark:text-[#F1F5F3] uppercase tracking-wider">
                  Password
                </label>
                 {academic ? <span className="text-xs">Email recovery temporarily unavailable</span> : <NavLink to="/forgot-password" className="text-xs font-semibold text-[#15966A] dark:text-[#35B982] hover:underline">
                  Forgot password?
                </NavLink>}
              </div>
              <div className="relative">
                <input
                  id="account-password" type={showPassword ? 'text' : 'password'} autoComplete="current-password"
                  required
                  placeholder="Enter your password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="tp-auth-field"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="tp-auth-eye"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading} aria-busy={loading}
              className="tp-auth-submit"
            >
              <span>{loading ? 'Authenticating...' : 'Sign in to Workspace'}</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </form>

          <div className="mt-6 pt-5 border-t border-[#DFE9E1] dark:border-[#30383A] text-center text-xs text-[#52665A] dark:text-[#858F8C]">
            Don't have an account yet?{' '}
            <NavLink to="/register" className="font-bold text-[#15966A] dark:text-[#35B982] hover:underline ml-1">
              Create student account
            </NavLink>
          </div>
        </div>
      </section>
    </main>
  );
};

export default LoginPage;
