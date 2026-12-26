import { useEffect, useRef } from 'react';
import {
  User,
  Palette,
  BookOpen,
  Clapperboard,
  BarChart3,
  Bell,
  Cloud,
  Keyboard,
  Shield,
  Info,
  ScrollText,
  Puzzle,
  Library,
  Download,
} from 'lucide-react';

const sections = [
  { id: 'account', label: 'Profile', icon: User, group: 'Personal' },
  { id: 'appearance', label: 'Appearance', icon: Palette, group: 'Personal' },
  { id: 'privacy', label: 'Privacy', icon: Shield, group: 'Personal' },
  { id: 'library', label: 'Library', icon: Library, group: 'Experience' },
  { id: 'reader', label: 'Reader', icon: BookOpen, group: 'Experience' },
  { id: 'player', label: 'Player', icon: Clapperboard, group: 'Experience' },
  { id: 'shortcuts', label: 'Shortcuts', icon: Keyboard, group: 'Experience' },
  { id: 'extensions', label: 'Extensions', icon: Puzzle, group: 'Sources & Data' },
  { id: 'downloads', label: 'Downloads', icon: Download, group: 'Sources & Data' },
  { id: 'sync', label: 'Sync & Trackers', icon: Cloud, group: 'Sources & Data' },
  { id: 'notifications', label: 'Notifications', icon: Bell, group: 'Sources & Data' },
  { id: 'statistics', label: 'Statistics', icon: BarChart3, group: 'Insights & App' },
  { id: 'about', label: 'About', icon: Info, group: 'Insights & App' },
  { id: 'changelog', label: 'Changelog', icon: ScrollText, group: 'Insights & App' },
] as const;

const GROUP_ORDER = ['Personal', 'Experience', 'Sources & Data', 'Insights & App'] as const;

export type SectionId = (typeof sections)[number]['id'];

/** Valid URL hashes for deep-linking a settings panel — see app/settings/client.tsx. */
export const SECTION_IDS = sections.map((s) => s.id);
/** Ids and names, for places that list the sections (the command palette). */
export const SETTINGS_SECTIONS = sections.map(({ id, label }) => ({ id, label }));

/**
 * Grouped sticky sidebar on desktop; compact horizontal pill strip on phones.
 */
export function SettingsNav({
  active,
  onChange,
}: {
  active: SectionId;
  onChange: (id: SectionId) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = strip.current;
    if (!element || element.scrollWidth <= element.clientWidth) return;
    element.querySelector('[aria-current="page"]')?.scrollIntoView({
      block: 'nearest',
      inline: 'center',
    });
  }, [active]);

  return (
    <nav
      aria-label="Settings sections"
      className="min-w-0 md:sticky md:top-24 md:max-h-[calc(100dvh-7rem)] md:self-start md:overflow-y-auto md:pr-1"
    >
      {/* Mobile: compact horizontal scrollable pill strip */}
      <div
        ref={strip}
        className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:hidden"
      >
        {sections.map((s) => {
          const Icon = s.icon;
          const isActive = active === s.id;
          return (
            <button
              type="button"
              key={s.id}
              onClick={() => onChange(s.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3.5 py-1.5 text-xs font-medium transition ${
                isActive
                  ? 'border-primary/40 bg-primary/15 text-primary'
                  : 'border-border/50 bg-surface/40 text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              {s.label}
            </button>
          );
        })}
      </div>

      {/* Desktop: clean 4-category grouped sidebar */}
      <div className="hidden space-y-5 md:block">
        {GROUP_ORDER.map((group) => {
          const items = sections.filter((s) => s.group === group);
          return (
            <div key={group} className="space-y-1">
              <div className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground/70">
                {group}
              </div>
              {items.map((s) => {
                const Icon = s.icon;
                const isActive = active === s.id;
                return (
                  <button
                    type="button"
                    key={s.id}
                    onClick={() => onChange(s.id)}
                    aria-current={isActive ? 'page' : undefined}
                    className={`group relative flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-medium transition ${
                      isActive
                        ? 'bg-primary/12 text-primary shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.22)]'
                        : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                    }`}
                  >
                    <Icon
                      className={`h-4 w-4 shrink-0 transition ${
                        isActive
                          ? 'text-primary'
                          : 'text-muted-foreground/80 group-hover:text-foreground'
                      }`}
                    />
                    <span className="truncate">{s.label}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </nav>
  );
}
