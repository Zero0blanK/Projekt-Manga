import type { ComponentType, ReactNode } from 'react';
import Link from 'next/link';
import { AlertTriangle } from 'lucide-react';
import { cn } from '@/lib/utils';

type StateAction =
  | { label: string; onClick: () => void; href?: never; variant?: 'primary' | 'outline' }
  | { label: string; href: string; onClick?: never; variant?: 'primary' | 'outline' };

function ActionControl({ action }: { action: StateAction }) {
  const classes =
    action.variant === 'outline'
      ? 'inline-flex h-9 items-center rounded-full border border-border/60 px-4 text-sm font-medium text-foreground transition hover:bg-accent'
      : 'inline-flex h-9 items-center rounded-full bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90';
  if (action.href) {
    return (
      <Link href={action.href} className={classes}>
        {action.label}
      </Link>
    );
  }
  return (
    <button type="button" onClick={action.onClick} className={cn('cursor-pointer', classes)}>
      {action.label}
    </button>
  );
}

/** Shared empty-state block: icon + optional heading + one sentence + one action. */
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  children,
  className,
}: {
  icon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  title?: string;
  description?: ReactNode;
  action?: StateAction;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center gap-3 rounded-2xl border border-dashed border-border/60 px-6 py-12 text-center',
        className,
      )}
    >
      {Icon && <Icon className="h-8 w-8 text-muted-foreground" aria-hidden />}
      {title && <h2 className="text-base font-semibold text-foreground">{title}</h2>}
      {description && <p className="max-w-md text-sm text-muted-foreground">{description}</p>}
      {children}
      {action && (
        <div className="mt-1">
          <ActionControl action={action} />
        </div>
      )}
    </div>
  );
}

/** Shared error-state block: icon + message + optional detail/extra + retry action. */
export function ErrorState({
  icon: Icon = AlertTriangle,
  title,
  message,
  onRetry,
  retryLabel = 'Try again',
  action,
  children,
  className,
}: {
  icon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  title?: string;
  message: ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  action?: StateAction;
  children?: ReactNode;
  className?: string;
}) {
  const effectiveAction: StateAction | undefined =
    action ?? (onRetry ? { label: retryLabel, onClick: onRetry, variant: 'outline' } : undefined);
  return (
    <div
      role="alert"
      className={cn(
        'flex flex-col items-center gap-3 rounded-2xl border border-destructive/40 bg-destructive/5 px-6 py-10 text-center',
        className,
      )}
    >
      <Icon className="h-7 w-7 text-destructive" aria-hidden />
      {title && <p className="text-sm font-semibold text-foreground">{title}</p>}
      <p className="max-w-md text-sm text-muted-foreground">{message}</p>
      {children}
      {effectiveAction && (
        <div className="mt-1">
          <ActionControl action={effectiveAction} />
        </div>
      )}
    </div>
  );
}
