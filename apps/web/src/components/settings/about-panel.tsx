'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { getHealth, getApiBaseUrl } from '@projekt-manga/api-client';
import { Panel, Field, Group } from '@/components/settings/field-controls';
import { DiagnosticReportButton } from '@/components/settings/diagnostic-report-button';
import { UpdateControls } from '@/components/settings/update-controls';
import {
  CloseToTrayControl,
  StartupBackgroundControl,
} from '@/components/settings/startup-background-control';
import { SharedStorageControl } from '@/components/settings/shared-storage-control';
import { CURRENT_RELEASE, RELEASES } from '@/lib/changelog';
import { desktopBridge } from '@/lib/desktop-bridge';
import { formatRelative } from '@/lib/manga-data';
import { CheckCircle2, XCircle, Loader2, ExternalLink, Heart } from 'lucide-react';

/** The project's public repository; matches the `publish` block in apps/desktop/electron-builder.yml. */
const REPOSITORY_URL = 'https://github.com/Zero0blanK/Projekt-Manga';
/** The only funding link; .github/FUNDING.yml lists the same account. */
const SPONSOR_URL = 'https://github.com/sponsors/Zero0blanK';

const RESOURCE_LINKS = [
  {
    label: 'Source code',
    hint: 'The repository this build was made from',
    href: REPOSITORY_URL,
  },
  {
    label: 'Report a problem',
    hint: 'Open an issue and paste the diagnostic report',
    href: `${REPOSITORY_URL}/issues/new`,
  },
  {
    label: 'Releases',
    hint: 'Every release and what changed',
    href: `${REPOSITORY_URL}/releases`,
  },
];

const baseCredits: ReadonlyArray<readonly [string, string]> = [
  ['Framework', 'Next.js + React 19'],
  ['Styling', 'Tailwind CSS 4'],
  ['Components', 'shadcn/ui'],
  ['Icons', 'Lucide'],
];

type Health = { state: 'checking' | 'ok' | 'down'; checkedAt?: string };

/** Liveness check against GET /api/health. */
function ServerStatus() {
  const [health, setHealth] = useState<Health>({ state: 'checking' });
  const [baseUrl, setBaseUrl] = useState('');
  const controllerRef = useRef<AbortController | null>(null);

  const check = useCallback(() => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setHealth((prev) => ({ state: 'checking', checkedAt: prev.checkedAt }));
    getHealth(controller.signal)
      .then(() => {
        if (!controller.signal.aborted) {
          setHealth({ state: 'ok', checkedAt: new Date().toISOString() });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setHealth({ state: 'down', checkedAt: new Date().toISOString() });
        }
      });
  }, []);

  // getApiBaseUrl() reads process.env at call time; running it in an effect keeps the
  // server render and the first client render identical.
  useEffect(() => {
    setBaseUrl(getApiBaseUrl());
    check();
    return () => {
      controllerRef.current?.abort();
    };
  }, [check]);

  const label =
    health.state === 'checking' ? 'Checking…' : health.state === 'ok' ? 'Connected' : 'Unreachable';
  const Icon =
    health.state === 'checking' ? Loader2 : health.state === 'ok' ? CheckCircle2 : XCircle;
  const tone =
    health.state === 'checking'
      ? 'text-muted-foreground'
      : health.state === 'ok'
        ? 'text-primary'
        : 'text-destructive';

  return (
    <>
      <Field
        label="Server"
        hint={health.checkedAt ? `Last checked ${formatRelative(health.checkedAt)}` : undefined}
      >
        <div className="flex items-center gap-3">
          <span className={`flex items-center gap-1.5 text-xs ${tone}`}>
            <Icon className={`h-3.5 w-3.5 ${health.state === 'checking' ? 'animate-spin' : ''}`} />
            {label}
          </span>
          <button
            type="button"
            onClick={check}
            disabled={health.state === 'checking'}
            className="rounded-lg border border-border/60 px-2.5 py-1 text-[11px] text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            Re-check
          </button>
        </div>
      </Field>
      <Field label="API endpoint" hint="Set with NEXT_PUBLIC_API_URL">
        <span className="max-w-64 truncate font-mono text-xs text-muted-foreground">
          {baseUrl || '—'}
        </span>
      </Field>
    </>
  );
}

