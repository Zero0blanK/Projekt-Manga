'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Bell, ScrollText, Settings2 } from 'lucide-react';
import { UpdateLibraryButton } from '@/components/library/update-library-button';
import { SegmentedTabs } from '@/components/media';
import { ChapterUpdates } from '@/components/notifications/chapter-updates';
import { UpdateLog } from '@/components/notifications/update-log';
import { PageShell, PageHeader } from '@/components/page-shell';

const TABS = [
  { value: 'chapters', label: 'New chapters', icon: Bell },
  { value: 'log', label: 'Update log', icon: ScrollText },
] as const;
type Tab = (typeof TABS)[number]['value'];

export function NotificationsPageClient() {
  const [tab, setTab] = useState<Tab>('chapters');

  return (
    <PageShell>
      <PageHeader
        title="Notifications"
        description="What your sources published, and how the last checks went."
        actions={
          <>
            <UpdateLibraryButton />
            <Link
              href="/settings#notifications"
              className="grid h-9 w-9 place-items-center rounded-lg border border-border/60 text-muted-foreground transition hover:text-foreground"
              aria-label="Notification settings"
              title="Notification settings"
            >
              <Settings2 className="h-4 w-4" />
            </Link>
          </>
        }
      >
        <SegmentedTabs<Tab>
          label="Notification views"
          options={TABS}
          value={tab}
          onChange={setTab}
        />
      </PageHeader>

      <div
        role="tabpanel"
        aria-label={TABS.find((option) => option.value === tab)?.label}
        className="mt-6"
      >
        {tab === 'chapters' ? <ChapterUpdates /> : <UpdateLog />}
      </div>
    </PageShell>
  );
}
