import {
  DELIVERY_STATUS_STYLE, ORDER_STATUS_STYLE, TRACKING_STAGE_STYLE, type StatusStyle, type Tone,
} from '@trekk/tokens';
import type { DeliveryStatus, OrderStatus, TrackingStage } from '@trekk/domain';
import { useId, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type Ref } from 'react';

export const cx = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(' ');

// ───────────── Button ─────────────

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

const BUTTON_VARIANT: Record<ButtonVariant, string> = {
  primary: 'bg-primary text-on-primary border-primary-border hover:bg-primary-hover',
  secondary: 'bg-surface text-text border-border-strong hover:bg-surface-sunken',
  ghost: 'bg-transparent text-text border-transparent hover:bg-surface-sunken',
  danger: 'bg-danger-solid text-danger-on-solid border-danger-solid hover:opacity-90',
};
const BUTTON_SIZE: Record<ButtonSize, string> = {
  sm: 'min-h-9 px-3 text-sm',
  md: 'min-h-11 px-4 text-base', // 44px: minimum touch target
  lg: 'min-h-12 px-6 text-lg',
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Shows a spinner, blocks repeat submits and announces the busy state. */
  loading?: boolean;
  fullWidth?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

export function Button({ variant = 'primary', size = 'md', loading = false, fullWidth, disabled, className, children, type = 'button', ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        'inline-flex items-center justify-center gap-2 rounded-md border font-semibold',
        'transition-colors duration-(--duration-fast) ease-(--ease-standard)',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
        'disabled:cursor-not-allowed disabled:opacity-60',
        BUTTON_VARIANT[variant], BUTTON_SIZE[size], fullWidth && 'w-full', className,
      )}
      {...rest}
    >
      {loading && <Spinner size={16} decorative />}
      {children}
    </button>
  );
}

// ───────────── TextField ─────────────

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  label: string;
  hint?: ReactNode;
  /** Shown under the field, linked for screen readers, and marks the input invalid. */
  error?: string | null;
  ref?: Ref<HTMLInputElement>;
}

export function TextField({ label, hint, error, id, className, required, ...rest }: TextFieldProps) {
  const auto = useId();
  const inputId = id ?? auto;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  return (
    <div className={cx('flex flex-col gap-1.5', className)}>
      <label htmlFor={inputId} className="text-sm font-medium text-text">
        {label}
        {required && <span aria-hidden="true" className="text-danger-solid"> *</span>}
      </label>
      <input
        id={inputId}
        required={required}
        aria-invalid={error ? true : undefined}
        aria-describedby={[hintId, errorId].filter(Boolean).join(' ') || undefined}
        className={cx(
          'min-h-11 rounded-md border bg-surface px-3 text-base text-text placeholder:text-text-muted',
          'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring',
          error ? 'border-danger-solid' : 'border-border-strong',
        )}
        {...rest}
      />
      {hint && <p id={hintId} className="text-sm text-text-muted">{hint}</p>}
      {error && <p id={errorId} className="text-sm font-medium text-danger-on-subtle">{error}</p>}
    </div>
  );
}

// ───────────── Surfaces and feedback ─────────────

export function Card({ title, children, className, as: Tag = 'section' }: { title?: string; children: ReactNode; className?: string; as?: 'section' | 'div' | 'article' }) {
  const id = useId();
  return (
    <Tag aria-labelledby={title ? id : undefined} className={cx('rounded-lg border border-border bg-surface p-5 shadow-sm', className)}>
      {title && <h2 id={id} className="mb-3 text-lg font-semibold text-text">{title}</h2>}
      {children}
    </Tag>
  );
}

const TONE_BADGE: Record<Tone, string> = {
  neutral: 'bg-neutral-subtle text-neutral-on-subtle border-neutral-border',
  brand: 'bg-brand-subtle text-brand-on-subtle border-brand-border',
  success: 'bg-success-subtle text-success-on-subtle border-success-border',
  warning: 'bg-warning-subtle text-warning-on-subtle border-warning-border',
  danger: 'bg-danger-subtle text-danger-on-subtle border-danger-border',
  info: 'bg-info-subtle text-info-on-subtle border-info-border',
};

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={cx('inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold', TONE_BADGE[tone])}>{children}</span>;
}

export type StatusBadgeProps =
  | { kind: 'order'; status: OrderStatus }
  | { kind: 'delivery'; status: DeliveryStatus }
  | { kind: 'tracking'; status: TrackingStage };

/** The one way every app shows a status: same colour and wording everywhere. */
export function StatusBadge(p: StatusBadgeProps) {
  const style: StatusStyle =
    p.kind === 'order' ? ORDER_STATUS_STYLE[p.status] : p.kind === 'delivery' ? DELIVERY_STATUS_STYLE[p.status] : TRACKING_STAGE_STYLE[p.status];
  return <Badge tone={style.tone}>{style.label}</Badge>;
}

const TONE_ALERT: Record<Tone, string> = {
  neutral: TONE_BADGE.neutral, brand: TONE_BADGE.brand, success: TONE_BADGE.success,
  warning: TONE_BADGE.warning, danger: TONE_BADGE.danger, info: TONE_BADGE.info,
};

/** Danger and warning interrupt screen readers (role=alert); others are announced politely. */
export function Alert({ tone = 'info', title, children }: { tone?: Tone; title?: string; children?: ReactNode }) {
  const urgent = tone === 'danger' || tone === 'warning';
  return (
    <div role={urgent ? 'alert' : 'status'} className={cx('rounded-md border px-4 py-3 text-sm', TONE_ALERT[tone])}>
      {title && <p className="font-semibold">{title}</p>}
      {children && <div className={title ? 'mt-1' : undefined}>{children}</div>}
    </div>
  );
}

export function Spinner({ size = 20, label = 'Loading', decorative = false }: { size?: number; label?: string; decorative?: boolean }) {
  return (
    <svg
      width={size} height={size} viewBox="0 0 24 24" fill="none"
      className="animate-spin motion-reduce:animate-none"
      role={decorative ? undefined : 'img'}
      aria-hidden={decorative || undefined}
      aria-label={decorative ? undefined : label}
    >
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cx('animate-pulse rounded-md bg-surface-sunken motion-reduce:animate-none', className)} />;
}

export function EmptyState({ title, description, action }: { title: string; description?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border-strong px-6 py-10 text-center">
      <p className="text-base font-semibold text-text">{title}</p>
      {description && <p className="max-w-sm text-sm text-text-muted">{description}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
