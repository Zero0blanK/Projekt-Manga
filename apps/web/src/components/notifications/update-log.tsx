'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  ChevronDown,
  CircleCheck,
  CircleHelp,
  Clock,
  FileWarning,
  Gauge,
  ScrollText,
  SearchX,
  ServerCrash,
  ShieldAlert,
  ShieldQuestion,
  WifiOff,
  type LucideIcon,
} from 'lucide-react';
import { getUpdateLog, type UpdateLogEntry } from '@projekt-manga/api-client';
import {
  UPDATE_LOG_CATEGORY_HINTS,
  type ContentKind,
  type UpdateLogCategory,
} from '@projekt-manga/types';
import { KIND_META, sourceKindOf } from '@/lib/content-kinds';
import { useSources } from '@/lib/library-store';
import { coverGradient, formatRelative, toDisplaySource } from '@/lib/manga-data';
import { isAborted } from '@/lib/report-error';
import { useLibraryUpdateProgress } from '@/lib/run-library-update';
import { groupUpdateLog, type LogGroup, type LoggedTitle } from '@/lib/update-log';
import { LoadError } from '@/components/load-error';
import { EmptyState, RowList } from '@/components/page-shell';
import { RowListSkeleton } from '@/components/skeletons';

/** The most the server returns. */
const LOG_LIMIT = 500;
/** Titles listed under an opened line before "Show all". */
const VISIBLE_TITLES = 10;

