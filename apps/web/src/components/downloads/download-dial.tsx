'use client';

import { ProgressDial } from '@/components/progress-dial';
import { useDownloadQueueSummary } from '@/components/downloads/row-data';

/** Downloads under way, in the same corner and form as the library update dial. */
export function DownloadDial() {
  const summary = useDownloadQueueSummary();
  if (!summary) return null;
  const { fraction, units, title } = summary;
  return (
    <ProgressDial
      id="downloads"
      name="downloads"
      fraction={fraction}
      status={`Downloading ${units}`}
      detail={title}
    />
  );
}
