/**
 * `Modal` / `Drawer` / `ConfirmDialog` / `Toaster`.
 *
 * Overlays are rendered in-place (no portal) because the app shell owns a single
 * stacking context and `--z-*` tokens keep the order explicit. Focus is trapped,
 * Escape closes, and the scroll lock is ref-counted so nested overlays do not
 * unlock the page early.
 */

import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useUiStore, type ToastTone } from '@/stores/uiStore';

import { Button, IconButton } from './Button';

/* -------------------------------------------------------------------------- */
/* Scroll lock (ref-counted)                                                 */
/* -------------------------------------------------------------------------- */

let lockCount = 0;
let previousOverflow = '';

function lockScroll(): void {
  if (lockCount === 0) {
    previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  lockCount += 1;
}

function unlockScroll(): void {
  lockCount = Math.max(0, lockCount - 1);
  if (lockCount === 0) document.body.style.overflow = previousOverflow;
}

/* -------------------------------------------------------------------------- */
/* Focus trap + escape                                                       */
/* -------------------------------------------------------------------------- */

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Elements that make sense as the *initial* focus target when a dialog opens.
 *
 * Deliberately narrower than {@link FOCUSABLE}: jumping straight into the first
 * button (which is usually the header "close" button) is hostile to keyboard and
 * screen-reader users, so form fields and explicit `autofocus` win.
 */
const INITIAL_FOCUS =
  '[autofocus], input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled])';

function useDialogBehaviour(
  containerRef: RefObject<HTMLElement | null>,
  open: boolean,
  onClose: () => void,
  closeOnEscape = true,
): void {
  /**
   * Keep the latest `onClose` in a ref instead of a dependency.
   *
   * Callers pass inline arrow functions, so `onClose` is a brand-new closure on
   * every parent render. When it sat in this effect's dependency array, every
   * keystroke produced a new closure → the effect re-ran → the 20 ms focus timer
   * fired again → focus jumped out of the input to the first focusable element
   * (the header close button). This ref is what makes typing in a dialog safe.
   */
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;

    lockScroll();
    const previouslyFocused = document.activeElement as HTMLElement | null;

    // Move focus into the dialog on the next frame so the entry animation has
    // started and the container is measurable.
    const focusTimer = window.setTimeout(() => {
      const container = containerRef.current;
      if (container === null) return;
      // Never steal focus from something already inside the dialog: that is what
      // used to yank the caret out of the field the user was typing in.
      if (document.activeElement !== null && container.contains(document.activeElement)) {
        return;
      }
      const target =
        container.querySelector<HTMLElement>(INITIAL_FOCUS) ??
        container.querySelector<HTMLElement>(FOCUSABLE);
      (target ?? container).focus();
    }, 20);

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && closeOnEscape) {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const container = containerRef.current;
      if (container === null) return;

      const focusable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (element) => element.offsetParent !== null || element === document.activeElement,
      );
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (first === undefined || last === undefined) return;

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', onKeyDown, true);
      unlockScroll();
      previouslyFocused?.focus?.();
    };
  }, [open, closeOnEscape, containerRef]);
}

/* -------------------------------------------------------------------------- */
/* Modal                                                                     */
/* -------------------------------------------------------------------------- */

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  /** `sm` 380 / `md` 520 / `lg` 720 / `xl` 940 px. */
  size?: 'sm' | 'md' | 'lg' | 'xl';
  closeOnBackdrop?: boolean;
  className?: string;
}

