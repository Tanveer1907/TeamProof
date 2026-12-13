import React, { useState } from 'react';
import { NavLink, Link } from 'react-router-dom';
import {
  ShieldCheck, CheckCircle2, FileCheck2, GraduationCap, Sparkles, ArrowRight, Layers, Users,
  HelpCircle, X, PenTool, Microscope, Code2, BookUser, LockKeyhole, GitBranch,
} from 'lucide-react';
import { PassportMark } from '../components/PassportMark.jsx';
import './landing.css';
import { ThemeToggle } from '../components/ThemeToggle.jsx';

const cases = [
  { domain: 'Software', icon: Code2, title: 'Keyboard navigation', evidence: 'Focus order test log', role: 'Frontend developer', field: 'R-01' },
  { domain: 'Research', icon: Microscope, title: 'Transit access study', evidence: 'Interview coding notes', role: 'Research analyst', field: 'R-02' },
  { domain: 'Design', icon: PenTool, title: 'Wayfinding prototype', evidence: 'Usability walkthrough', role: 'Product designer', field: 'R-03' },
];

// Illustrative records stay separate from the authenticated Passport and never make API calls.
function PassportStory() {
  const [example, choose] = useState(cases[0]);
  const Icon = example.icon;
  return (
    <div className="story">
      <div className="story-cover" aria-live="polite" aria-atomic="false">
        <PassportMark />
        <div className="story-top"><ShieldCheck size={20} /> Contribution Passport</div>
        <div className="story-id"><span>AM</span><div><strong>Aarav Mehta</strong><small>CampusConnect</small></div></div>
        <div className="story-slip" key={example.domain}>
          <div className="story-entry"><Icon /><div><strong>{example.title}</strong><small>{example.role}</small></div></div>
          <div className="story-paper"><FileCheck2 size={15} /> {example.evidence} <em>DNA · {example.field}</em></div>
          <div className="story-stamp"><CheckCircle2 size={16} /> Member confirmed</div>
        </div>
      </div>
      <div className="story-picker" role="group" aria-label="Example Passport domain">
        {cases.map(item => <button key={item.domain} aria-pressed={example === item} onClick={() => choose(item)}>{item.domain}</button>)}
      </div>
      <p>Interactive example · Synthetic data</p>
    </div>
  );
}

const steps = [
  [Layers, 'Set the scope', 'Agree on requirements and responsibilities. The project leader approves a version of Project DNA.'],
  [FileCheck2, 'Submit evidence', 'Connect a task to a test log, notebook revision or prototype. A reviewer can request changes.'],
  [Sparkles, 'Ask a question', 'Find a cited requirement or use a draft review question to check what your evidence supports.'],
  [Users, 'Confirm the work', 'Your leader records your role. Confirm or request a correction. Leaders need an independent reviewer for their own work.'],
  [BookUser, 'Build your Passport', 'See your confirmed work across projects. Request permission to share a selected entry with an assigned evaluator.'],
];

function Workflow() {
  const [current, select] = useState(0);
  const [Icon, title, detail] = steps[current];
  return (
    <section id="workflow" className="tp-flow tp-reveal">
      <div>
        <p className="tp-kicker">The TeamProof workflow</p>
        <h2>From project brief<br />to personal record.</h2>
        <div className="tp-steps" role="group" aria-label="Workflow stages">
          {steps.map(([, name], i) => (
            <button key={name} onClick={() => select(i)} aria-pressed={current === i} aria-controls="tp-stage">
              <span>0{i + 1}</span>{name}<ArrowRight size={17} />
            </button>
          ))}
        </div>
      </div>
      <div id="tp-stage" className="tp-stage" aria-live="polite" aria-atomic="false">
        <PassportMark />
        <div key={title}>
          <Icon size={30} />
          <p className="tp-kicker">Step {current + 1} of {steps.length}</p>
          <h3>{title}</h3><p>{detail}</p>
        </div>
        <button onClick={() => select((current + 1) % steps.length)}>
          {current + 1 === steps.length ? 'Back to the start' : 'Next step'} <ArrowRight size={16} />
        </button>
      </div>
    </section>
  );
}

