'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { Check, CircleAlert, Copy } from 'lucide-react';

import {
  Toast,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from '@/components/ui/toast';
import { useToast } from '@/hooks/use-toast';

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
      className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border px-2 text-[11px] font-medium transition hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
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

/** Space between toasts while the stack is open; styles.css bridges it for the pointer. */
const GAP = 8;

/** Tells the stack how tall this toast's content is, so older ones open out above it. */
function ToastBody({
  id,
  onHeight,
  children,
}: {
  id: string;
  onHeight: (id: string, height: number) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const body = ref.current;
    if (!body) return;
    // Plus the toast's own padding and border.
    const measure = () => onHeight(id, body.offsetHeight + 26);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [id, onHeight]);
  return (
    <div ref={ref} data-toast-body className="flex items-center justify-between gap-3">
      {children}
    </div>
  );
}

/** Newest in front, older ones peeking out behind it; pointing at them opens the stack. */
export function Toaster() {
  const { toasts } = useToast();
  const [heights, setHeights] = useState<Record<string, number>>({});
  const onHeight = useCallback(
    (id: string, height: number) =>
      setHeights((current) => (current[id] === height ? current : { ...current, [id]: height })),
    [],
  );
  useEffect(() => {
    const activeIds = new Set(toasts.map((item) => item.id));
    setHeights((current) => {
      const keys = Object.keys(current);
      if (keys.every((key) => activeIds.has(key))) return current;
      const next: Record<string, number> = {};
      for (const key of keys) {
        if (activeIds.has(key)) next[key] = current[key]!;
      }
      return next;
    });
  }, [toasts]);
  const open = toasts.filter((toast) => toast.open);
  const hasOpenToasts = toasts.some((toast) => toast.open);

  return (
    // Reset Radix's paused timer state when the last open toast closes.
    <ToastProvider key={hasOpenToasts ? 'active' : 'idle'} duration={5000}>
      {toasts.map(function ({ id, title, description, action, variant, copyText, ...props }, at) {
        // Only open ones hold a place, so the rest close up while one leaves.
        const newer = toasts.slice(0, at).filter((toast) => toast.open);
        const style = {
          '--index': newer.length,
          '--offset': `${newer.reduce((sum, toast) => sum + (heights[toast.id] ?? 0) + GAP, 0)}px`,
          '--height': heights[id] ? `${heights[id]}px` : 'auto',
          '--front-height': heights[open[0]?.id] ? `${heights[open[0].id]}px` : 'auto',
          zIndex: toasts.length - at,
        } as CSSProperties;
        return (
          <Toast
            key={id}
            variant={variant}
            {...props}
            data-front={newer.length === 0}
            style={style}
          >
            <ToastBody id={id} onHeight={onHeight}>
              <div className="flex min-w-0 items-start gap-2.5">
                {variant === 'destructive' && (
                  <CircleAlert className="h-4 w-4 shrink-0 text-destructive" aria-hidden />
                )}
                <div className="grid min-w-0 gap-0.5">
                  {title && <ToastTitle>{title}</ToastTitle>}
                  {description && <ToastDescription>{description}</ToastDescription>}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {copyText && <CopyErrorButton text={copyText} />}
                {action}
              </div>
            </ToastBody>
            <ToastClose />
          </Toast>
        );
      })}
      <ToastViewport />
    </ToastProvider>
  );
}
