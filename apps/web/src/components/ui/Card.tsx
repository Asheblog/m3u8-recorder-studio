/**
 * Surface primitives: `Card`, `CardHeader`, `Panel`, `SectionTitle`.
 *
 * Cards are the visual unit of the whole console, so their border, radius and
 * elevation all come from tokens — swapping themes changes nothing structural.
 */

import type { HTMLAttributes, ReactNode } from 'react';

import { cn } from '@/lib/utils';

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  /** Slightly raised + shadowed, for the "focused" card in a grid. */
  elevated?: boolean;
  /** Remove the default padding (tables, media stages). */
  flush?: boolean;
  /** Highlight ring, used while a card is the selected channel/file. */
  selected?: boolean;
  /** Interactive affordance (pointer + hover border). */
  interactive?: boolean;
}

export function Card({
  elevated = false,
  flush = false,
  selected = false,
  interactive = false,
  className,
  children,
  ...rest
}: CardProps) {
  return (
    <div
      className={cn(
        'relative flex flex-col',
        'rounded-[var(--radius-lg)] border bg-[var(--bg-surface)]',
        'transition-[border-color,box-shadow,background-color] duration-[var(--duration-fast)]',
        elevated ? 'border-[var(--border-subtle)] shadow-[var(--shadow-md)]' : 'border-[var(--border-subtle)]',
        flush ? 'p-0' : 'p-4',
        selected && 'border-[var(--accent-primary)]/60 shadow-[var(--shadow-glow)]',
        interactive &&
          'cursor-pointer hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]',
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export interface CardHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  /** Right-aligned actions. */
  actions?: ReactNode;
  icon?: ReactNode;
  className?: string;
}

export function CardHeader({ title, description, actions, icon, className }: CardHeaderProps) {
  return (
    <div className={cn('flex items-start justify-between gap-3', className)}>
      <div className="flex min-w-0 items-start gap-2.5">
        {icon !== undefined ? (
          <span className="mt-0.5 shrink-0 text-[var(--accent-primary)]">{icon}</span>
        ) : null}
        <div className="min-w-0">
          <h2 className="truncate text-[13px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
            {title}
          </h2>
          {description !== undefined ? (
            <p className="mt-0.5 truncate text-xs text-[var(--text-muted)]">{description}</p>
          ) : null}
        </div>
      </div>
      {actions !== undefined ? <div className="flex shrink-0 items-center gap-1.5">{actions}</div> : null}
    </div>
  );
}

/** A flat, bordered region used inside a card (form rows, list items). */
export function Panel({
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement>): React.JSX.Element {
  return (
    <div
      className={cn(
        'rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3',
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

/** `LABEL ──────────` divider used inside settings groups. */
export function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-2 flex items-center gap-2">
      <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--text-muted)]">
        {children}
      </span>
      <span className="h-px flex-1 bg-[var(--border-subtle)]" />
      {action}
    </div>
  );
}
