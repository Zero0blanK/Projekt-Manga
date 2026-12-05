'use client';

import { useRef, useState } from 'react';
import { ClipboardList, Code2, Eye, Loader2 } from 'lucide-react';
import { buildDiagnosticReport } from '@/lib/diagnostics';
import { copyToClipboard } from '@/lib/clipboard';
import { reportError } from '@/lib/report-error';
import { MarkdownPreview } from '@/components/ui/markdown-preview';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

/** Saves the report as a Markdown file — easier to attach to an issue than to paste when
 * it is long. */
function saveReport(report: string): void {
  const url = URL.createObjectURL(new Blob([report], { type: 'text/markdown' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `projekt-manga-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.md`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Produces the pasteable report described in lib/diagnostics.ts.
 *
 * Exists because a local install has no logs anyone but the user can see: without this,
 * every bug report is "it doesn't work" from a machine that can't be inspected.
 */
export function DiagnosticReportButton() {
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<string | null>(null);
  const [mode, setMode] = useState<'preview' | 'raw'>('preview');
  const triggerRef = useRef<HTMLButtonElement>(null);

  const review = async () => {
    setBusy(true);
    try {
      setReport(await buildDiagnosticReport());
      setMode('preview');
    } catch (error) {
      // buildDiagnosticReport tolerates each source failing individually, so reaching here
      // means something unexpected. Still worth surfacing rather than leaving a dead button.
      reportError(error, "Couldn't build the diagnostic report.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => void review()}
        disabled={busy}
        className="inline-flex items-center gap-2 rounded-full border border-border/60 px-3.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-surface/60 disabled:opacity-60"
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <ClipboardList className="h-3.5 w-3.5" />
        )}
        {busy ? 'Collecting…' : 'Review diagnostic report'}
      </button>
      <Dialog open={report !== null} onOpenChange={(open) => !open && setReport(null)}>
        <DialogContent
          className="max-h-[85vh] overflow-y-auto sm:max-w-3xl"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            triggerRef.current?.focus();
          }}
        >
          <DialogHeader>
            <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
              <DialogTitle>Review diagnostic report</DialogTitle>
              <div
                role="group"
                aria-label="Report view mode"
                className="inline-flex items-center rounded-full border border-border/60 bg-surface/40 p-0.5 text-xs"
              >
                <button
                  type="button"
                  aria-pressed={mode === 'preview'}
                  onClick={() => setMode('preview')}
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-medium transition ${
                    mode === 'preview'
                      ? 'bg-primary text-primary-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Eye className="h-3 w-3" aria-hidden="true" />
                  Preview
                </button>
                <button
                  type="button"
                  aria-pressed={mode === 'raw'}
                  onClick={() => setMode('raw')}
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-medium transition ${
                    mode === 'raw'
                      ? 'bg-primary text-primary-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Code2 className="h-3 w-3" aria-hidden="true" />
                  Markdown
                </button>
              </div>
            </div>
            <DialogDescription>
              Check this report before copying or sharing it. It focuses on application health —
              recent errors, failed requests, extension engine and source status, and scrubbed app
              logs — with passwords, tokens, cookies, account names, and hardware fingerprints
              excluded.
            </DialogDescription>
          </DialogHeader>
          {mode === 'preview' ? (
            <MarkdownPreview
              ariaLabel="Diagnostic report preview"
              content={report ?? ''}
              className="max-h-[50vh] min-h-[45vh]"
            />
          ) : (
            <Textarea
              aria-label="Diagnostic report contents"
              readOnly
              value={report ?? ''}
              className="min-h-[45vh] font-mono text-xs"
            />
          )}
          <DialogFooter>
            <button
              type="button"
              onClick={() => setReport(null)}
              className="rounded-md border border-border px-4 py-2 text-sm text-foreground hover:bg-muted"
            >
              Close
            </button>
            <button
              type="button"
              disabled={!report}
              onClick={() => report && saveReport(report)}
              className="rounded-md border border-border px-4 py-2 text-sm text-foreground hover:bg-muted disabled:opacity-50"
            >
              Save as file
            </button>
            <button
              type="button"
              disabled={!report}
              onClick={() => report && void copyToClipboard(report, 'Diagnostic report copied.')}
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              Copy report
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
