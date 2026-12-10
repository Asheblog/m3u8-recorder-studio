/**
 * `Button` — the single button primitive.
 *
 * Variants map 1:1 onto the Figma component:
 *   primary   gradient/violet call to action, one per view
 *   secondary elevated surface, hairline border
 *   ghost     transparent, hover wash (toolbars, icon buttons)
 *   danger    destructive confirmation
 *   recording red "start recording" treatment
 *
 * Sizes: `sm` (28px) / `md` (34px) / `lg` (40px), all with a 44px mobile tap
 * target when `block` is used on touch layouts.
 */

import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

import { cn } from '@/lib/utils';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'recording' | 'outline';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Leading icon (lucide component or any node). */
  icon?: ReactNode;
  /** Trailing icon. */
  trailingIcon?: ReactNode;
  /** Shows a spinner and disables interaction. */
  loading?: boolean;
  /** Full width. */
  block?: boolean;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'text-[var(--text-on-accent)] shadow-[var(--shadow-sm)] ' +
    'bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] ' +
    'active:translate-y-px',
  secondary:
    'bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-subtle)] ' +
    'hover:border-[var(--border-strong)] hover:bg-[var(--status-neutral-soft)]',
  outline:
    'bg-transparent text-[var(--text-secondary)] border border-[var(--border-strong)] ' +
    'hover:text-[var(--text-primary)] hover:bg-[var(--status-neutral-soft)]',
  ghost:
    'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--status-neutral-soft)] ' +
    'hover:text-[var(--text-primary)]',
  danger:
    'bg-[var(--status-recording)] text-white shadow-[var(--shadow-sm)] ' +
    'hover:brightness-110 active:translate-y-px',
  recording:
    'bg-[var(--status-recording-soft)] text-[var(--status-recording)] ' +
    'border border-[var(--status-recording)]/40 hover:bg-[var(--status-recording)] ' +
    'hover:text-white',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: 'h-7 gap-1.5 px-2.5 text-xs rounded-[var(--radius-sm)]',
  md: 'h-[34px] gap-2 px-3.5 text-[13px] rounded-[var(--radius-sm)]',
  lg: 'h-10 gap-2 px-5 text-sm rounded-[var(--radius-md)]',
};

const ICON_SIZE: Record<ButtonSize, number> = { sm: 13, md: 15, lg: 16 };

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'secondary',
    size = 'md',
    icon,
    trailingIcon,
    loading = false,
    block = false,
    className,
    children,
    disabled,
    type = 'button',
    ...rest
  },
  ref,
) {
  const isDisabled = disabled === true || loading;

  return (
    <button
      ref={ref}
      type={type}
      disabled={isDisabled}
      className={cn(
        'inline-flex select-none items-center justify-center whitespace-nowrap font-medium',
        'transition-[background-color,border-color,color,box-shadow,transform] duration-[var(--duration-fast)]',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-primary)]',
        'disabled:pointer-events-none disabled:opacity-45',
        VARIANT_CLASSES[variant],
        SIZE_CLASSES[size],
        block && 'w-full',
        className,
      )}
      {...rest}
    >
      {loading ? (
        <Loader2 size={ICON_SIZE[size]} className="animate-[sf-spin_0.8s_linear_infinite]" aria-hidden />
      ) : (
        icon
      )}
      {children !== undefined && children !== null && children !== '' ? <span>{children}</span> : null}
      {trailingIcon}
    </button>
  );
});

/**
 * `IconButton` — square, label-free variant for dense toolbars.
 * `label` is required and becomes the accessible name + tooltip title.
 */
export interface IconButtonProps extends Omit<ButtonProps, 'icon' | 'trailingIcon' | 'block' | 'size'> {
  label: string;
  size?: ButtonSize;
  active?: boolean;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, active = false, className, variant = 'ghost', size = 'md', ...rest },
  ref,
) {
  const dimension = size === 'sm' ? 'h-6 w-6' : size === 'lg' ? 'h-9 w-9' : 'h-7 w-7';
  return (
    <Button
      ref={ref}
      variant={variant}
      aria-label={label}
      title={label}
      aria-pressed={active}
      className={cn(
        dimension,
        'shrink-0 !px-0',
        active && 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]',
        className,
      )}
      {...rest}
    />
  );
});
