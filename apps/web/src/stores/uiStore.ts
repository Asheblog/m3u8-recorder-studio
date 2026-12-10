/**
 * `uiStore` — ephemeral, cross-cutting UI state.
 *
 * Toasts, the server drawer, the batch-import dialog and the mobile nav
 * sheet are shared by several pages and shells, so they live in one store
 * instead of being prop-drilled through the router. Nothing here is persisted:
 * a reload should always start from a clean slate.
 */

import { create } from 'zustand';

export type ToastTone = 'success' | 'error' | 'warning' | 'info';

export interface Toast {
  id: string;
  tone: ToastTone;
  title: string;
  description?: string;
  /** Auto-dismiss delay in ms; `0` keeps the toast until dismissed. */
  durationMs: number;
}

export interface UiState {
  toasts: Toast[];
  /** Desktop-only left drawer: multi-server management + local settings. */
  serverDrawerOpen: boolean;
  /** Batch import dialog on the tasks page. */
  batchDialogOpen: boolean;
  /** Global "new task" drawer. */
  newTaskOpen: boolean;

  pushToast: (toast: Omit<Toast, 'id' | 'durationMs'> & { durationMs?: number }) => string;
  dismissToast: (id: string) => void;
  clearToasts: () => void;

  setServerDrawerOpen: (open: boolean) => void;
  toggleServerDrawer: () => void;
  setBatchDialogOpen: (open: boolean) => void;
  setNewTaskOpen: (open: boolean) => void;
}

let toastSeq = 0;

export const useUiStore = create<UiState>((set, get) => ({
  toasts: [],
  serverDrawerOpen: false,
  batchDialogOpen: false,
  newTaskOpen: false,

  pushToast: ({ tone, title, description, durationMs = tone === 'error' ? 7000 : 4000 }) => {
    toastSeq += 1;
    const id = `toast-${toastSeq}`;
    const toast: Toast = { id, tone, title, durationMs, ...(description === undefined ? {} : { description }) };
    set({ toasts: [...get().toasts, toast] });
    return id;
  },

  dismissToast: (id) => set({ toasts: get().toasts.filter((toast) => toast.id !== id) }),

  clearToasts: () => set({ toasts: [] }),

  setServerDrawerOpen: (open) => set({ serverDrawerOpen: open }),
  toggleServerDrawer: () => set({ serverDrawerOpen: !get().serverDrawerOpen }),
  setBatchDialogOpen: (open) => set({ batchDialogOpen: open }),
  setNewTaskOpen: (open) => set({ newTaskOpen: open }),
}));

/** Imperative sugar for non-component call sites (query callbacks, ws handlers). */
export const toast = {
  success: (title: string, description?: string): string =>
    useUiStore.getState().pushToast({ tone: 'success', title, ...(description === undefined ? {} : { description }) }),
  error: (title: string, description?: string): string =>
    useUiStore.getState().pushToast({ tone: 'error', title, ...(description === undefined ? {} : { description }) }),
  warning: (title: string, description?: string): string =>
    useUiStore.getState().pushToast({ tone: 'warning', title, ...(description === undefined ? {} : { description }) }),
  info: (title: string, description?: string): string =>
    useUiStore.getState().pushToast({ tone: 'info', title, ...(description === undefined ? {} : { description }) }),
};

/** Test helper. */
export function __resetUiForTests(): void {
  useUiStore.setState({
    toasts: [],
    serverDrawerOpen: false,
    batchDialogOpen: false,
    newTaskOpen: false,
  });
}
