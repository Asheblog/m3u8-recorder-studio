/**
 * `App` — providers, routes and the global error surface.
 *
 * Provider order matters: the query client must exist before any page (they all
 * call hooks), and the WS bridge is started inside an effect so React 19
 * StrictMode's double mount cannot open two sockets.
 */

import { useEffect, useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';

import { createQueryClient } from '@/lib/queryClient';
import { startWsBridge } from '@/lib/wsBridge';
import { connectTerminalStore } from '@/stores/terminalStore';
import { initTheme, watchSystemTheme } from '@/stores/themeStore';
import { AppShell } from '@/components/layout/AppShell';
import { RequireAdmin, RequireAuth, RedirectIfAuthed } from '@/components/layout/RouteGuards';
import { Toaster } from '@/components/ui/Overlay';
import { TasksPage } from '@/pages/TasksPage';
import { BatchPage } from '@/pages/BatchPage';
import { IptvPage } from '@/pages/IptvPage';
import { FilesPage } from '@/pages/FilesPage';
import { AdminPage } from '@/pages/AdminPage';
import { LoginPage } from '@/pages/LoginPage';

export function App(): React.JSX.Element {
  // One client per document, created lazily so HMR does not throw it away.
  const [queryClient] = useState(createQueryClient);

  useEffect(() => {
    initTheme();
    return watchSystemTheme();
  }, []);

  useEffect(() => {
    const disconnectTerminal = connectTerminalStore();
    const stopBridge = startWsBridge({ queryClient });
    return () => {
      stopBridge();
      disconnectTerminal();
    };
  }, [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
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
      </BrowserRouter>

      {/* Rendered outside the router so a toast survives a navigation. */}
      <Toaster />
    </QueryClientProvider>
  );
}
