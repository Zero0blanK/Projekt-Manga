'use client';

// The command palette's dialog. Loaded the first time the palette opens (command-palette.tsx),
// so cmdk and the settings index stay out of every page's first download.

import { useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { CONTENT_KIND_VALUES } from '@projekt-manga/types';
import {
  Bookmark,
  CalendarDays,
  Compass,
  Download,
  History,
  Library,
  RefreshCw,
  Settings,
  Shuffle,
  Sparkles,
  VenetianMask,
} from 'lucide-react';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { KIND_META, kindOf, metaOf, titleHref } from '@/lib/content-kinds';
import { useMangaLibrary } from '@/lib/library-store';
import { useUpdateLibrary } from '@/components/library/update-library-button';
import { SETTINGS_SECTIONS } from '@/components/settings/settings-nav';
import { goToAppPath } from '@/lib/app-navigation';
import { setAppIncognito, useAppIncognito } from '@/lib/incognito';

const PAGES = [
  { label: 'Library', href: '/', icon: Library },
  ...CONTENT_KIND_VALUES.map((kind) => ({
    label: `${KIND_META[kind].label} library`,
    href: `/?kind=${kind}`,
    icon: KIND_META[kind].icon,
  })),
  { label: 'Discover', href: '/discover', icon: Compass },
  ...CONTENT_KIND_VALUES.map((kind) => ({
    label: `Discover ${KIND_META[kind].label.toLowerCase()}`,
    href: `/discover?kind=${kind}`,
    icon: Compass,
  })),
  { label: 'History', href: '/history', icon: History },
  { label: 'Bookmarks', href: '/bookmarks', icon: Bookmark },
  { label: 'Downloads', href: '/downloads', icon: Download },
  { label: 'Upcoming releases', href: '/upcoming', icon: CalendarDays },
  ...CONTENT_KIND_VALUES.map((kind) => ({
    label: KIND_META[kind].yearTitle,
    href: `/year?kind=${kind}`,
    icon: Sparkles,
  })),
  { label: 'Settings', href: '/settings', icon: Settings },
];

export default function CommandPaletteDialog({
  open,
  setOpen,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  const router = useRouter();
  const { manga } = useMangaLibrary();
  const { updateLibrary, running, titleCount } = useUpdateLibrary();
  const incognito = useAppIncognito();

  const multipleKinds = useMemo(() => new Set(manga.map((m) => kindOf(m))).size > 1, [manga]);

  const run = (action: () => void) => {
    setOpen(false);
    action();
  };

  return (
    <CommandDialog open={open} onOpenChange={setOpen}>
      <CommandInput placeholder="Search titles, pages, settings…" />
      <CommandList>
        <CommandEmpty>Nothing matches.</CommandEmpty>
        <CommandGroup heading="Actions">
          <CommandItem
            disabled={running || titleCount === 0}
            onSelect={() => run(() => void updateLibrary())}
          >
            <RefreshCw className="mr-2 h-4 w-4" /> Update library
          </CommandItem>
          <CommandItem onSelect={() => run(() => setAppIncognito(!incognito))}>
            <VenetianMask className="mr-2 h-4 w-4" />{' '}
            {incognito ? 'Turn incognito off' : 'Turn incognito on'}
          </CommandItem>
          {manga.length > 0 && (
            <CommandItem
              onSelect={() =>
                run(() => {
                  const pick = manga[Math.floor(Math.random() * manga.length)];
                  router.push(titleHref(pick));
                })
              }
            >
              <Shuffle className="mr-2 h-4 w-4" /> Random library title
            </CommandItem>
          )}
        </CommandGroup>
        <CommandGroup heading="Go to">
          {PAGES.map(({ label, href, icon: Icon }) => (
            <CommandItem
              key={href}
              value={`page ${label}`}
              onSelect={() => run(() => router.push(href))}
            >
              <Icon className="mr-2 h-4 w-4" /> {label}
            </CommandItem>
          ))}
        </CommandGroup>
        <CommandGroup heading="Settings">
          {SETTINGS_SECTIONS.map(({ id, label }) => (
            <CommandItem
              key={id}
              value={`settings ${label} ${id}`}
              onSelect={() => run(() => goToAppPath(router, `/settings#${id}`))}
            >
              <Settings className="mr-2 h-4 w-4" /> {label} settings
            </CommandItem>
          ))}
        </CommandGroup>
        {manga.length > 0 && (
          <CommandGroup heading="Library">
            {manga.map((title) => {
              const meta = metaOf(title);
              const KindIcon = meta.icon;
              return (
                <CommandItem
                  key={title.id}
                  value={`title ${title.title} ${meta.label} ${title.id}`}
                  onSelect={() => run(() => router.push(titleHref(title)))}
                >
                  <KindIcon className="mr-2 h-4 w-4 shrink-0" />
                  <span className="truncate">{title.title}</span>
                  {multipleKinds && (
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                      {meta.label}
                    </span>
                  )}
                </CommandItem>
              );
            })}
          </CommandGroup>
        )}
      </CommandList>
    </CommandDialog>
  );
}
