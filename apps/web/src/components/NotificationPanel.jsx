import React, { useLayoutEffect, useRef } from 'react';
import {
  Bell,
  CheckCheck,
  CheckCircle2,
  Clock,
  AlertTriangle,
  FolderPlus,
  GitCommit,
  X,
} from 'lucide-react';

export const NotificationPanel = ({
  onClose, notifications, unreadCount, saving, error, onRetry, onMarkAsRead, onMarkAllAsRead,
}) => {
  const panel = useRef(null);
  const closeButton = useRef(null);

  useLayoutEffect(() => {
    const dialog = panel.current;
    dialog.showModal();
    closeButton.current.focus();
    return () => dialog.close();
  }, []);

  // A read or refresh can remove the focused action.
  useLayoutEffect(() => {
    if (!panel.current.contains(document.activeElement)) closeButton.current.focus();
  }, [notifications, error]);

  const getIcon = (type) => {
    switch (type) {
      case 'verification_approved':
        return <CheckCircle2 className="w-4 h-4 text-[#15966A] dark:text-[#35B982]" />;
      case 'verification_rejected':
        return <AlertTriangle className="w-4 h-4 text-[#DC5555] dark:text-[#F07878]" />;
      case 'evidence_submitted':
        return <Clock className="w-4 h-4 text-[#D69E36] dark:text-[#E7B95D]" />;
      case 'git_synced':
        return <GitCommit className="w-4 h-4 text-[#15966A] dark:text-[#35B982]" />;
      case 'project_created':
        return <FolderPlus className="w-4 h-4 text-[#15966A] dark:text-[#35B982]" />;
      default:
        return <Bell className="w-4 h-4 text-[#15966A] dark:text-[#35B982]" />;
    }
  };

  const actionStyle = 'inline-flex items-center gap-1 min-h-9 text-xs font-semibold text-[#106344] dark:text-[#70deb2] hover:underline';
  return (
    <dialog
      ref={panel} aria-labelledby="notification-title"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
      className="fixed inset-auto right-2 sm:right-6 top-16 m-0 w-[min(24rem,calc(100vw-1rem))] max-w-none max-h-[calc(100dvh-5rem)] bg-white dark:bg-[#1B2022] text-[#172B21] dark:text-[#F1F5F3] rounded-2xl shadow-xl border border-[#DFE9E1] dark:border-[#30383A] backdrop:bg-black/10"
    >
      <div>
        <div className="pl-4 pr-2 py-2 border-b border-[#DFE9E1] dark:border-[#30383A] flex items-center justify-between">
          <h2 id="notification-title" className="font-bold text-base">Notifications</h2>
          <button
            onClick={onClose} ref={closeButton} aria-label="Close notifications"
            className="p-2.5 rounded-lg text-[#52665A] dark:text-[#A5AFAB] hover:bg-[#F2F8F4] dark:hover:bg-[#2A3234]"
          >
            <X size={18} />
          </button>
        </div>

        {error ? (
          <div className="p-5 text-center text-sm">
            <p role="alert">{error}</p>
            <button onClick={onRetry} className={actionStyle}>Retry</button>
          </div>
        ) : !notifications ? (
          <p role="status" className="p-6 text-center text-sm">{saving ? 'Updating notifications…' : 'Checking notifications…'}</p>
        ) : notifications.length ? (
          <>
            {unreadCount > 0 && (
              <div className="px-4 py-1 flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-medium">{unreadCount} unread</span>
                <button onClick={onMarkAllAsRead} className={actionStyle}>
                  <CheckCheck size={16} /> Mark all as read
                </button>
              </div>
            )}
            <ul aria-label="Recent notifications" tabIndex={notifications.some(n => !n.read) ? undefined : 0}
              className="max-h-[min(26rem,calc(100dvh-12rem))] overflow-y-auto divide-y divide-[#DFE9E1] dark:divide-[#30383A]">
              {notifications.map(n => (
                <li key={n._id} className={`p-4 flex items-start gap-3 ${n.read ? '' : 'bg-[#EAF6EE]/60 dark:bg-[#22292B]'}`}>
                  <div className="mt-0.5 shrink-0" aria-hidden="true">{getIcon(n.type)}</div>
                  <div className="flex-1 min-w-0 break-words">
                    <h3 id={`notice-${n._id}`} className="text-sm font-semibold">{n.title}</h3>
                    <p className="text-sm text-[#52665A] dark:text-[#A5AFAB] mt-1 leading-relaxed">{n.description}</p>
                    <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2">
                      <time dateTime={n.createdAt} className="text-xs text-[#52665A] dark:text-[#A5AFAB]">
                        {new Date(n.createdAt).toLocaleString(undefined, {
                          month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
                        })}
                      </time>
                      {!n.read && (
                        <button className={actionStyle} aria-describedby={`notice-${n._id}`} onClick={() => onMarkAsRead(n._id)}>
                          Mark as read
                        </button>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <div role="status" className="p-8 text-center text-sm text-[#52665A] dark:text-[#A5AFAB]">
            <Bell className="w-7 h-7 mx-auto mb-3" />
            <span>You're all caught up. No notifications.</span>
          </div>
        )}
      </div>
    </dialog>
  );
};

export default NotificationPanel;
