'use client';

import { useEffect, useRef, useState, type ChangeEvent, type MouseEvent, useMemo } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArchiveRestore,
  CheckCircle2,
  GitMerge,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { toast } from '@/hooks/use-toast';
import {
  exportReadingDataFromServer,
  previewRestore as previewServerRestore,
  ApiError,
} from '@projekt-manga/api-client';
import { replaceBackupBodySchema, RESTORE_UPLOAD_LIMIT_BYTES } from '@projekt-manga/schemas';
import { startTrackedRestore, subscribeToRestore, getPendingRestore } from '@/lib/restore-job';
import { parseBackup, previewBackupMerge, type BackupPayload } from '@/lib/backup-validation';
import { useHistory } from '@/lib/shared-queries';
import { ChangePasswordField } from '@/components/settings/change-password-field';
import { Panel, Field, Group, ActionButton, Toggle } from '@/components/settings/field-controls';
import { INCOGNITO_MODE } from '@/lib/incognito';
import { DesktopPrivacyControls } from '@/components/settings/desktop-privacy-controls';
import { actions, setState } from '@/lib/app-store';
import { APP_STATE_STORAGE_KEY } from '@/lib/theme';
import { useCurrentUser, sessionActions } from '@/lib/session-resource';
import { WipeDataDialog } from '@/components/settings/wipe-data-dialog';
import { ContentPrivacyControls } from '@/components/discover/content-privacy';
import { profileSettingsForExport, profileSettingsForImport } from '@/lib/profile-settings';
import { queryClient, queryKeys } from '@/lib/query-client';
import { useMangaLibrary } from '@/lib/library-store';
import { AutomaticBackups } from '@/components/settings/automatic-backups';
import { ExternalImport } from '@/components/settings/external-backup-import';
import type { ReadingDataExport } from '@projekt-manga/types';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';

/** Saves a JSON document through a temporary link — browsers have no other way to hand a
 * generated file to the reader. */
function saveJson(payload: unknown, fileName: string) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  // Must be attached before click(): Firefox ignores clicks on detached anchors.
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  // click() only starts the download; revoking in the same tick can cancel it. Deferring one
  // tick lets the browser take over the blob.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** This profile's preferences, in the shape a restore reads back. Only the browser has
 * them, so they are merged into the server's export here. */
function exportableSettings(owner: string) {
  try {
    const stored = JSON.parse(localStorage.getItem(APP_STATE_STORAGE_KEY) ?? 'null');
    return stored
      ? {
          ...stored,
          profileOwner: owner,
          settings: profileSettingsForExport(stored.settings ?? {}, owner),
        }
      : null;
  } catch {
    return null;
  }
}

/** Everything the app holds about you, in one file: the library, per-title shelf and
 * bookmark state, reading history, and the download queue, built by the server. Local
 * preferences ride along so a restore can put the app back the way it was. */
async function exportReadingData(owner: string) {
  const verifyOwner = () => {
    if (
      (queryClient.getQueryData<{ id: string } | null>(queryKeys.session)?.id ?? 'anonymous') !==
      owner
    )
      throw new Error('The account changed. Export again from the current profile.');
  };
  verifyOwner();
  const payload = await exportReadingDataFromServer(owner);
  verifyOwner();
  saveJson(
    { ...payload, settings: exportableSettings(owner) },
    `projekt-manga-export-${new Date().toISOString().slice(0, 10)}.json`,
  );
}

type RestoreMode = 'merge' | 'replace';

function importableSettings(
  value: BackupPayload['settings'],
  owner: string,
): Record<string, string | number | boolean> {
  const raw = value?.settings;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const settings = Object.fromEntries(
    Object.entries(raw).filter(
      (entry): entry is [string, string | number | boolean] =>
        typeof entry[1] === 'string' ||
        typeof entry[1] === 'number' ||
        typeof entry[1] === 'boolean',
    ),
  );
  return profileSettingsForImport(
    settings,
    owner,
    typeof value.profileOwner === 'string' ? value.profileOwner : undefined,
  );
}

