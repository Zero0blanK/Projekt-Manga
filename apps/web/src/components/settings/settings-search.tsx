'use client';
import { desktopBridge } from '@/lib/desktop-bridge';
import { useEffect, useState } from 'react';
import type { SectionId } from './settings-nav';
type Match = { section: SectionId; label: string; description: string; desktop?: boolean };
const groups: Array<{ section: SectionId; description: string; labels: string[] }> = [
  {
    section: 'account',
    description: 'Profile, sign in and interface language',
    labels: ['Email', 'Display name', 'Other devices', 'Session', 'Interface language'],
  },
  {
    section: 'appearance',
    description: 'Interface style, theme, accent, covers, interface scale and accessibility',
    labels: [
      'Interface style',
      'Theme',
      'Glass effects',
      'Screentone',
      'Accent color',
      'Corners',
      'Heading font',
      'Body font',
      'Accent colour on',
      'Position',
      'Labels',
      'Continue reading & watching',
      'Library counts',
      'Interface scale',
      'Interface density',
      'Library grid size',
      'Cover badge position',
      'Cover badge style',
      'Unread count on covers',
      'Download count on covers',
      'Chapter & episode count on covers',
      'Opening animation',
      'Reduce motion',
      'Smooth scrolling',
    ],
  },
  {
    section: 'library',
    description: 'The library page, where new titles go, Update Library and scheduled checks',
    labels: [
      'Show Recently Updated',
      'Default shelf',
      'Skip finished titles',
      'Skip titles with unread chapters',
      'Skip titles not started',
      'Smart update',
      'Only these categories',
      'Never these categories',
      'Category check intervals',
      'Mute new-chapter alerts',
      'Check a title when you reload its page',
      'Refresh covers during update',
      'Check for new chapters and episodes automatically',
      'Check interval',
      'Source alerts and cadence',
    ],
  },
  {
    section: 'reader',
    description: 'Chapter display, navigation, fit, reading direction and image preloading',
    labels: [
      'Reading direction',
      'Per-source direction',
      'Page layout',
      'Zoom behavior',
      'Offset first page',
      'Page gap',
      'Scroll speed',
      'Auto-scroll',
      'Auto-scroll speed',
      'Click zones',
      'Left zone',
      'Center zone',
      'Right zone',
      'Show missing chapters',
      'Mark duplicates read',
      'Automatically advance to next chapter',
      'Reader presets',
      'Reader background',
      'Brightness',
      'Colour filter',
      'Tint',
      'Tint strength',
      'Custom tint colour',
      'Tint blend',
      'Guided view',
      'Rotate wide pages',
      'Swap spread order',
      'Skip read chapters',
      'Skip filtered chapters',
      'Skip duplicate chapters',
      'Enhance low-resolution pages',
      'Translate pages into',
      'Translate pages automatically',
      'Page translation',
      'Translation API key',
      'Translate on this computer',
      'Crop borders',
      'Split wide pages',
      'Show page number',
      'Immersive mode',
      'Hide controls when scrolling down',
      'Keep screen awake',
      'Pages to preload ahead',
      'Preload next chapter',
      'Chapters to preload',
    ],
  },
  {
    section: 'player',
    description: 'Video playback, autoplay, stream fallback, aspect mode, intro skip and subtitles',
    labels: [
      'Autoplay episodes',
      'Autoplay next episode',
      'Automatic stream fallback',
      'Default playback speed',
      'Intro skip length',
      'Video aspect mode',
      'Subtitle size',
    ],
  },
  {
    section: 'downloads',
    description: 'Where downloads are kept, disk storage and automatic downloads',
    labels: [
      'Open folder',
      'Downloads at once',
      'Storage limit',
      'Download new chapters and episodes',
      'Download ahead',
      'Delete after reading or watching',
    ],
  },
  {
    section: 'extensions',
    description:
      'Trusted source index URLs, repositories, installation, source health, ProMa-Engines, external Suwayomi server, and torrent indexers',
    labels: [
      'Add a repository',
      'Extension repositories',
      'Hide titles already in your library',
      'Show sources with results first',
      'Hide sources with no results',
      'Global search sources',
      'Pass browser checks automatically',
      'Warn before installing from unsigned repositories',
      'Source health',
      'ProMa-Engines',
      'Cloudflare solver',
      'FlareSolverr',
      'Byparr',
      'Extension engine',
      'Extension engines',
      'Built-in engine',
      'Manga engine',
      'Manga extensions',
      'External Suwayomi server',
      'External server',
      'Anime engine',
      'Anime extensions',
      'Torrent sources',
      'TorrServer',
      'Torznab / RSS indexers',
      'Allow local indexers',
    ],
  },
  {
    section: 'notifications',
    description: 'Chapter alerts, errors, desktop notifications, quiet hours and alert channels',
    labels: [
      'Outside the app',
      'Add a channel',
      'New chapter alerts',
      'Update errors',
      'Download finished',
      'Browser permission',
      'Show desktop notifications',
      'Send a test',
      'Pause desktop alerts during quiet hours',
    ],
  },
  {
    section: 'sync',
    description: 'Account synchronization across devices, and third-party trackers',
    labels: ['Cross-device sync', 'Trackers'],
  },
  {
    section: 'privacy',
    description:
      'Backup, restore, Tachiyomi/Mihon import, resets, adult visibility, covers and notification privacy',
    labels: [
      'Export your data',
      'Reset preferences',
      'Wipe selected data',
      'Import a backup',
      'Incognito mode',
      'Hide from screen capture',
      'App lock',
      'Import from Tachiyomi/Mihon…',
      'Delete account',
      'Hide adult sources',
      'Blur adult covers',
      'Private notification text',
    ],
  },
  {
    section: 'statistics',
    description: 'Library progress, reading and watching statistics, and year in review',
    labels: ['Reading goal', 'Year in review', 'Statistics', 'Recent activity', 'Progress'],
  },
  {
    section: 'shortcuts',
    description: 'Keyboard shortcuts, key bindings and the reader mouse controls',
    labels: [
      'Mouse and keyboard',
      'Mouse wheel',
      'Double-click to zoom',
      'Keyboard shortcuts',
      'Navigation',
      'Search',
      'Reader',
    ],
  },
  {
    section: 'about',
    description:
      'Versions, updates, start-up, shared storage, diagnostics and application resources',
    labels: ['Server', 'Build', 'Share data with Web', 'Data folder', 'Diagnostics', 'Resources'],
  },
  { section: 'changelog', description: 'Release history and changes', labels: ['Changelog'] },
];
const matches: Match[] = [
  ...groups.flatMap((group) =>
    group.labels.map((label) => ({
      section: group.section,
      label,
      description: group.description,
    })),
  ),
  {
    section: 'sync',
    label: 'Sync this device',
    description: 'Pause account synchronization on this desktop',
    desktop: true,
  },
  {
    section: 'sync',
    label: 'Automatic sync',
    description: 'Desktop sync interval while active and online',
    desktop: true,
  },
  {
    section: 'about',
    label: 'Run in background at sign-in',
    description: 'Start the desktop app in the system tray',
    desktop: true,
  },
];
export function SettingsSearch({
  onSelect,
  query = '',
}: {
  onSelect: (section: SectionId, label: string) => void;
  query?: string;
}) {
  const [desktop, setDesktop] = useState(false);
  useEffect(() => setDesktop(desktopBridge() !== null), []);
  const normalized = query.trim().toLocaleLowerCase();
  const results = normalized
    ? matches.filter((match) =>
        `${match.label} ${match.description}`.toLocaleLowerCase().includes(normalized),
      )
    : [];
  return (
    <div>
      {normalized && (
        <div className="mt-2 rounded-2xl border border-border/60 bg-card/95 p-3 shadow-lg backdrop-blur">
          <p role="status" className="px-2 text-[11px] font-medium text-muted-foreground">
            {results.length} matching {results.length === 1 ? 'setting' : 'settings'}
          </p>
          <ul className="mt-2 max-h-64 space-y-1 overflow-y-auto">
            {results.map((match) => (
              <li key={`${match.section}:${match.label}`}>
                <button
                  data-setting-result
                  type="button"
                  disabled={match.desktop && !desktop}
                  onClick={() => {
                    onSelect(match.section, match.label);
                  }}
                  className="w-full rounded-xl px-2.5 py-2 text-left text-sm transition hover:bg-accent/70 disabled:opacity-60"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">{match.label}</span>
                    <span className="rounded-md bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium capitalize text-muted-foreground">
                      {match.section}
                    </span>
                  </div>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {match.desktop && !desktop
                      ? 'Available in the desktop app. This browser cannot change this setting.'
                      : match.description}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
