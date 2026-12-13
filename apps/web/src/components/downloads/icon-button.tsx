import type { ReactNode } from 'react';

export function IconButton({
  children,
  label,
  onClick,
  plain = false,
}: {
  children: ReactNode;
  label: string;
  onClick?: () => void;
  /** Without its outline, for rows that repeat several of them. */
  plain?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={`grid h-8 w-8 place-items-center pointer-coarse:size-11 rounded-lg text-muted-foreground transition hover:bg-accent hover:text-foreground ${plain ? '' : 'border border-border/60'}`}
    >
      {children}
    </button>
  );
}
