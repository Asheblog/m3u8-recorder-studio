/**
 * `App` — providers, routes and the global error surface.
 *
 * Provider order matters: the query client must exist before any page (they all
 * call hooks), and the WS bridge is started inside an effect so React 19
 * StrictMode's double mount cannot open two sockets.
 */

import { useEffect, useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, HashRouter, Navigate, Route, Routes } from 'react-router-dom';

import { createQueryClient } from '@/lib/queryClient';
import { startWsBridge } from '@/lib/wsBridge';
import { startAutoSync } from '@/lib/autoSync';
import { connectDesktopUpdater } from '@/stores/updateStore';
import { connectTerminalStore } from '@/stores/terminalStore';
import { initTheme, watchSystemTheme } from '@/stores/themeStore';
import { AppShell } from '@/components/layout/AppShell';
import { RequireAdmin, RequireAuth, RedirectIfAuthed } from '@/components/layout/RouteGuards';
import { UpdateDialog } from '@/components/layout/UpdateDialog';
import { Toaster } from '@/components/ui/Overlay';
import { TasksPage } from '@/pages/TasksPage';
import { BatchPage } from '@/pages/BatchPage';
import { IptvPage } from '@/pages/IptvPage';
import { FilesPage } from '@/pages/FilesPage';
import { SchedulesPage } from '@/pages/SchedulesPage';
import { AdminPage } from '@/pages/AdminPage';
import { LoginPage } from '@/pages/LoginPage';

export function App(): React.JSX.Element {
  // One client per document, created lazily so HMR does not throw it away.
  const [queryClient] = useState(createQueryClient);

  // Electron loads the built bundle over `file://`. A BrowserRouter there sees a
  // pathname like `/C:/…/index.html`, so the first `<Navigate to="/">` rewrites
  // the URL and the renderer ends up blank. Hash routing keeps every route inside
  // the fragment, which works identically on file:// and on a normal web origin.
  const Router = window.location.protocol === 'file:' ? HashRouter : BrowserRouter;

  useEffect(() => {
    initTheme();
    return watchSystemTheme();
  }, []);

  useEffect(() => {
    const disconnectTerminal = connectTerminalStore();
    const stopBridge = startWsBridge({ queryClient });
    // Desktop only: after the socket is live, watch `task_update` frames so a
    // finished recording is pulled into the local archive when the user enabled
    // 「录制完成后自动同步到本地」. No-op in a browser.
    const stopAutoSync = startAutoSync();
    // Desktop only: mirror main-process update events and auto-prompt when a
    // newer release appears. No-op in a browser.
    const stopUpdater = connectDesktopUpdater();
    return () => {
      stopUpdater();
      stopAutoSync();
      stopBridge();
      disconnectTerminal();
    };
  }, [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <Router>
        <Routes>
          <Route
            path="/login"
            element={
              <RedirectIfAuthed>
                <LoginPage />
              </RedirectIfAuthed>
            }
          />

          <Route
            path="/"
            element={
              <RequireAuth>
                <AppShell>
                  <TasksPage />
                </AppShell>
              </RequireAuth>
            }
          />

          <Route
            path="/batch"
            element={
              <RequireAuth>
                <AppShell>
                  <BatchPage />
                </AppShell>
              </RequireAuth>
            }
          />

          <Route
            path="/iptv"
            element={
              <RequireAuth>
                <AppShell>
                  <IptvPage />
                </AppShell>
              </RequireAuth>
            }
          />

          <Route
            path="/files"
            element={
              <RequireAuth>
                <AppShell>
                  <FilesPage />
                </AppShell>
              </RequireAuth>
            }
          />

          <Route
            path="/schedules"
            element={
              <RequireAuth>
                <AppShell>
                  <SchedulesPage />
                </AppShell>
              </RequireAuth>
            }
          />

          <Route
            path="/admin"
            element={
              <RequireAuth>
                <RequireAdmin>
                  <AppShell>
                    <AdminPage />
                  </AppShell>
                </RequireAdmin>
              </RequireAuth>
            }
          />

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Router>

      {/* Rendered outside the router so a toast survives a navigation. */}
      <Toaster />
      <UpdateDialog />
    </QueryClientProvider>
  );
}