export function AboutPanel() {
  const [isDesktop, setIsDesktop] = useState(false);

  useEffect(() => {
    setIsDesktop(desktopBridge() !== null);
  }, []);

  const credits: ReadonlyArray<readonly [string, string]> = [
    ...baseCredits,
    ['Server', isDesktop ? 'Rust (pm-server)' : 'Express + Prisma'],
    ['Desktop shell', 'Tauri 2 (Rust)'],
  ];

  return (
    <div className="space-y-6">
      <Panel title="About" subtitle="What's under the hood">
        <div className="flex flex-col items-start gap-3 pb-2">
          <Image
            src="/assets/ProjektManga.banner.png"
            alt="Projekt Manga"
            width={3712}
            height={1152}
            unoptimized
            className="h-auto w-72 max-w-full rounded-lg sm:w-96"
          />
          <div>
            <div className="text-xs text-muted-foreground">
              Version {CURRENT_RELEASE.version} · Released {CURRENT_RELEASE.date}
            </div>
          </div>
        </div>

        <Field label="Build" hint="Self-hosted — connects to your own server">
          <span className="text-xs text-muted-foreground">
            {CURRENT_RELEASE.version} · {RELEASES.length} release{RELEASES.length === 1 ? '' : 's'}
          </span>
        </Field>
        <ServerStatus />

        {/* Render their own Group/Fields, or nothing outside the desktop app. */}
        <UpdateControls />
        <StartupBackgroundControl />
        <CloseToTrayControl />
        <SharedStorageControl />

        <Field label="Diagnostics" hint="Versions, sources and logs, with secrets removed">
          <DiagnosticReportButton />
        </Field>

        <Group label="Built with" />
        {credits.map(([label, value]) => (
          <Field key={label} label={label}>
            <span className="text-xs text-muted-foreground">{value}</span>
          </Field>
        ))}
      </Panel>

      <Panel title="Resources" subtitle="Links and legal">
        {RESOURCE_LINKS.map(({ label, hint, href }) => (
          <Field key={label} label={label} hint={hint}>
            <a
              href={href}
              target="_blank"
              rel="noreferrer noopener"
              aria-label={`Open ${label} (opens in new tab)`}
              className="inline-flex items-center gap-1.5 rounded-full border border-border/60 px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-surface/60"
            >
              Open
              <ExternalLink className="h-3 w-3" aria-hidden="true" />
            </a>
          </Field>
        ))}

        <Group label="Your data" />
        <Field label="Where it lives" hint="Nothing is sent anywhere you did not configure">
          <span className="max-w-xs text-right text-xs text-muted-foreground">
            Library, history and downloads stay on this machine.
          </span>
        </Field>
      </Panel>

      <Panel
        title="Support me"
        subtitle="Help keep Projekt Manga free, self-hosted, and actively maintained"
      >
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-start gap-3">
            <span
              aria-hidden
              className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-full bg-primary/15 text-primary"
            >
              <Heart className="h-4 w-4" />
            </span>
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium text-foreground">Sponsor development</p>
              <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                Projekt Manga is built independently with no ads or tracking. Sponsoring on GitHub
                keeps it going; starring the repository or sharing feedback helps too.
              </p>
            </div>
          </div>
          <a
            href={SPONSOR_URL}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1.5 self-start rounded-full border border-border/60 px-3.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-surface/60 lg:shrink-0 lg:self-auto"
          >
            <Heart className="h-3.5 w-3.5 text-primary" aria-hidden />
            Sponsor on GitHub
            <ExternalLink className="h-3 w-3" aria-hidden />
          </a>
        </div>
      </Panel>
    </div>
  );
}
