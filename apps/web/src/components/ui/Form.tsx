/**
 * Form primitives: `Field`, `Input`, `Textarea`, `Select`, `Switch`, `Slider`,
 * `Checkbox`. All of them are uncontrolled-friendly (`forwardRef`) and carry
 * the StreamForge focus ring so keyboard navigation is always visible.
 */

import {
  forwardRef,
  useId,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';

import { cn } from '@/lib/utils';

/* -------------------------------------------------------------------------- */
/* Field wrapper                                                             */
/* -------------------------------------------------------------------------- */

export interface FieldProps {
  label?: ReactNode;
  /** Helper text under the control. */
  hint?: ReactNode;
  /** Error text; also styles the control via `aria-invalid`. */
  error?: ReactNode;
  /** Right-aligned label accessory (character counter, "可选", ...). */
  accessory?: ReactNode;
  required?: boolean;
  htmlFor?: string;
  className?: string;
  children: ReactNode;
}

export function Field({
  label,
  hint,
  error,
  accessory,
  required = false,
  htmlFor,
  className,
  children,
}: FieldProps) {
  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      {label !== undefined ? (
        <div className="flex items-baseline justify-between gap-2">
          <label
            htmlFor={htmlFor}
            className="text-[11px] font-medium uppercase tracking-[0.06em] text-[var(--text-muted)]"
          >
            {label}
            {required ? <span className="ml-0.5 text-[var(--status-recording)]">*</span> : null}
          </label>
          {accessory}
        </div>
      ) : null}
      {children}
      {error !== undefined ? (
        <p className="text-[11px] text-[var(--status-recording)]" role="alert">
          {error}
        </p>
      ) : hint !== undefined ? (
        <p className="text-[11px] leading-snug text-[var(--text-muted)]">{hint}</p>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Shared control styling                                                    */
/* -------------------------------------------------------------------------- */

const CONTROL_BASE =
  'w-full rounded-[var(--radius-sm)] border bg-[var(--bg-canvas)] px-2.5 text-[13px] ' +
  'text-[var(--text-primary)] placeholder:text-[var(--text-muted)] ' +
  'transition-[border-color,box-shadow] duration-[var(--duration-fast)] ' +
  'border-[var(--border-subtle)] hover:border-[var(--border-strong)] ' +
  'focus:border-[var(--accent-primary)] focus:outline-none ' +
  'focus:shadow-[0_0_0_3px_var(--accent-primary-soft)] ' +
  'disabled:cursor-not-allowed disabled:opacity-50';

const ERROR_BASE = 'border-[var(--status-recording)] focus:border-[var(--status-recording)]';

/* -------------------------------------------------------------------------- */
/* Input                                                                     */
/* -------------------------------------------------------------------------- */

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  /** Leading adornment rendered inside the control. */
  leading?: ReactNode;
  trailing?: ReactNode;
  mono?: boolean;
  invalid?: boolean;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { className, leading, trailing, mono = false, invalid = false, ...rest },
  ref,
) {
  const control = (
    <input
      ref={ref}
      aria-invalid={invalid || undefined}
      className={cn(
        CONTROL_BASE,
        'h-[34px]',
        mono && 'font-[family-name:var(--font-mono)] text-xs',
        invalid && ERROR_BASE,
        leading !== undefined && 'pl-8',
        trailing !== undefined && 'pr-8',
        className,
      )}
      {...rest}
    />
  );

  if (leading === undefined && trailing === undefined) return control;

  return (
    <div className="relative flex items-center">
      {leading !== undefined ? (
        <span className="pointer-events-none absolute left-2.5 flex text-[var(--text-muted)]">
          {leading}
        </span>
      ) : null}
      {control}
      {trailing !== undefined ? (
        <span className="absolute right-2 flex items-center text-[var(--text-muted)]">{trailing}</span>
      ) : null}
    </div>
  );
});

/* -------------------------------------------------------------------------- */
/* Textarea                                                                  */
/* -------------------------------------------------------------------------- */

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  mono?: boolean;
  invalid?: boolean;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { className, mono = false, invalid = false, rows = 4, ...rest },
  ref,
) {
  return (
    <textarea
      ref={ref}
      rows={rows}
      aria-invalid={invalid || undefined}
      className={cn(
        CONTROL_BASE,
        'resize-y py-2 leading-relaxed',
        mono && 'font-[family-name:var(--font-mono)] text-xs',
        invalid && ERROR_BASE,
        className,
      )}
      {...rest}
    />
  );
});