export function PrivacyPanel() {
  const [exporting, setExporting] = useState(false);
  const [backup, setBackup] = useState<BackupPayload | null>(null);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [restorePending, setRestorePending] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const importInput = useRef<HTMLInputElement | null>(null);
  const restoreTrigger = useRef<HTMLButtonElement | null>(null);
  const { user, loading: sessionLoading } = useCurrentUser();
  const { manga: currentLibrary, loading: libraryLoading } = useMangaLibrary();
  const [serverPreview, setServerPreview] = useState<Awaited<
    ReturnType<typeof previewServerRestore>
  > | null>(null);
  const [serverPreviewMode, setServerPreviewMode] = useState<RestoreMode | null>(null);
  const [serverPreviewError, setServerPreviewError] = useState<string | null>(null);

  // What a merge would keep: only asked for once there's a backup to compare with.
  const historyPreview = useHistory({ enabled: !!backup });
  const historyPreviewUnavailable = !!backup && historyPreview.isError;
  const currentHistory = useMemo(
    () =>
      backup && historyPreview.data
        ? historyPreview.data.map(({ source, manga_slug, chapter_id, source_chapter_key }) => ({
            source,
            manga_slug,
            chapter_id,
            source_chapter_key,
          }))
        : null,
    [backup, historyPreview.data],
  );

  useEffect(() => {
    if (!backup || !restoreOpen || sessionLoading) {
      setServerPreview(null);
      setServerPreviewMode(null);
      setServerPreviewError(null);
      return;
    }
    const controller = new AbortController();
    setServerPreview(null);
    setServerPreviewMode(null);
    setServerPreviewError(null);
    const mode: RestoreMode = confirmReplace ? 'replace' : 'merge';
    void previewServerRestore(
      {
        expectedUserId: user?.id ?? null,
        version: backup.version,
        manga: backup.manga,
        library: backup.library,
        history: backup.history,
        mode,
      },
      controller.signal,
    ).then(
      (preview) => {
        if (!controller.signal.aborted) {
          setServerPreview(preview);
          setServerPreviewMode(mode);
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setServerPreviewError(
            error instanceof Error ? error.message : 'Server comparison failed.',
          );
        }
      },
    );
    return () => controller.abort();
  }, [backup, confirmReplace, restoreOpen, sessionLoading, user?.id]);

  useEffect(() => {
    if (sessionLoading) return;
    const refresh = () =>
      setRestorePending(getPendingRestore()?.owner === (user?.id ?? 'anonymous'));
    refresh();
    return subscribeToRestore(refresh, ['started', 'finished']);
  }, [sessionLoading, user?.id]);

  // AlertDialogAction closes the dialog on click, which would hide the "Deleting…" state before
  // the request settles. The dialog is controlled and closed only after the request finishes.
  const deleteAccount = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (!deletePassword) {
      setDeleteError('Enter your password to confirm.');
      return;
    }
    setDeleting(true);
    setDeleteError(null);
    sessionActions
      .deleteAccount(deletePassword)
      .then(() => {
        toast({ description: 'Account deleted.' });
        window.location.reload();
      })
      .catch((error: unknown) => {
        setDeleting(false);
        // A wrong password keeps the dialog open so it can be retyped.
        if (error instanceof ApiError && error.status === 401) {
          setDeleteError('That password is not correct.');
          return;
        }
        toast({ description: "Couldn't delete the account — try again." });
        setDeleteDialogOpen(false);
      });
  };

  const requestExport = () => {
    if (exporting) return;
    setExporting(true);
    exportReadingData(user?.id ?? 'anonymous')
      .then(() => toast({ description: 'Export downloaded.' }))
      .catch(() => toast({ description: "Couldn't export your data — try again." }))
      .finally(() => setExporting(false));
  };

  const resetPreferences = () => {
    actions.resetAll();
    toast({
      description: 'Preferences reset to defaults. Your library and history are untouched.',
    });
  };

  const mergePreview = backup
    ? previewBackupMerge(backup, currentLibrary, currentHistory ?? [])
    : null;

  const chooseBackup = () => importInput.current?.click();

  const readBackup = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset immediately so choosing the same file after correcting it still fires change.
    event.target.value = '';
    if (!file) return;
    if (file.size > RESTORE_UPLOAD_LIMIT_BYTES) {
      toast({ description: 'That export is too large to load safely in the browser.' });
      return;
    }
    void file
      .text()
      .then((text) => JSON.parse(text) as unknown)
      .then(openRestore, () => toast({ description: "Couldn't read that export." }));
  };

  /** Validates a backup — an imported file or a server backup — and opens the restore
   * preview for it. Nothing is applied until the dialog is confirmed. */
  const openRestore = (raw: unknown) =>
    Promise.resolve()
      .then(() => parseBackup(raw))
      .then((parsed) => {
        setBackup(parsed);
        setConfirmReplace(false);
        setRestoreOpen(true);
      })
      .catch((error) =>
        toast({
          description: error instanceof Error ? error.message : "Couldn't read that export.",
        }),
      );

  /** A server backup carries no preferences, so this profile's current ones are added to
   * the download, as with a manual export. */
  const downloadServerBackup = (payload: ReadingDataExport, fileName: string) => {
    const owner = user?.id ?? 'anonymous';
    saveJson({ ...payload, settings: payload.settings ?? exportableSettings(owner) }, fileName);
  };

  const restore = (mode: RestoreMode, event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (!backup || restoring || sessionLoading) return;
    setRestoring(true);
    const jobId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : (() => {
            const bytes = new Uint8Array(16);
            crypto.getRandomValues(bytes);
            bytes[6] = (bytes[6] & 0x0f) | 0x40;
            bytes[8] = (bytes[8] & 0x3f) | 0x80;
            const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
            return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
          })();
    const recoveryExport =
      mode === 'replace'
        ? exportReadingData(user?.id ?? 'anonymous').catch(() => {
            throw new Error("Couldn't prepare a recovery export. Your data was not changed.");
          })
        : Promise.resolve();
    void recoveryExport
      .then(async () => {
        const parsed = replaceBackupBodySchema.safeParse({
          jobId,
          mode,
          expectedUserId: user?.id ?? null,
          version: backup.version,
          manga: backup.manga,
          library: backup.library,
          history: backup.history,
        });
        if (!parsed.success)
          throw new Error('This export cannot be restored safely. No data was changed.');
        if (new Blob([JSON.stringify(parsed.data)]).size > RESTORE_UPLOAD_LIMIT_BYTES) {
          const limitMiB = Math.round(RESTORE_UPLOAD_LIMIT_BYTES / (1024 * 1024));
          throw new Error(
            `The restore request exceeds the ${limitMiB} MiB limit. No data was changed.`,
          );
        }
        await startTrackedRestore(
          {
            id: jobId,
            mode,
            owner: user?.id ?? 'anonymous',
            settings: importableSettings(backup.settings, user?.id ?? 'anonymous'),
            skippedDownloads: backup.downloads?.length ?? 0,
          },
          parsed.data,
        );
        return null;
      })
      .then((result) => {
        if (!result) {
          toast({
            description:
              'Restoring in the background. Keep reading or watching if you like: anything you open meanwhile is kept, and the library refreshes when it finishes.',
          });
          setRestoreOpen(false);
          setBackup(null);
          return;
        }
        const { restoredManga, restoredHistory, restoredProgress, skippedDownloads } = result;
        const downloadNote = skippedDownloads > 0 ? ' Downloaded files were not restored.' : '';
        toast({
          description: `Restored ${restoredManga} title${restoredManga === 1 ? '' : 's'}, ${restoredProgress} saved positions, and ${restoredHistory} history entries.${downloadNote}`,
        });
        setRestoreOpen(false);
        setBackup(null);
      })
      .catch((error) => {
        toast({
          description: error instanceof Error ? error.message : "Couldn't restore that export.",
        });
      })
      .finally(() => setRestoring(false));
  };

  return (
    <div className="space-y-6">
      <Panel
        title="Private sessions"
        subtitle="What reading and watching leave behind on this device"
      >
        <Field
          label="Incognito mode"
          hint="No history, saved progress or tracker updates while it's on; also the mask in the header"
        >
          <Toggle settingKey={INCOGNITO_MODE} />
        </Field>
        <DesktopPrivacyControls />
      </Panel>
      <Panel title="Content privacy" subtitle="Independent preferences for this profile">
        <ContentPrivacyControls />
      </Panel>
      <Panel title="Your data" subtitle="Browser preferences and self-hosted server data">
        <div className="border-l-2 border-border pl-3.5 py-0.5 text-xs leading-relaxed text-muted-foreground">
          Projekt Manga runs against your configured server. Your library, history, and downloads
          are stored there; preferences are kept in this browser. Desktop also keeps an offline
          copy. There is no analytics or telemetry in this build.
          <p className="mt-2">
            Exports include the current profile's preferences. Importing applies those preferences
            to the selected profile and keeps other profiles' preferences.
          </p>
        </div>

        <Field
          label="Export your data"
          hint="Library, history and preferences as JSON, without CBZ files"
        >
          <ActionButton onClick={requestExport} disabled={exporting}>
            {exporting ? 'Exporting…' : 'Download export'}
          </ActionButton>
        </Field>

        <Group label="Reset" />
        <Field
          label="Reset preferences"
          hint="Theme, reader, player and layout options; your library is kept"
        >
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <button
                type="button"
                className="rounded-lg border border-border/60 px-3 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent"
              >
                Reset preferences
              </button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Reset all preferences?</AlertDialogTitle>
                <AlertDialogDescription>
                  Theme, accent, reader and player settings, custom categories, and layout choices
                  go back to their defaults. Your library, history, and downloaded files are not
                  affected.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={resetPreferences}>Reset</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </Field>
        <Field label="Wipe selected data" hint="Remove library entries, history or downloads">
          <WipeDataDialog />
        </Field>
      </Panel>

      <Panel title="Restore and account" subtitle="Bring back a previous export safely">
        {restorePending && (
          <p
            role="status"
            className="rounded-lg border border-border/60 bg-accent/30 px-3 py-2 text-xs text-foreground"
          >
            A backup restore is running in the background. You can leave this page; the result will
            appear when it finishes.
          </p>
        )}
        <Field label="Import a backup" hint="Merge with or replace your current data">
          <>
            <input
              ref={importInput}
              type="file"
              accept="application/json,.json"
              onChange={readBackup}
              className="hidden"
            />
            <button
              type="button"
              ref={restoreTrigger}
              onClick={chooseBackup}
              disabled={restorePending}
              className="rounded-lg border border-border/60 px-3 py-1.5 text-xs font-medium text-foreground transition hover:bg-accent disabled:opacity-50"
            >
              Choose export
            </button>
          </>
        </Field>
        {!sessionLoading && (
          <ExternalImport
            owner={user?.id ?? 'anonymous'}
            expectedUserId={user?.id ?? null}
            disabled={restorePending}
          />
        )}
        {!sessionLoading && (
          <AutomaticBackups
            owner={user?.id ?? 'anonymous'}
            disabled={restorePending}
            onRestore={(payload) => void openRestore(payload)}
            onDownload={downloadServerBackup}
          />
        )}
        <AlertDialog open={restoreOpen} onOpenChange={(open) => !restoring && setRestoreOpen(open)}>
          <AlertDialogContent
            className="flex max-h-[88dvh] w-[calc(100vw-2rem)] max-w-2xl flex-col gap-0 overflow-hidden rounded-2xl border-border/70 p-0 sm:rounded-2xl"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              restoreTrigger.current?.focus();
            }}
          >
            <div className="shrink-0 border-b border-border/55 bg-card/45 px-6 py-4">
              <div className="flex items-start gap-3.5">
                <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-primary/25 bg-primary/10 text-primary">
                  <ArchiveRestore className="h-5 w-5" aria-hidden="true" />
                </div>
                <AlertDialogHeader className="min-w-0 flex-1 space-y-1 text-left">
                  <AlertDialogTitle className="text-base font-semibold tracking-tight">
                    Restore this backup?
                  </AlertDialogTitle>
                  <AlertDialogDescription className="text-xs leading-relaxed">
                    Merge adds missing titles and history without removing existing data. Replace
                    downloads a safety export first, then swaps your library and history in one
                    transaction.
                  </AlertDialogDescription>
                </AlertDialogHeader>
              </div>
            </div>

            {backup && (
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-6 py-5">
                {/* Backup contents summary */}
                <section aria-label="Backup contents" className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                      Backup contents
                    </h3>
                    {(backup.downloads?.length ?? 0) > 0 && (
                      <span className="rounded-md border border-border/60 bg-surface/50 px-2 py-0.5 text-[11px] text-muted-foreground">
                        {backup.downloads?.length} downloaded file
                        {backup.downloads?.length === 1 ? '' : 's'} not recreated
                      </span>
                    )}
                  </div>
                  <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    <div className="rounded-xl border border-border/55 bg-surface/45 px-3.5 py-2.5">
                      <dt className="text-[11px] font-medium text-muted-foreground">Titles</dt>
                      <dd className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                        {backup.manga.length}
                      </dd>
                    </div>
                    <div className="rounded-xl border border-border/55 bg-surface/45 px-3.5 py-2.5">
                      <dt className="text-[11px] font-medium text-muted-foreground">
                        Chapters &amp; ep.
                      </dt>
                      <dd className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                        {backup.manga.reduce((total, title) => total + title.chapters.length, 0)}
                      </dd>
                    </div>
                    <div className="rounded-xl border border-border/55 bg-surface/45 px-3.5 py-2.5">
                      <dt className="text-[11px] font-medium text-muted-foreground">
                        Shelf states
                      </dt>
                      <dd className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                        {backup.library.length}
                      </dd>
                    </div>
                    <div className="rounded-xl border border-border/55 bg-surface/45 px-3.5 py-2.5">
                      <dt className="text-[11px] font-medium text-muted-foreground">History</dt>
                      <dd className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                        {backup.history.length}
                      </dd>
                    </div>
                  </dl>
                </section>

                {/* Merge vs Replace comparison cards */}
                <div className="grid gap-3 sm:grid-cols-2">
                  <section className="flex flex-col rounded-xl border border-emerald-500/25 bg-emerald-500/[0.04] p-3.5">
                    <div className="flex items-center gap-2">
                      <GitMerge
                        className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                        aria-hidden="true"
                      />
                      <h3 className="text-xs font-semibold text-foreground">Merge estimate</h3>
                      <span className="ml-auto rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                        Safe
                      </span>
                    </div>
                    {libraryLoading ? (
                      <p className="mt-2.5 inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        Checking current library…
                      </p>
                    ) : mergePreview ? (
                      <dl className="mt-2.5 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-xs">
                        <dt className="text-muted-foreground">New titles added</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          +{mergePreview.addedTitles}
                        </dd>
                        <dt className="text-muted-foreground">Existing titles kept</dt>
                        <dd className="tabular-nums text-muted-foreground">
                          {mergePreview.matchingTitles}
                        </dd>
                        <dt className="text-muted-foreground">History added</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {currentHistory ? `+${mergePreview.addedHistory}` : 'Unknown'}
                        </dd>
                        <dt className="text-muted-foreground">Duplicate history skipped</dt>
                        <dd className="tabular-nums text-muted-foreground">
                          {currentHistory ? mergePreview.retainedHistory : 'Unknown'}
                        </dd>
                        {(mergePreview.skippedChapters > 0 ||
                          mergePreview.skippedLibraryStates > 0) && (
                          <>
                            <dt className="text-muted-foreground">
                              Chapters / shelves already present
                            </dt>
                            <dd className="tabular-nums text-muted-foreground">
                              {mergePreview.skippedChapters} / {mergePreview.skippedLibraryStates}
                            </dd>
                          </>
                        )}
                      </dl>
                    ) : (
                      <p className="mt-2.5 text-xs text-muted-foreground">
                        Checking current reading history…
                      </p>
                    )}
                    {!libraryLoading && !currentHistory && (
                      <p className="mt-2 text-[11px] leading-snug text-muted-foreground">
                        {historyPreviewUnavailable
                          ? 'History overlap could not be checked; duplicates are resolved on the server.'
                          : 'Checking current reading history…'}
                      </p>
                    )}
                  </section>

                  <section
                    className={`flex flex-col rounded-xl border p-3.5 transition ${
                      confirmReplace
                        ? 'border-destructive/50 bg-destructive/10 ring-1 ring-destructive/25'
                        : 'border-destructive/25 bg-destructive/[0.03]'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <RefreshCw className="h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
                      <h3 className="text-xs font-semibold text-foreground">Replace outcome</h3>
                      <span className="ml-auto rounded-full bg-destructive/15 px-2 py-0.5 text-[10px] font-medium text-destructive">
                        Destructive
                      </span>
                    </div>
                    <p className="mt-2.5 text-xs leading-relaxed text-muted-foreground">
                      Clears your current library membership and history, then restores{' '}
                      <strong className="font-medium tabular-nums text-foreground">
                        {backup.manga.length}
                      </strong>{' '}
                      titles and{' '}
                      <strong className="font-medium tabular-nums text-foreground">
                        {backup.history.length}
                      </strong>{' '}
                      history entries.
                      {currentHistory && (
                        <>
                          {' '}
                          Currently holds {currentLibrary.length} titles and {currentHistory.length}{' '}
                          history entries.
                        </>
                      )}
                    </p>
                    {confirmReplace && (
                      <p className="mt-2.5 flex items-start gap-1.5 rounded-lg bg-destructive/15 px-2.5 py-1.5 text-[11px] font-medium text-destructive">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        Click Confirm replace below to download a recovery copy and overwrite your
                        data.
                      </p>
                    )}
                  </section>
                </div>

                {/* Server catalog comparison */}
                <section
                  aria-live="polite"
                  className="rounded-xl border border-border/55 bg-surface/35 px-4 py-3 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">Server catalog comparison</span>
                    {serverPreview && (
                      <span className="rounded-md bg-muted/70 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                        {serverPreviewMode} mode
                      </span>
                    )}
                  </div>
                  {serverPreview ? (
                    <>
                      <dl className="mt-2.5 grid grid-cols-3 gap-2">
                        <div className="rounded-lg bg-background/60 px-2.5 py-1.5">
                          <dt className="text-[11px] text-muted-foreground">In catalog</dt>
                          <dd className="font-semibold tabular-nums text-foreground">
                            {serverPreview.matchingTitles}
                          </dd>
                        </div>
                        <div className="rounded-lg bg-background/60 px-2.5 py-1.5">
                          <dt className="text-[11px] text-muted-foreground">To import</dt>
                          <dd className="font-semibold tabular-nums text-primary">
                            {serverPreview.importedTitles}
                          </dd>
                        </div>
                        <div className="rounded-lg bg-background/60 px-2.5 py-1.5">
                          <dt className="text-[11px] text-muted-foreground">Catalog diffs</dt>
                          <dd className="font-semibold tabular-nums text-foreground">
                            {serverPreview.catalogRowsUpdated}
                          </dd>
                        </div>
                      </dl>
                      {serverPreview.catalogUpdateExamples.length > 0 && (
                        <p className="mt-2 truncate text-[11px] text-muted-foreground">
                          Updated shared catalog titles:{' '}
                          {serverPreview.catalogUpdateExamples.join(', ')}
                        </p>
                      )}
                    </>
                  ) : serverPreviewError ? (
                    <p className="mt-1.5 flex items-center gap-1.5 text-amber-700 dark:text-amber-300">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      Server comparison unavailable: {serverPreviewError}
                    </p>
                  ) : (
                    <p className="mt-1.5 flex items-center gap-1.5 text-muted-foreground">
                      <Loader2
                        className="h-3.5 w-3.5 animate-spin text-primary"
                        aria-hidden="true"
                      />
                      Comparing with the current server catalog…
                    </p>
                  )}
                </section>
              </div>
            )}

            <AlertDialogFooter className="shrink-0 flex-row items-center justify-between gap-2 border-t border-border/55 bg-card/45 px-6 py-3.5 sm:justify-between">
              <AlertDialogCancel
                disabled={restoring}
                className="mt-0 h-9 rounded-lg px-3.5 text-xs"
              >
                Cancel
              </AlertDialogCancel>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {!confirmReplace && (
                  <button
                    type="button"
                    onClick={(event) => restore('merge', event)}
                    disabled={
                      restoring ||
                      sessionLoading ||
                      (serverPreviewError === null && serverPreviewMode !== 'merge')
                    }
                    className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {restoring ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {restoring ? 'Restoring…' : 'Merge backup'}
                  </button>
                )}
                {confirmReplace ? (
                  <>
                    <button
                      type="button"
                      onClick={() => setConfirmReplace(false)}
                      disabled={restoring}
                      className="h-9 cursor-pointer rounded-lg border border-border/60 px-3 text-xs font-medium text-foreground transition hover:bg-accent disabled:opacity-50"
                    >
                      Back
                    </button>
                    <AlertDialogAction
                      onClick={(event) => restore('replace', event)}
                      disabled={
                        restoring ||
                        sessionLoading ||
                        (serverPreviewError === null && serverPreviewMode !== 'replace')
                      }
                      className="h-9 rounded-lg bg-destructive px-4 text-xs font-semibold text-destructive-foreground hover:bg-destructive/90"
                    >
                      Confirm replace
                    </AlertDialogAction>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmReplace(true)}
                    disabled={restoring || sessionLoading}
                    className="h-9 cursor-pointer rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 text-xs font-medium text-destructive transition hover:bg-destructive/20 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Replace current data…
                  </button>
                )}
              </div>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        {user && <ChangePasswordField />}
        {user ? (
          <Field label="Delete account" hint="Permanently deletes your account and its data">
            <AlertDialog
              open={deleteDialogOpen}
              onOpenChange={(open) => {
                if (deleting) return;
                setDeleteDialogOpen(open);
                setDeletePassword('');
                setDeleteError(null);
              }}
            >
              <AlertDialogTrigger asChild>
                <button
                  type="button"
                  className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs font-medium text-destructive transition hover:bg-destructive/20"
                >
                  Delete account
                </button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete your account?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This permanently deletes {user.email}, your synced library, progress, and
                    history from the server. This can&apos;t be undone. Any device signed into this
                    account keeps its own local data until it syncs again.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <label className="grid gap-1.5 text-xs text-muted-foreground">
                  Password
                  <input
                    type="password"
                    autoComplete="current-password"
                    value={deletePassword}
                    onChange={(event) => {
                      setDeletePassword(event.target.value);
                      setDeleteError(null);
                    }}
                    aria-invalid={deleteError ? true : undefined}
                    aria-describedby={deleteError ? 'delete-account-error' : undefined}
                    className="rounded-lg border border-border/60 bg-surface/40 px-3 py-2 text-sm text-foreground outline-none focus:border-primary/50"
                  />
                </label>
                {deleteError && (
                  <p id="delete-account-error" role="alert" className="text-xs text-destructive">
                    {deleteError}
                  </p>
                )}
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={deleteAccount} disabled={deleting}>
                    {deleting ? 'Deleting…' : 'Delete account'}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </Field>
        ) : (
          <Field label="Delete account" hint="Sign in from the Profile tab first" disabled>
            <span className="text-xs text-muted-foreground">Not applicable</span>
          </Field>
        )}
      </Panel>
    </div>
  );
}
