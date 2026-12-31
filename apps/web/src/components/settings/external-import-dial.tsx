'use client';

import { useEffect } from 'react';
import { ProgressDial } from '@/components/progress-dial';
import {
  cancelExternalImport,
  resumePersistedExternalImport,
  useExternalImportProgress,
} from '@/lib/external-backup/import-runner';
import { useCurrentUser } from '@/lib/session-resource';

/**
 * Live progress for a background Tachiyomi/Mihon backup import, rendered in the
 * bottom-right corner alongside `LibraryUpdateDial` so the reader can browse their
 * Library and watch titles appear in real time instead of being blocked in a modal.
 * Also resumes any interrupted import from IndexedDB after a page refresh.
 */
export function ExternalImportDial() {
  const { user, loading: sessionLoading } = useCurrentUser();
  const owner = user?.id ?? 'anonymous';
  useEffect(() => {
    if (sessionLoading) return;
    void resumePersistedExternalImport(owner);
  }, [owner, sessionLoading]);

  const progress = useExternalImportProgress();
  if (!progress) return null;

  const { phase, done, total, added, currentTitle } = progress;
  const fraction =
    (phase === 'fetching' || phase === 'searching') && total > 0
      ? Math.min(1, done / total)
      : phase === 'importing'
        ? 0.35
        : 0.1;

  const statusText =
    phase === 'resolving'
      ? 'Preparing backup'
      : phase === 'fetching'
        ? `Fetching details ${done}/${total}`
        : phase === 'importing'
          ? 'Adding matched titles'
          : `Searching ${done}/${total}`;

  return (
    <ProgressDial
      id="external-import"
      name="backup import"
      fraction={fraction}
      status={
        <>
          {statusText}
          {added > 0 && <span className="ml-1.5 font-normal text-primary">{added} added</span>}
        </>
      }
      detail={currentTitle}
      onStop={cancelExternalImport}
      stopLabel="Stop backup import"
    />
  );
}
