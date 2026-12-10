/**
 * Route guards.
 *
 * `RequireAuth` renders nothing while the session is still being restored (so a
 * reload never flashes the login page), then redirects to `/login` preserving
 * the intended destination in `location.state`.
 *
 * `RequireAdmin` additionally demands `role === 'admin'`; a non-admin hitting
 * `/admin` is bounced to the workbench rather than shown a dead end.
 */

import { useEffect, type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';

import { useAuthStore } from '@/stores/authStore';

export function RequireAuth({ children }: { children: ReactNode }): React.JSX.Element {
  const status = useAuthStore((state) => state.status);
  const user = useAuthStore((state) => state.user);
  const restore = useAuthStore((state) => state.restore);
  const location = useLocation();

  useEffect(() => {
    if (status === 'idle') void restore();
  }, [status, restore]);

  if (status === 'idle' || status === 'loading') {
    return (
      <div className="grid h-full place-items-center bg-[var(--bg-canvas)]">
        <div className="flex flex-col items-center gap-2">
          <span
            className="h-8 w-8 animate-[sf-spin_0.9s_linear_infinite] rounded-full border-2 border-[var(--border-strong)] border-t-[var(--accent-primary)]"
            aria-hidden
          />
          <p className="text-[11px] text-[var(--text-muted)]">正在恢复会话…</p>
        </div>
      </div>
    );
  }

  if (user === null || status === 'anonymous') {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }

  return <>{children}</>;
}

export function RequireAdmin({ children }: { children: ReactNode }): React.JSX.Element {
  const user = useAuthStore((state) => state.user);

  if (user === null || user.role !== 'admin') {
    return <Navigate to="/" replace />;
  }

  return <>{children}</>;
}

/** `/login` when already authenticated should bounce straight to the workbench. */
export function RedirectIfAuthed({ children }: { children: ReactNode }): React.JSX.Element {
  const status = useAuthStore((state) => state.status);
  const user = useAuthStore((state) => state.user);

  if (user !== null && status === 'authenticated') {
    return <Navigate to="/" replace />;
  }

  return <>{children}</>;
}
