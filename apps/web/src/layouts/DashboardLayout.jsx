import React, { useCallback, useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useNavigate, useLocation, Link } from 'react-router-dom';
import {
  LayoutDashboard,
  Sparkles,
  Folders,
  BookUser,
  Dna,
  Handshake,
  Users,
  KanbanSquare,
  FileCheck2,
  GitBranch,
  GraduationCap,
  LogOut,
  Plus,
  Bell,
  Menu,
  X,
  ChevronRight,
  ShieldCheck,
  FolderPlus,
} from 'lucide-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useProjectSelection } from '../pages/useProjectSelection.js';
import { useAuth } from '../context/AuthContext.jsx';
import { ThemeToggle } from '../components/ThemeToggle.jsx';
import { NotificationPanel } from '../components/NotificationPanel.jsx';
import { api } from '../services/api.js';

export const DashboardLayout = () => {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const personal = ['/passport', '/profile'].includes(location.pathname);
  const initials = /^[a-z]{1,2}$/i.test(user.avatar || '') ? user.avatar : '•';
  const useDefaultProject = !personal && !['/dna', '/contributions', '/leadership', '/github', '/workspace', '/assistant', '/faculty'].includes(location.pathname);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const toggle = useRef(null);
  const drawer = useRef(null);
  const closeMenu = () => {
    setMobileMenuOpen(false);
    requestAnimationFrame(() => toggle.current?.focus());
  };
  useEffect(() => {
    if (!mobileMenuOpen) return;
    drawer.current?.querySelector('button')?.focus();
    const wide = window.matchMedia('(min-width: 1024px)');
    const resize = () => { if (wide.matches) setMobileMenuOpen(false); };
    wide.addEventListener('change', resize);
    return () => wide.removeEventListener('change', resize);
  }, [mobileMenuOpen]);
  const bell = useRef(null);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [noticeVersion, setNoticeVersion] = useState(0);
  const reloadNotices = useCallback(() => setNoticeVersion(version => version + 1), []);

  // Recheck access after switching tabs, including when the panel stayed open.
  useEffect(() => {
    window.addEventListener('focus', reloadNotices);
    window.addEventListener('pageshow', reloadNotices);
    document.addEventListener('visibilitychange', reloadNotices);
    return () => {
      window.removeEventListener('focus', reloadNotices);
      window.removeEventListener('pageshow', reloadNotices);
      document.removeEventListener('visibilitychange', reloadNotices);
    };
  }, [reloadNotices]);

  const mark = useMutation({
    mutationFn: path => api.patch(path, {}, { timeout: 10000 }).then(() => undefined),
    onSuccess: reloadNotices,
    networkMode: 'always',
    retry: false,
    gcTime: 0,
  });
  const notices = useQuery({
    // A new opening must never reuse an earlier result or an in-flight badge read.
    queryKey: ['notifications', user._id, notificationsOpen, noticeVersion],
    enabled: !document.hidden && !mark.isPending && !mark.isError,
    queryFn: async ({ signal }) => {
      const { data } = await api.get('/notifications', { signal, timeout: 10000 });
      return notificationsOpen ? data : { unreadCount: data.unreadCount };
    },
    networkMode: 'always',
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchInterval: 20000,
  });
  const visibleNotices = notices.isSuccess && notices.fetchStatus === 'idle' &&
    !document.hidden && !mark.isPending && !mark.isError ? notices.data : null;
  const unreadCount = visibleNotices?.unreadCount ?? 0;

  const refreshPanel = () => {
    if (mark.isError) mark.reset();
    reloadNotices();
  };

  const { data: projectData } = useQuery({
    queryKey: ['user_projects', user._id],
    enabled: useDefaultProject,
    queryFn: async ({ signal }) => {
      const res = await api.get('/projects', { signal });
      return res.data;
    },
  });

  const [choice] = useProjectSelection();
  const currentProject = choice ? projectData?.projects?.find(row => row._id === choice) : projectData?.projects?.[0];
  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  const navItems = [
    { name: 'Overview', to: '/dashboard', icon: LayoutDashboard },
    { name: 'Projects & team', to: '/workspace', icon: Folders },
    { name: 'Project assistant', to: '/assistant', icon: Sparkles },
    { name: 'Project DNA', to: '/dna', icon: Dna },
    { name: 'Task board', to: '/tasks', icon: KanbanSquare },
    { name: 'Evidence', to: '/evidence', icon: FileCheck2 },
    { name: 'Contributions', to: '/contributions', icon: Handshake },
    { name: 'Leadership', to: '/leadership', icon: Users },
    { name: 'GitHub', to: '/github', icon: GitBranch },
    ...(user?.role === 'faculty' ? [{ name: 'Faculty review', to: '/faculty', icon: GraduationCap }] : []),
  ];

  // Helper for Breadcrumb title
  const getBreadcrumb = () => {
    const path = location.pathname;
    if (path.startsWith('/passport')) return 'Passport';
    if (path.startsWith('/leadership')) return 'Leadership';
    if (path.startsWith('/contributions')) return 'Contributions';
    if (path === '/workspace') return 'Projects & team';
    if (path === '/assistant') return 'Project assistant';
    if (path.startsWith('/dna')) return 'Project DNA';
    if (path.startsWith('/tasks')) return 'Task board';
    if (path.startsWith('/evidence/new')) return 'Add contribution';
    if (path.startsWith('/evidence')) return 'Evidence';
    if (path.startsWith('/github')) return 'GitHub activity';
    if (path.startsWith('/faculty')) return 'Faculty review';
    if (path.startsWith('/profile')) return 'Account Profile';
    return 'Overview';
  };

  return (
    <div className="tp-shell h-screen flex bg-[#F7FAF8] dark:bg-[#111416] text-[#172B21] dark:text-[#F1F5F3] overflow-hidden transition-colors duration-150">
      {/* Mobile Drawer Overlay */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/50 lg:hidden backdrop-blur-sm"
          onClick={closeMenu}
        />
      )}

      {/* Individual actions stay separate from project navigation. */}
      <aside
        id="workspace-nav" ref={drawer}
        onClick={event => { if (mobileMenuOpen && event.target.closest('a')) closeMenu(); }}
        onKeyDown={event => { if (event.key === 'Escape') closeMenu(); }}
        className={`overflow-y-auto fixed inset-y-0 left-0 z-50 w-64 bg-white dark:bg-[#171C1E] border-r border-[#DFE9E1] dark:border-[#30383A] flex flex-col justify-between shrink-0 h-full transition-transform duration-200 lg:static lg:translate-x-0 ${
          mobileMenuOpen ? 'translate-x-0' : 'invisible lg:visible -translate-x-full lg:translate-x-0'
        }`}
      >
        <div>
          {/* Logo & Project Switcher header */}
          <div className="p-5 border-b border-[#DFE9E1] dark:border-[#30383A]">
            <button className="absolute right-3 top-4 lg:hidden p-2" aria-label="Close menu"
              onClick={closeMenu}><X size={17} /></button>
            <Link
              to="/dashboard"
              className="flex items-center gap-2.5 group cursor-pointer"
              title="TeamProof Dashboard"
            >
              <div className="w-8 h-8 rounded-lg bg-[#15966A] dark:bg-[#15966A] flex items-center justify-center text-white font-bold text-lg shadow-sm group-hover:scale-105 transition-transform">
                <ShieldCheck className="w-5 h-5 text-white" />
              </div>
              <div>
                <span className="font-bold text-lg text-[#172B21] dark:text-[#F1F5F3] tracking-tight">TeamProof</span>
                <span className="block text-[11px] font-medium text-[#52665A] dark:text-[#858F8C] tracking-wider uppercase">Academic Assessment</span>
              </div>
            </Link>

            <NavLink to="/passport" onClick={() => setMobileMenuOpen(false)}
              className={({ isActive }) => `mt-5 flex items-center gap-3 px-3 py-3 rounded-lg text-sm font-semibold ${
                isActive ? 'bg-[#117254] text-white' : 'bg-[#EAF6EE] dark:bg-[#22292B] text-[#106344] dark:text-[#70deb2]'
              }`}>
              <BookUser size={18} /> My Passport
            </NavLink>
            {useDefaultProject && <>
            <div className="mt-4 p-2.5 rounded-lg bg-[#EAF6EE] dark:bg-[#22292B] border border-[#15966A]/20 dark:border-[#30383A] flex items-center justify-between">
              <div className="min-w-0 flex-1 mr-2">
                <div className="text-xs font-semibold text-[#15966A] dark:text-[#35B982] truncate">
                  {currentProject?.title || 'Academic Workspace'}
                </div>
                <div className="text-[11px] text-[#52665A] dark:text-[#858F8C] truncate">
                  {currentProject ? 'Selected project' : 'Projects & team'}
                </div>
              </div>
              <span className={`inline-block w-2 h-2 rounded-full ${currentProject ? 'bg-[#15966A] dark:bg-[#35B982]' : 'bg-[#D69E36]'} ring-4 ring-[#15966A]/20 dark:ring-[#35B982]/20`} title={currentProject ? 'Workspace Active' : 'No Project'}></span>
            </div>

            {/* Quick button to create or switch project */}
            <Link
              to="/dashboard" state={{ createProject: true }}
              className="mt-2 w-full py-1.5 px-2.5 rounded-lg border border-dashed border-[#15966A]/40 dark:border-[#30383A] text-[#15966A] dark:text-[#35B982] text-[11px] font-semibold flex items-center justify-center gap-1.5 hover:bg-[#EAF6EE] dark:hover:bg-[#22292B] transition"
            >
              <FolderPlus className="w-3.5 h-3.5" />
              <span>New Team Project</span>
            </Link>
            </>}
          </div>

          {/* Navigation Section */}
          <div className="px-3 py-4">
            <div className="px-3 pb-2 text-[11px] font-semibold tracking-wider text-[#84948A] dark:text-[#858F8C] uppercase">
              Workspace
            </div>
            <nav className="space-y-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                const isActive =
                  location.pathname === item.to ||
                  (item.to !== '/dashboard' && location.pathname.startsWith(item.to));
                return (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    onClick={() => setMobileMenuOpen(false)}
                    className={`flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors ${
                      isActive
                        ? 'bg-[#117254] dark:bg-[#117254] text-white shadow-sm'
                        : 'text-[#52665A] dark:text-[#A5AFAB] hover:bg-[#EAF6EE] dark:hover:bg-[#2A3234] hover:text-[#15966A] dark:hover:text-[#35B982]'
                    }`}
                  >
                    <Icon className={`w-4 h-4 ${isActive ? 'text-white' : 'text-[#52665A] dark:text-[#A5AFAB]'}`} />
                    <span>{item.name}</span>
                  </NavLink>
                );
              })}
            </nav>
          </div>
        </div>

        {/* User Card at bottom of Sidebar */}
        <div className="p-4 border-t border-[#DFE9E1] dark:border-[#30383A] bg-white dark:bg-[#171C1E]">
          <div className="flex items-center gap-3">
            <button
              onClick={() => { setMobileMenuOpen(false); navigate('/profile'); }}
              className="flex items-center gap-3 flex-1 min-w-0 text-left hover:opacity-85 transition group cursor-pointer"
              title="View & Edit Profile"
            >
              <div className="w-9 h-9 rounded-full bg-[#15966A] dark:bg-[#15966A] text-white font-semibold flex items-center justify-center text-xs shadow-sm ring-2 ring-transparent group-hover:ring-[#15966A]/40 transition">
                {initials}
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-semibold text-[#172B21] dark:text-[#F1F5F3] truncate group-hover:text-[#15966A] dark:group-hover:text-[#35B982]">
                  {user?.name}
                </div>
                <div className="text-xs text-[#52665A] dark:text-[#858F8C] truncate capitalize">
                  {user?.role === 'faculty' ? 'Faculty Reviewer' : 'Student Contributor'}
                </div>
              </div>
            </button>
            <button
              onClick={handleLogout}
              title="Logout"
              className="text-[#52665A] dark:text-[#858F8C] hover:text-[#DC5555] dark:hover:text-[#F07878] p-1.5 rounded-md hover:bg-red-50 dark:hover:bg-red-950/30 transition shrink-0 cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* MAIN CONTENT AREA (Independently scrolls) */}
      <div inert={mobileMenuOpen ? '' : undefined} className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
        {/* Top Navbar - Fixed permanently at top */}
        <header className="h-16 bg-white dark:bg-[#171C1E] border-b border-[#DFE9E1] dark:border-[#30383A] px-2 sm:px-6 flex items-center justify-between shrink-0 z-30 transition-colors sticky top-0 shadow-xs">
          <div className="flex items-center gap-3">
            <button
              ref={toggle} aria-label="Workspace menu" aria-controls="workspace-nav" aria-expanded={mobileMenuOpen}
              onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
              className="lg:hidden p-2 rounded-md text-[#52665A] dark:text-[#858F8C] hover:bg-[#F2F8F4] dark:hover:bg-[#2A3234]"
            >
              {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
            <div className="flex items-center text-xs text-[#52665A] dark:text-[#858F8C]">
              <span className="hidden sm:inline">{personal ? 'Personal' : 'Workspace'}</span>
              <ChevronRight className="hidden sm:inline w-3.5 h-3.5 mx-1.5 text-[#84948A] dark:text-[#858F8C]" />
              <span className="font-semibold text-[#172B21] dark:text-[#F1F5F3]">{getBreadcrumb()}</span>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {useDefaultProject && <>
            <NavLink
              to="/evidence/new"
              className="hidden sm:inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#15966A] hover:bg-[#117A55] dark:bg-[#15966A] dark:hover:bg-[#4AC993] text-white text-xs font-medium shadow-sm transition"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add evidence</span>
            </NavLink>

            <div className="w-px h-5 bg-[#DFE9E1] dark:bg-[#30383A] hidden sm:block"></div>

            </>}
            {/* Dark Mode Toggle */}
            <ThemeToggle />

            {/* Notifications Bell */}
            <div className="relative">
              <button
                ref={bell}
                aria-label="Notifications"
                aria-haspopup="dialog"
                aria-expanded={notificationsOpen}
                onClick={() => { refreshPanel(); setNotificationsOpen(true); }}
                title="Notifications"
                className="p-2 rounded-lg text-[#52665A] dark:text-[#858F8C] hover:bg-[#F2F8F4] dark:hover:bg-[#2A3234] relative transition border border-transparent hover:border-[#DFE9E1] dark:hover:border-[#30383A] cursor-pointer"
              >
                <Bell className="w-4 h-4" />
                {unreadCount > 0 && (
                  <span className="absolute top-1 right-1 min-w-[16px] h-4 px-1 rounded-full bg-[#15966A] dark:bg-[#35B982] text-white text-[10px] font-bold flex items-center justify-center leading-none">
                    {unreadCount > 9 ? '9+' : unreadCount}
                  </span>
                )}
              </button>

              {notificationsOpen && (
                <NotificationPanel
                  onClose={() => {
                    if (mark.isError) mark.reset();
                    setNotificationsOpen(false);
                    requestAnimationFrame(() => bell.current?.focus());
                  }}
                  notifications={visibleNotices?.notifications}
                  unreadCount={unreadCount}
                  saving={mark.isPending}
                  error={mark.isError ? 'Couldn’t confirm the change. Retry to check the latest read status.'
                    : notices.isError ? 'Couldn’t load notifications. Check your connection and try again.' : ''}
                  onRetry={refreshPanel}
                  onMarkAsRead={id => mark.mutate(`/notifications/${encodeURIComponent(id)}/read`)}
                  onMarkAllAsRead={() => mark.mutate('/notifications/read-all')}
                />
              )}
            </div>

            {/* User Profile Avatar Link */}
            <Link
              to="/profile"
              title="Go to Account Profile"
              className="w-8 h-8 rounded-full bg-[#EAF6EE] dark:bg-[#22292B] text-[#15966A] dark:text-[#35B982] font-semibold flex items-center justify-center text-xs border border-[#15966A]/30 dark:border-[#30383A] hover:ring-2 hover:ring-[#15966A]/40 transition"
            >
              {initials}
            </Link>
          </div>
        </header>

        {/* Page Content View - Scrollable */}
        <main key={location.pathname} className="flex-1 overflow-y-auto p-4 sm:p-6 md:p-8">
          <div className="max-w-7xl w-full mx-auto">
            <React.Suspense fallback={<p role="status">Loading workspace…</p>}>
              <Outlet />
            </React.Suspense>
          </div>
        </main>
      </div>
    </div>
  );
};

export default DashboardLayout;