const CATEGORY_ICONS: Record<UpdateLogCategory, LucideIcon> = {
  NETWORK_ERROR: WifiOff,
  TIMEOUT: Clock,
  BLOCKED: ShieldAlert,
  CHALLENGE_REQUIRED: ShieldQuestion,
  RATE_LIMITED: Gauge,
  NOT_FOUND: SearchX,
  PARSE_ERROR: FileWarning,
  UPSTREAM_ERROR: ServerCrash,
  UNCLASSIFIED: CircleHelp,
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function LoggedTitleRow({ title, kind }: { title: LoggedTitle; kind: ContentKind }) {
  const { latest, diagnostic, times } = title;
  const facts = [
    diagnostic?.summary,
    diagnostic?.status !== undefined && `HTTP status ${diagnostic.status}`,
    diagnostic?.url,
    diagnostic?.cause,
  ].filter(Boolean);
  return (
    <li className="py-2.5 text-xs">
      <div className="flex items-baseline justify-between gap-3">
        {latest.manga ? (
          <Link
            href={KIND_META[kind].detailHref(latest.manga.id)}
            className="min-w-0 truncate font-medium text-foreground hover:text-primary"
          >
            {latest.manga.title}
          </Link>
        ) : (
          <span className="min-w-0 text-foreground">{latest.message}</span>
        )}
        <span className="shrink-0 text-muted-foreground">
          {times > 1 && `${times} times, last `}
          {formatRelative(latest.created_at)}
        </span>
      </div>
      {facts.length > 0 && (
        <details className="mt-1 text-muted-foreground">
          <summary className="w-fit cursor-pointer hover:text-foreground pointer-coarse:py-2">
            Details
          </summary>
          <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-background/60 p-2.5 font-mono text-[11px]">
            {facts.join('\n')}
          </pre>
        </details>
      )}
    </li>
  );
}

/** One cause at one source, with the titles it touched behind it. */
function LogLine({
  group,
  sourceId,
  kind,
}: {
  group: LogGroup;
  sourceId: string;
  kind: ContentKind;
}) {
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const problem = group.diagnostic;
  const Icon = problem ? CATEGORY_ICONS[problem.category] : CircleCheck;
  const titles = showAll ? group.titles : group.titles.slice(0, VISIBLE_TITLES);

  return (
    <li>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-start gap-3 p-4 text-left transition hover:bg-accent/30"
      >
        <Icon
          aria-hidden
          className={`mt-0.5 h-4 w-4 shrink-0 ${problem ? 'text-destructive' : 'text-muted-foreground'}`}
        />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-foreground">
            {problem ? problem.reason : `Found new ${KIND_META[kind].units.toLowerCase()}`}
          </span>
          {problem && (
            <span className="mt-0.5 block text-xs text-muted-foreground">
              {UPDATE_LOG_CATEGORY_HINTS[problem.category]}.
            </span>
          )}
          <span className="mt-1 block text-xs text-foreground">
            {plural(group.titles.length, 'title')}, last {formatRelative(group.last)}
          </span>
        </span>
        <ChevronDown
          aria-hidden
          className={`mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {open && (
        <div className="px-4 pb-4 sm:pl-11">
          {problem?.category === 'NOT_FOUND' && (
            <p className="mb-1 text-xs text-muted-foreground">
              Gone from this source for good?{' '}
              <Link
                href={`/migrate?kind=${kind}&source=${encodeURIComponent(sourceId)}`}
                className="text-primary hover:opacity-80"
              >
                Move titles to another source
              </Link>
            </p>
          )}
          <ul className="divide-y divide-border/50">
            {titles.map((title) => (
              <LoggedTitleRow key={title.key} title={title} kind={kind} />
            ))}
          </ul>
          {titles.length < group.titles.length && (
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="mt-2 text-xs font-medium text-primary hover:opacity-80 pointer-coarse:min-h-11"
            >
              Show all {group.titles.length} titles
            </button>
          )}
        </div>
      )}
    </li>
  );
}

/** How the library checks went, per source: what failed and why, then what was found. */
export function UpdateLog() {
  const [log, setLog] = useState<UpdateLogEntry[] | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const updating = useLibraryUpdateProgress() !== null;
  const { sources } = useSources();

  // Read again when an update starts or ends, so its results are here without a reload.
  useEffect(() => {
    const controller = new AbortController();
    setFailure(null);
    getUpdateLog(LOG_LIMIT, controller.signal)
      .then(setLog)
      // Said on the screen itself, so a toast would only repeat it.
      .catch((error: unknown) => {
        if (!isAborted(error)) setFailure(error);
      });
    return () => controller.abort();
  }, [attempt, updating]);

  const groups = useMemo(() => groupUpdateLog(log ?? []), [log]);

  if (!log) {
    return failure ? (
      <LoadError error={failure} onRetry={() => setAttempt((n) => n + 1)}>
        The update log didn&apos;t load.
      </LoadError>
    ) : (
      <RowListSkeleton count={6} thumbnail={false} />
    );
  }

  if (log.length === 0) {
    return (
      <EmptyState icon={ScrollText}>
        Nothing logged yet. New chapters and failed checks show up here after a library update.
      </EmptyState>
    );
  }

  const failing = groups.filter((group) => group.problems.length > 0).length;
  const since = new Date(log[log.length - 1].created_at).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">
        <span className="font-medium text-foreground">
          {failing === 0 ? 'No source had problems' : `${plural(failing, 'source')} had problems`}
        </span>{' '}
        since {since}.
      </p>

      {groups.map(({ sourceId, problems, found }) => {
        const installed = sources.find((source) => source.id === sourceId);
        const kind = installed ? sourceKindOf(installed) : 'manga';
        const name = installed ? toDisplaySource(installed).name : sourceId;
        return (
          <section
            key={sourceId}
            className="space-y-3 lg:grid lg:grid-cols-[14rem_minmax(0,1fr)] lg:gap-6 lg:space-y-0"
          >
            <div className="flex items-center gap-3 lg:sticky lg:top-24 lg:self-start lg:pt-4">
              <span
                aria-hidden
                className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[10px] font-bold text-white"
                style={{ background: coverGradient(sourceId).accent }}
              >
                {name.slice(0, 2).toUpperCase()}
              </span>
              <div className="min-w-0">
                <h2 className="truncate text-sm font-semibold text-foreground">{name}</h2>
                <p className="text-xs text-muted-foreground">
                  {problems.length > 0 ? plural(problems.length, 'problem') : 'No problems'}
                </p>
              </div>
            </div>
            <RowList>
              {[...problems, ...(found ? [found] : [])].map((group) => (
                <LogLine key={group.key} group={group} sourceId={sourceId} kind={kind} />
              ))}
            </RowList>
          </section>
        );
      })}
    </div>
  );
}
