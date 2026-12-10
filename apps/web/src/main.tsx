/**
 * Renderer entry point.
 *
 * Boot order is deliberate:
 *   1. `bootstrapDesktop()` — resolves the active server (base URL + tokens) from
 *      the Electron vault *before* any request is made, so `apiClient` never
 *      fires against the wrong host.
 *   2. mount React.
 *
 * In a browser step 1 resolves to the same-origin profile and does nothing.
 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import '@/styles/tailwind.css';
import { App } from '@/App';
import { bootstrapDesktop } from '@/lib/desktopBridge';

async function start(): Promise<void> {
  const container = document.getElementById('root');
  if (container === null) throw new Error('#root element is missing from index.html');

  // A failure here must not block the UI: `bootstrapDesktop` already degrades to
  // same-origin + an empty vault, so the login page can still render.
  await bootstrapDesktop().catch(() => undefined);

  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
