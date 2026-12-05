'use client';

import { isValidElement, useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Check, Copy } from 'lucide-react';

import {
  Toast,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from '@/components/ui/toast';
import { useToast } from '@/hooks/use-toast';

function extractText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below for insecure contexts / older webviews.
  }
  if (typeof document === 'undefined') return false;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  field.select();
  const ok = document.execCommand?.('copy') ?? false;
  document.body.removeChild(field);
  return ok;
}

function CopyErrorButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  if (!text) return null;

  const handleCopy = async () => {
    if (!(await writeClipboardText(text))) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 2000);
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      aria-label={copied ? 'Error copied' : 'Copy error'}
      title={copied ? 'Copied' : 'Copy error'}
      className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-destructive-foreground/25 bg-destructive-foreground/10 px-2 text-[11px] font-medium text-destructive-foreground transition hover:bg-destructive-foreground/20 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-destructive-foreground/60"
    >
      {copied ? (
        <Check className="h-3 w-3" aria-hidden="true" />
      ) : (
        <Copy className="h-3 w-3" aria-hidden="true" />
      )}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );
}

export function Toaster() {
  const { toasts } = useToast();
  const hasOpenToasts = toasts.some((toast) => toast.open);

  return (
    // Reset Radix's paused timer state when the last open toast closes.
    <ToastProvider key={hasOpenToasts ? 'active' : 'idle'} duration={5000}>
      {toasts.map(function ({ id, title, description, action, variant, ...props }) {
        const errorCopyText =
          variant === 'destructive'
            ? [extractText(title).trim(), extractText(description).trim()]
                .filter(Boolean)
                .join(': ')
            : '';
        return (
          <Toast key={id} variant={variant} {...props}>
            <div className="flex min-w-0 items-start gap-2.5">
              {variant === 'destructive' && (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive-foreground" />
              )}
              <div className="grid min-w-0 gap-0.5">
                {title && <ToastTitle>{title}</ToastTitle>}
                {description && <ToastDescription>{description}</ToastDescription>}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {variant === 'destructive' && <CopyErrorButton text={errorCopyText} />}
              {action}
            </div>
            <ToastClose />
          </Toast>
        );
      })}
      <ToastViewport />
    </ToastProvider>
  );
}