/* -------------------------------------------------------------------------- */
/* Select                                                                    */
/* -------------------------------------------------------------------------- */

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  options: readonly SelectOption[];
  invalid?: boolean;
  /** Optional placeholder rendered as a disabled first option. */
  placeholder?: string;
}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { options, className, invalid = false, placeholder, ...rest },
  ref,
) {
  return (
    <div className="relative">
      <select
        ref={ref}
        aria-invalid={invalid || undefined}
        className={cn(
          CONTROL_BASE,
          'h-[34px] cursor-pointer appearance-none pr-8',
          invalid && ERROR_BASE,
          className,
        )}
        {...rest}
      >
        {placeholder !== undefined ? (
          <option value="" disabled>
            {placeholder}
          </option>
        ) : null}
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled === true}>
            {option.label}
          </option>
        ))}
      </select>
      <svg
        aria-hidden
        viewBox="0 0 16 16"
        className="pointer-events-none absolute right-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]"
      >
        <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    </div>
  );
});

/* -------------------------------------------------------------------------- */
/* Switch                                                                    */
/* -------------------------------------------------------------------------- */

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  id?: string;
  className?: string;
  /** Accessible name when no visible `label` is rendered. */
  ariaLabel?: string;
}

export function Switch({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  id,
  className,
  ariaLabel,
}: SwitchProps) {
  const generatedId = useId();
  const switchId = id ?? generatedId;

  const control = (
    <button
      id={switchId}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-[20px] w-[36px] shrink-0 items-center rounded-[var(--radius-pill)]',
        'border transition-colors duration-[var(--duration-fast)]',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-primary)]',
        checked
          ? 'border-transparent bg-[var(--accent-primary)]'
          : 'border-[var(--border-strong)] bg-[var(--status-neutral-soft)]',
        disabled && 'cursor-not-allowed opacity-50',
      )}
    >
      <span
        className={cn(
          'pointer-events-none block h-[14px] w-[14px] rounded-full bg-white shadow-[var(--shadow-sm)]',
          'transition-transform duration-[var(--duration-fast)]',
          checked ? 'translate-x-[18px]' : 'translate-x-[3px]',
        )}
      />
    </button>
  );

  if (label === undefined) return <div className={className}>{control}</div>;

  return (
    <div className={cn('flex items-start justify-between gap-3', className)}>
      <div className="min-w-0">
        <label
          htmlFor={switchId}
          className="block cursor-pointer text-[13px] font-medium text-[var(--text-primary)]"
        >
          {label}
        </label>
        {description !== undefined ? (
          <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">{description}</p>
        ) : null}
      </div>
      {control}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Checkbox                                                                  */
/* -------------------------------------------------------------------------- */

export interface CheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Mixed state, for a "select all" header. */
  indeterminate?: boolean;
  label?: ReactNode;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}

export function Checkbox({
  checked,
  onChange,
  indeterminate = false,
  label,
  disabled = false,
  className,
  'aria-label': ariaLabel,
}: CheckboxProps) {
  const id = useId();
  return (
    <label
      className={cn(
        'inline-flex cursor-pointer select-none items-center gap-2',
        disabled && 'cursor-not-allowed opacity-50',
        className,
      )}
      htmlFor={id}
    >
      <span className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-checked={indeterminate ? 'mixed' : checked}
          onChange={(event) => onChange(event.target.checked)}
          className="peer h-4 w-4 cursor-pointer appearance-none rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-canvas)] transition-colors checked:border-[var(--accent-primary)] checked:bg-[var(--accent-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-primary)] disabled:cursor-not-allowed"
        />
        {indeterminate && !checked ? (
          <span className="pointer-events-none absolute h-[2px] w-[8px] rounded-full bg-[var(--accent-primary)]" />
        ) : (
          <svg
            aria-hidden
            viewBox="0 0 16 16"
            className={cn(
              'pointer-events-none absolute h-3 w-3 text-[var(--text-on-accent)]',
              checked ? 'opacity-100' : 'opacity-0',
            )}
          >
            <path
              d="M3.5 8.5l3 3 6-7"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </span>
      {label !== undefined ? (
        <span className="text-[13px] text-[var(--text-secondary)]">{label}</span>
      ) : null}
    </label>
  );
}
