import React, { useState } from 'react';
import { NavLink, useNavigate, Link } from 'react-router-dom';
import { ShieldCheck, AlertCircle, ArrowRight, Eye, EyeOff } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { PassportMark } from '../components/PassportMark.jsx';
import './auth.css';
import { ThemeToggle } from '../components/ThemeToggle.jsx';

export const RegisterPage = () => {
  const { register } = useAuth();
  const navigate = useNavigate();

  const [name, setName] = useState('');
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
      await register(name, email, password);
      navigate('/dashboard');
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Registration failed');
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
          <h1 id="account-title">Register for TeamProof</h1>
          <p>Start your private Passport and join a project.</p>
        </div>
        <div className="tp-auth-card">
          {error && (
            <div className="tp-auth-error" role="alert">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <form method="post" onSubmit={handleSubmit} className="space-y-3.5">
            <div>
              <label htmlFor="account-name" className="block text-xs font-bold text-[#172B21] dark:text-[#F1F5F3] uppercase tracking-wider mb-1">
                Full Name *
              </label>
              <input
                id="account-name" type="text" autoComplete="name" maxLength={50}
                required
                placeholder="e.g. Aarav Mehta"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="tp-auth-field"
              />
            </div>

            <div>
              <label htmlFor="account-email" className="block text-xs font-bold text-[#172B21] dark:text-[#F1F5F3] uppercase tracking-wider mb-1">
                University Email Address *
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
              <label htmlFor="account-password" className="block text-xs font-bold text-[#172B21] dark:text-[#F1F5F3] uppercase tracking-wider mb-1">
                Password * (Min. 15 characters)
              </label>
              <div className="relative">
                <input
                  id="account-password" type={showPassword ? 'text' : 'password'}
                  required
                  placeholder="At least 15 characters"
                  autoComplete="new-password" minLength={15} maxLength={256}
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

            <div className="p-3 bg-[#F2F8F4] dark:bg-[#22292B] rounded-xl border border-[#DFE9E1] dark:border-[#30383A] text-xs text-[#52665A] dark:text-[#858F8C]">
              New accounts start as <strong>students</strong>. Faculty access requires separate authorization.
            </div>

            <button
              type="submit"
              disabled={loading} aria-busy={loading}
              className="tp-auth-submit"
            >
              <span>{loading ? 'Creating Account...' : 'Register Account'}</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </form>

          <div className="mt-5 pt-4 border-t border-[#DFE9E1] dark:border-[#30383A] text-center text-xs text-[#52665A] dark:text-[#858F8C]">
            Already have an account?{' '}
            <NavLink to="/login" className="font-bold text-[#15966A] dark:text-[#35B982] hover:underline ml-1">
              Sign in
            </NavLink>
          </div>
        </div>
      </section>
    </main>
  );
};

export default RegisterPage;
