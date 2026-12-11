'use client';

import { useEffect } from 'react';
import { ToastAction } from '@/components/ui/toast';
import type { Manga } from '@/lib/manga-data';
import { queryClient, queryKeys } from '@/lib/query-client';
import { getSourceHealth, onRequestFailure, type SourceHealth } from '@projekt-manga/api-client';
import { toast } from '@/hooks/use-toast';
import { getSetting } from '@/lib/app-store';
import {
  AUTO_OPEN_CHALLENGE_SETTING,
  CHALLENGE_REQUIRED,
  sourceIdFromPath,
} from '@/lib/source-browser';
import {
  canCheckSources,
  getSourceCheck,
  startSourceCheck,
  type SourceCheckState,
} from '@/lib/source-check';
import { checkSourcesOnStartup, queueSourceCheck } from '@/lib/source-check-queue';

/** How often source health is read for checks met in the background. */
const HEALTH_POLL_MS = 60_000;

/** Whether the page open now is a title of this source. Discover's own list isn't counted:
 * it shows the check in place (SourceChallengeNotice). */
function titleOpenFrom(sourceId: string): boolean {
  const [page, ...rest] = window.location.pathname
    .split('/')
    .filter(Boolean)
    .map(decodeURIComponent);
  if (page === 'discover' || (page === 'anime' && rest[0] === 'discover'))
    return rest.includes(sourceId);
  if (!['manga', 'anime', 'reader', 'watch'].includes(page)) return false;
  return !!queryClient
    .getQueryData<Manga[]>(queryKeys.mangaLibrary)
    ?.some((manga) => manga.id === rest[0] && manga.source === sourceId);
}

/** Checks already announced. Several ways in can join the same check (start-up's probe
 * also fails on the check, and health records it), so each is announced once. Kept outside
 * the component: start-up's check outlives a remount, and the remount's listeners join it. */
const reported = new WeakSet<Promise<SourceCheckState | null>>();

/**
 * On the desktop app, passes a source's browser check (Cloudflare) in the background as
 * soon as the source asks for one, instead of waiting for the reader to press "Open in
 * browser" or paste a cookie. The check runs in a hidden window of the source's own site
 * (lib/source-check.ts) and says nothing, unless it needs a click for the title on screen.
 *
 * Three ways in: start-up, for sources whose saved clearance has run out or soon will
 * (lib/source-check-queue.ts); a request from this window failing on the check; and source
 * health, which also records checks met where no window was looking (a download). All of
 * them run one at a time in that queue, which a library update waits on.
 * Clearances expire, so a source is checked again whenever it asks again, but a check that
 * failed is left alone for a while rather than retried in a loop.
 */
export function SourceChallengeAutoOpen() {
  useEffect(() => {
    if (!canCheckSources()) return;
    const enabled = () => getSetting(AUTO_OPEN_CHALLENGE_SETTING, true) !== false;

    const report = (sourceId: string, run: Promise<SourceCheckState | null>) => {
      if (reported.has(run)) return;
      reported.add(run);
      void run.then((state) => {
        if (state?.status !== 'failed' || !titleOpenFrom(sourceId)) return;
        toast({
          description: state.message,
          action: (
            <ToastAction
              altText="Open the check"
              onClick={() => void startSourceCheck(sourceId, { auto: false })}
            >
              Open
            </ToastAction>
          ),
        });
      });
    };
    const check = (sourceId: string) => {
      if (!enabled()) return;
      report(sourceId, queueSourceCheck(sourceId));
    };

    // Clearances that ran out while the app was closed are renewed now, in the background,
    // before a library update or a visit to the source needs them.
    void checkSourcesOnStartup(report);

    const stopFailures = onRequestFailure((failure) => {
      if (failure.code !== CHALLENGE_REQUIRED) return;
      const sourceId = sourceIdFromPath(failure.path);
      if (sourceId) check(sourceId);
    });

    /** A check met since this source's last check ended, by browsing or updating. */
    const challengedSince = (health: SourceHealth): boolean => {
      const previous = getSourceCheck(health.sourceId);
      const since = previous.status === 'passed' || previous.status === 'failed' ? previous.at : 0;
      return [health.browse, health.update].some(
        (operation) =>
          operation?.lastErrorCode === CHALLENGE_REQUIRED &&
          Date.parse(operation.lastAttemptAt) > since,
      );
    };

    let stopped = false;
    const readHealth = () => {
      if (!enabled()) return;
      getSourceHealth()
        .then((sources) => {
          if (stopped) return;
          for (const health of sources) if (challengedSince(health)) check(health.sourceId);
        })
        // Quiet: this is a background look, and the next one may answer.
        .catch(() => undefined);
    };
    readHealth();
    const timer = setInterval(readHealth, HEALTH_POLL_MS);

    return () => {
      stopped = true;
      stopFailures();
      clearInterval(timer);
    };
  }, []);
  return null;
}