const MODAL_WIDTH: Record<NonNullable<ModalProps['size']>, string> = {
  sm: 'max-w-[380px]',
  md: 'max-w-[520px]',
  lg: 'max-w-[720px]',
  xl: 'max-w-[940px]',
};

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = 'md',
  closeOnBackdrop = true,
  className,
}: ModalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  useDialogBehaviour(containerRef, open, onClose);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 flex items-end justify-center p-0 sm:items-center sm:p-4"
      style={{ zIndex: 'var(--z-modal)' }}
    >
      <div
        className="absolute inset-0 bg-[var(--bg-scrim)] backdrop-blur-[2px]"
        onClick={closeOnBackdrop ? onClose : undefined}
        aria-hidden
      />
      <div
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cn(
          'sf-animate-in relative flex max-h-[92vh] w-full flex-col overflow-hidden',
          'rounded-t-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]',
          'shadow-[var(--shadow-lg)] sm:rounded-[var(--radius-xl)]',
          MODAL_WIDTH[size],
          className,
        )}
      >
        <header className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="min-w-0">
            <h2 id={titleId} className="text-sm font-semibold text-[var(--text-primary)]">
              {title}
            </h2>
            {description !== undefined ? (
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">{description}</p>
            ) : null}
          </div>
          <IconButton label="关闭" size="sm" onClick={onClose}>
            <X size={14} />
          </IconButton>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">{children}</div>

        {footer !== undefined ? (
          <footer className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-3">
            {footer}
          </footer>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

/* -------------------------------------------------------------------------- */
/* Drawer                                                                    */
/* -------------------------------------------------------------------------- */

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** `left` for the desktop server drawer, `right` for details panels. */
  side?: 'left' | 'right';
  width?: number;
  className?: string;
}

export function Drawer({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  side = 'right',
  width = 340,
  className,
}: DrawerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  useDialogBehaviour(containerRef, open, onClose);

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0" style={{ zIndex: 'var(--z-drawer)' }}>
      <div
        className="absolute inset-0 bg-[var(--bg-scrim)] backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden
      />
      <div
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={{ width: `min(${width}px, 92vw)` }}
        className={cn(
          'absolute top-0 flex h-full flex-col border-[var(--border-subtle)] bg-[var(--bg-surface)]',
          'shadow-[var(--shadow-lg)]',
          side === 'left' ? 'left-0 border-r' : 'right-0 border-l',
          'sf-animate-in',
          className,
        )}
      >
        <header className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="min-w-0">
            <h2 id={titleId} className="text-sm font-semibold text-[var(--text-primary)]">
              {title}
            </h2>
            {description !== undefined ? (
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">{description}</p>
            ) : null}
          </div>
          <IconButton label="关闭" size="sm" onClick={onClose}>
            <X size={14} />
          </IconButton>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">{children}</div>
        {footer !== undefined ? (
          <footer className="border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-3">
            {footer}
          </footer>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

/* -------------------------------------------------------------------------- */
/* Confirm                                                                   */
/* -------------------------------------------------------------------------- */

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'default';
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = '确认',
  cancelLabel = '取消',
  tone = 'default',
  loading = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={title}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button
            variant={tone === 'danger' ? 'danger' : 'primary'}
            onClick={onConfirm}
            loading={loading}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex gap-3">
        <AlertTriangle
          size={18}
          className={cn(
            'mt-0.5 shrink-0',
            tone === 'danger' ? 'text-[var(--status-recording)]' : 'text-[var(--status-warning)]',
          )}
        />
        <div className="text-[13px] leading-relaxed text-[var(--text-secondary)]">{message}</div>
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */
/* Toaster                                                                   */
/* -------------------------------------------------------------------------- */

const TOAST_ICON: Record<ToastTone, ReactNode> = {
  success: <CheckCircle2 size={15} className="text-[var(--status-success)]" />,
  error: <XCircle size={15} className="text-[var(--status-recording)]" />,
  warning: <AlertTriangle size={15} className="text-[var(--status-warning)]" />,
  info: <Info size={15} className="text-[var(--status-info)]" />,
};

const TOAST_BORDER: Record<ToastTone, string> = {
  success: 'border-[var(--status-success)]/30',
  error: 'border-[var(--status-recording)]/30',
  warning: 'border-[var(--status-warning)]/30',
  info: 'border-[var(--status-info)]/30',
};

function ToastCard({
  id,
  tone,
  title,
  description,
  durationMs,
}: {
  id: string;
  tone: ToastTone;
  title: string;
  description?: string;
  durationMs: number;
}): React.JSX.Element {
  const dismiss = useUiStore((state) => state.dismissToast);

  useEffect(() => {
    if (durationMs <= 0) return undefined;
    const timer = window.setTimeout(() => dismiss(id), durationMs);
    return () => window.clearTimeout(timer);
  }, [durationMs, dismiss, id]);

  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn(
        'sf-animate-in pointer-events-auto flex w-[320px] max-w-[calc(100vw-32px)] items-start gap-2.5',
        'rounded-[var(--radius-md)] border bg-[var(--bg-elevated)] px-3 py-2.5 shadow-[var(--shadow-lg)]',
        TOAST_BORDER[tone],
      )}
    >
      <span className="mt-[1px] shrink-0">{TOAST_ICON[tone]}</span>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium leading-snug text-[var(--text-primary)]">{title}</p>
        {description !== undefined ? (
          <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">{description}</p>
        ) : null}
      </div>
      <button
        type="button"
        onClick={() => dismiss(id)}
        aria-label="关闭提示"
        className="shrink-0 rounded p-0.5 text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
      >
        <X size={13} />
      </button>
    </div>
  );
}

/** Mount once, at the app root. Bottom-right on desktop, top on mobile. */
export function Toaster(): React.JSX.Element | null {
  const toasts = useUiStore((state) => state.toasts);
  if (toasts.length === 0) return null;

  return createPortal(
    <div
      className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--mobile-tabbar-height)+8px)] flex flex-col items-center gap-2 px-4 md:inset-x-auto md:bottom-4 md:right-4 md:items-end"
      style={{ zIndex: 'var(--z-toast)' }}
      aria-live="polite"
    >
      {toasts.map((item) => (
        <ToastCard
          key={item.id}
          id={item.id}
          tone={item.tone}
          title={item.title}
          durationMs={item.durationMs}
          {...(item.description === undefined ? {} : { description: item.description })}
        />
      ))}
    </div>,
    document.body,
  );
}
