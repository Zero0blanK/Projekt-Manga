'use client';

import { useEffect, useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ChangelogChanges, ChangelogText } from '@/components/changelog-changes';
import { RELEASES, type Release } from '@/lib/changelog';
import { updateBridge, type UpdateState } from '@/lib/desktop-update';
import { setAppUpdateProgress } from '@/lib/app-update-progress';

const POLL_MS = 2000;
/** While nothing is happening: the desktop app keeps checking, so a release can turn up later. */
const IDLE_POLL_MS = 60_000;

function formatCompactSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

/**
 * Desktop only: when the update check finds a new version, shows its changelog and asks whether
 * to update now, later (asked again next launch) or never for this version. Nothing downloads
 * until "Update now", which closes the prompt: the download goes on in the background, shown
 * by the update dial in the corner (components/app-update-dial.tsx), which then offers
 * "Restart to update". Nothing restarts by itself; an update left for later installs when the
 * app next quits. A download that fails brings the prompt back, with the reason.
 *
 * Polls the desktop bridge rather than subscribing, like Settings → About: the bridge is
 * invoke-only.
 */
export function UpdatePrompt() {
  const [state, setState] = useState<UpdateState | null>(null);
  const [updating, setUpdating] = useState(false);
  const [closedVersion, setClosedVersion] = useState<string | null>(null);

  useEffect(() => {
    const bridge = updateBridge();
    if (!bridge?.dismiss || !bridge.updateNow) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const result = await bridge.getState().catch(() => null);
      if (cancelled) return;
      const next = result?.data ?? null;
      if (next) setState(next);
      if (next && !next.supported) return;
      // A failed download comes back as the same offer, with the reason.
      if (next?.status === 'available' && next.error) setUpdating(false);
      const busy =
        !next ||
        next.status === 'idle' ||
        next.status === 'checking' ||
        !!next.changelogPending ||
        updating;
      timer = setTimeout(poll, busy ? POLL_MS : IDLE_POLL_MS);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // `updating` restarts polling so the download progress keeps moving.
  }, [updating]);

  // While it downloads in the background, the dial in the corner shows how far it got.
  useEffect(() => {
    setAppUpdateProgress(
      updating && state?.availableVersion
        ? {
            version: state.availableVersion,
            percent: state.downloadPercent,
            ready: state.status === 'downloaded',
          }
        : null,
    );
  }, [updating, state?.availableVersion, state?.downloadPercent, state?.status]);
  useEffect(() => () => setAppUpdateProgress(null), []);

  const open =
    !updating &&
    !!state?.prompt &&
    !!state.availableVersion &&
    state.availableVersion !== closedVersion &&
    ['available', 'downloading', 'downloaded'].includes(state.status);
  if (!state || !open) return null;

  const dismiss = (choice: 'later' | 'skip') => {
    setClosedVersion(state.availableVersion);
    void updateBridge()?.dismiss?.(choice);
  };
  const updateNow = () => {
    setUpdating(true);
    void updateBridge()?.updateNow?.();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && dismiss('later')}>
      {/* Only the buttons or Escape answer it; a stray click shouldn't count as "Later". */}
      <DialogContent className="max-w-lg" onInteractOutside={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Version {state.availableVersion} is available</DialogTitle>
          <DialogDescription>
            You have version {state.currentVersion}. Here&apos;s what&apos;s new:
          </DialogDescription>
        </DialogHeader>

        <div
          className="max-h-80 space-y-3 overflow-y-auto rounded-lg border border-border/60 bg-surface/40 p-3 text-sm leading-relaxed"
          tabIndex={0}
          aria-label="Changelog"
        >
          <ReleaseNotes state={state} />
        </div>

        {state.error && (
          <p role="alert" className="text-sm text-destructive">
            {state.error}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => dismiss('skip')}
            className="mr-auto rounded-lg px-3 py-2 text-xs font-medium text-muted-foreground transition hover:text-foreground"
          >
            Skip this version
          </button>
          <button
            type="button"
            onClick={() => dismiss('later')}
            className="rounded-lg border border-border/60 px-4 py-2 text-xs font-medium text-foreground transition hover:bg-accent"
          >
            Later
          </button>
          <button
            type="button"
            onClick={updateNow}
            className="flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground transition hover:opacity-90"
          >
            <Download className="h-3.5 w-3.5" />
            Update now
            {state.updateMode === 'patch' &&
            typeof state.downloadBytes === 'number' &&
            state.downloadBytes > 0
              ? ` (${formatCompactSize(state.downloadBytes)})`
              : ''}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The version on offer's changelog.json entry: fetched from its release tag by the desktop app,
 * or the bundled copy when it already has that version. The GitHub release text is only the
 * fallback, since it carries download tables and install steps meant for the release page.
 */
function ReleaseNotes({ state }: { state: UpdateState }) {
  const entry: Release | undefined =
    state.changelog ?? RELEASES.find((release) => release.version === state.availableVersion);

  if (entry) {
    return (
      <>
        {entry.summary && (
          <p className="text-foreground/90">
            <ChangelogText text={entry.summary} />
          </p>
        )}
        <ChangelogChanges changes={entry.changes} />
        {entry.upgrade && (
          <p className="rounded-md border border-border/60 bg-muted/40 p-2 text-xs text-muted-foreground">
            <ChangelogText text={entry.upgrade} />
          </p>
        )}
      </>
    );
  }

  if (state.changelogPending) {
    return (
      <p className="flex items-center gap-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading what&apos;s new…
      </p>
    );
  }

  return (
    <p className="whitespace-pre-wrap text-foreground/90">
      {state.releaseNotes ?? 'No release notes were published for this version.'}
    </p>
  );
}