export const LandingPage = () => {
  const faq = React.useRef(null);
  React.useEffect(() => {
    if (!('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver(entries => entries.forEach(({ target, isIntersecting }) => {
      if (!isIntersecting) return;
      target.classList.add('tp-arrive');
      observer.unobserve(target);
    }));
    document.querySelectorAll('.tp-reveal').forEach(target => observer.observe(target));
    return () => observer.disconnect();
  }, []);
  const [activeNav, setActiveNav] = useState('Home');

  const scrollToSection = (id, name) => {
    setActiveNav(name);
    if (id === 'home') {
      window.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
      return;
    }
    const element = document.getElementById(id);
    if (element) {
      element.tabIndex = -1;
      element.focus({ preventScroll: true });
      element.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    }
  };

  return (
    <div className="tp-home min-h-screen bg-[#F7FAF8] dark:bg-[#111416] text-[#172B21] dark:text-[#F1F5F3] transition-colors duration-200 font-sans pt-20">
      {/* 1. NAVBAR - Fixed permanently at top */}
      <nav className="h-20 bg-white/95 dark:bg-[#1B2022]/95 backdrop-blur-md border-b border-[#DFE9E1] dark:border-[#30383A] px-6 lg:px-12 flex items-center justify-between fixed top-0 left-0 right-0 z-50 transition-colors shadow-xs">
        {/* Brand Logo */}
        <Link to="/" className="flex items-center gap-3 group">
          <div className="w-10 h-10 rounded-xl bg-[#15966A] dark:bg-[#35B982] flex items-center justify-center text-white shadow-md group-hover:scale-105 transition-transform">
            <ShieldCheck className="w-6 h-6 text-white" />
          </div>
          <div>
            <span className="font-bold text-xl text-[#172B21] dark:text-[#F1F5F3] tracking-tight block leading-tight">
              TeamProof
            </span>
            <span className="text-[10px] font-bold text-[#52665A] dark:text-[#858F8C] tracking-widest uppercase block">
              ACADEMIC ASSESSMENT
            </span>
          </div>
        </Link>

        {/* Center Nav Links */}
        <div className="hidden xl:flex items-center gap-1.5 bg-[#EAF6EE] dark:bg-[#22292B] p-1.5 rounded-full border border-[#DFE9E1] dark:border-[#30383A]">
          {[
            { name: 'Home', id: 'home' },
            { name: 'Features', id: 'features' },
            { name: 'Workflow', id: 'workflow' },
            { name: 'Why TeamProof', id: 'why-teamproof' },
            { name: 'FAQ', id: 'faq' },
          ].map((item) => (
            <button
              key={item.name}
              onClick={() => {
                if (item.id === 'faq') {
                  faq.current.showModal();
                } else {
                  scrollToSection(item.id, item.name);
                }
              }}
              className={`px-4 py-1.5 rounded-full text-xs font-semibold transition-all ${
                activeNav === item.name
                  ? 'bg-[#087254] dark:bg-[#087254] text-white shadow-sm'
                  : 'text-[#52665A] dark:text-[#A5AFAB] hover:text-[#15966A] dark:hover:text-[#35B982]'
              }`}
            >
              {item.name}
            </button>
          ))}
        </div>

        {/* Right Actions: Theme Toggle + Sign In + Get Started */}
        <div className="flex items-center gap-3 sm:gap-5">
          <ThemeToggle />

          <div className="w-px h-5 bg-[#DFE9E1] dark:bg-[#30383A] hidden sm:block"></div>

          <NavLink
            to="/login"
            className="text-xs font-semibold text-[#52665A] dark:text-[#A5AFAB] hover:text-[#15966A] dark:hover:text-[#35B982] transition px-2 py-1.5"
          >
            Sign In
          </NavLink>

          <NavLink
            to="/register"
            className="hidden sm:inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#087254] hover:bg-[#075943] text-white text-xs font-bold shadow-md hover:shadow-lg transition transform hover:-translate-y-0.5"
          >
            <span>Get Started</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </NavLink>
        </div>
      </nav>

      <main>
        <section id="home" className="tp-hero">
          <div className="tp-hero-grid">
            <div className="tp-intro">
              <p className="tp-kicker"><BookUser size={16} /> Your contribution passport</p>
              <h1>Team project.<br /><em>Your proof.</em></h1>
              <p>Show what you built, researched or designed. Keep your evidence, your role and your team’s confirmation together in one private Passport.</p>
              <div className="tp-cta">
                <Link to="/register">Get started <ArrowRight size={18} /></Link>
                <button onClick={() => scrollToSection('workflow', 'Workflow')}>See how it works</button>
              </div>
            </div>
            <PassportStory />
          </div>
        </section>
        <section id="features" className="tp-features tp-reveal" aria-label="Features">
          {[
            [GitBranch, 'Project DNA', 'Trace a contribution to the exact requirement your team approved.'],
            [FileCheck2, 'Evidence history', 'Keep the original review status alongside each submission.'],
            [GraduationCap, 'Human assessment', 'Evaluators choose the criteria, weights and scores.'],
            [LockKeyhole, 'Private by default', 'Share one entry with project approval. Withdraw access at any time.'],
          ].map(([Icon, title, description]) => (
            <article key={title}><Icon size={22} /><h2>{title}</h2><p>{description}</p></article>
          ))}
        </section>
        <Workflow />
        <section id="why-teamproof" className="tp-why tp-reveal">
          <div><p className="tp-kicker">Why TeamProof</p><h2>What counts as evidence?</h2></div>
          {[
            [Code2, 'Software', 'A failing test, the change that fixes it and the passing result. A commit count alone says little about the work.'],
            [Microscope, 'Research', 'A dated methodology change, a notebook revision and a note about what the results cannot establish.'],
            [PenTool, 'Design', 'A prototype, the feedback that shaped it and a record of what changed in the next iteration.'],
          ].map(([Icon, title, text]) => (
            <article key={title}><Icon size={23} /><h3>{title}</h3><p>{text}</p></article>
          ))}
        </section>
      </main>
      {/* 6. FINAL CALL TO ACTION (CTA) BANNER */}
      <section className="py-16 px-6 lg:px-12 max-w-7xl mx-auto">
        <div className="rounded-3xl bg-gradient-to-r from-[#15966A] via-[#117A55] to-[#0D6848] text-white p-8 sm:p-14 shadow-2xl flex flex-col md:flex-row items-center justify-between gap-8 text-center md:text-left relative overflow-hidden">
          <div className="absolute top-0 right-0 -mt-10 -mr-10 w-64 h-64 bg-white/10 rounded-full blur-2xl pointer-events-none"></div>

          <div className="space-y-2 max-w-2xl relative z-10">
            <h2 className="text-2xl sm:text-4xl font-extrabold tracking-tight">
              Start your Contribution Passport.
            </h2>
            <p className="text-sm sm:text-base text-[#D8F0E3]">
              Create a profile, then connect your first project.
            </p>
          </div>

          <NavLink
            to="/register"
            className="px-6 py-3.5 rounded-xl bg-white text-[#15966A] hover:bg-[#F2F8F4] text-xs sm:text-sm font-bold shadow-lg hover:shadow-xl transition transform hover:scale-105 shrink-0 inline-flex items-center gap-2 relative z-10"
          >
            <span>Create account</span>
            <ArrowRight className="w-4 h-4" />
          </NavLink>
        </div>
      </section>

      {/* 7. FOOTER */}
      <footer className="bg-white dark:bg-[#1B2022] border-t border-[#DFE9E1] dark:border-[#30383A] py-10 px-6 lg:px-12 transition-colors">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-6">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-[#15966A] dark:bg-[#35B982] flex items-center justify-center text-white shadow-sm">
              <ShieldCheck className="w-5 h-5 text-white" />
            </div>
            <div>
              <span className="font-bold text-base text-[#172B21] dark:text-[#F1F5F3] tracking-tight block leading-tight">
                TeamProof
              </span>
              <span className="text-[9px] font-bold text-[#52665A] dark:text-[#858F8C] tracking-widest uppercase block">
                ACADEMIC ASSESSMENT
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-6 text-xs font-semibold text-[#52665A] dark:text-[#A5AFAB]">
            <button onClick={() => scrollToSection('home', 'Home')} className="hover:text-[#15966A] dark:hover:text-[#35B982] transition">
              Home
            </button>
            <button onClick={() => scrollToSection('features', 'Features')} className="hover:text-[#15966A] dark:hover:text-[#35B982] transition">
              Features
            </button>
            <button onClick={() => scrollToSection('workflow', 'Workflow')} className="hover:text-[#15966A] dark:hover:text-[#35B982] transition">
              Workflow
            </button>
            <button onClick={() => scrollToSection('why-teamproof', 'Why TeamProof')} className="hover:text-[#15966A] dark:hover:text-[#35B982] transition">
              Why TeamProof
            </button>
            <button onClick={() => faq.current.showModal()} className="hover:text-[#15966A] dark:hover:text-[#35B982] transition">
              FAQ
            </button>
          </div>

          <div className="text-xs text-[#84948A] dark:text-[#858F8C] text-center sm:text-right">
            © 2026 TeamProof. All rights reserved.
          </div>
        </div>
      </footer>

      {/* FAQ MODAL */}
      <dialog ref={faq} aria-label="Frequently Asked Questions" className="tp-faq">
          <div className="bg-white dark:bg-[#1B2022] rounded-2xl max-w-xl w-full p-6 shadow-2xl border border-[#DFE9E1] dark:border-[#30383A] max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-4 border-b border-[#DFE9E1] dark:border-[#30383A]">
              <div className="flex items-center gap-2">
                <HelpCircle className="w-5 h-5 text-[#15966A] dark:text-[#35B982]" />
                <h3 className="font-bold text-base text-[#172B21] dark:text-[#F1F5F3]">
                  Frequently Asked Questions
                </h3>
              </div>
              <button
                aria-label="Close FAQ" onClick={() => faq.current.close()}
                className="text-[#84948A] hover:text-[#172B21] dark:text-[#858F8C] dark:hover:text-[#F1F5F3] p-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="mt-4 space-y-4 text-left text-xs">
              <div className="p-3.5 rounded-xl bg-[#F7FAF8] dark:bg-[#111416] border border-[#DFE9E1] dark:border-[#30383A]">
                <h4 className="font-bold text-sm text-[#172B21] dark:text-[#F1F5F3] mb-1">
                  Does TeamProof automatically compute student grades?
                </h4>
                <p className="text-[#52665A] dark:text-[#858F8C] leading-relaxed">
                  Evaluators enter their own scores. TeamProof calculates the weighted average once all applicable categories have been assessed.
                </p>
              </div>

              <div className="p-3.5 rounded-xl bg-[#F7FAF8] dark:bg-[#111416] border border-[#DFE9E1] dark:border-[#30383A]">
                <h4 className="font-bold text-sm text-[#172B21] dark:text-[#F1F5F3] mb-1">
                  Can a student verify their own submitted evidence?
                </h4>
                <p className="text-[#52665A] dark:text-[#858F8C] leading-relaxed">
                  No. Academic integrity rules strictly prevent self-verification. Only designated teammates or faculty reviewers can mark evidence as Verified or request changes.
                </p>
              </div>

              <div className="p-3.5 rounded-xl bg-[#F7FAF8] dark:bg-[#111416] border border-[#DFE9E1] dark:border-[#30383A]">
                <h4 className="font-bold text-sm text-[#172B21] dark:text-[#F1F5F3] mb-1">
                  What types of contributions can be submitted?
                </h4>
                <p className="text-[#52665A] dark:text-[#858F8C] leading-relaxed">
                  You can document code, tests, research notes or design revisions. Your project leader records your role separately from the evidence review.
                </p>
              </div>

              <div className="p-3.5 rounded-xl bg-[#F7FAF8] dark:bg-[#111416] border border-[#DFE9E1] dark:border-[#30383A]">
                <h4 className="font-bold text-sm text-[#172B21] dark:text-[#F1F5F3] mb-1">
                  How does the Dark Mode setting work?
                </h4>
                <p className="text-[#52665A] dark:text-[#858F8C] leading-relaxed">
                  Your theme preference set on the home page toggle is saved in your browser and automatically carries across the Sign In, Register, and Dashboard workspaces.
                </p>
              </div>
            </div>

            <div className="mt-6 pt-4 border-t border-[#DFE9E1] dark:border-[#30383A] flex justify-end">
              <button
                onClick={() => faq.current.close()}
                className="px-4 py-2 rounded-lg bg-[#15966A] hover:bg-[#117A55] dark:bg-[#35B982] dark:hover:bg-[#4AC993] text-white text-xs font-semibold"
              >
                Close
              </button>
            </div>
          </div>
      </dialog>
    </div>
  );
};

export default LandingPage;
