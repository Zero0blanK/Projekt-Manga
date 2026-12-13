import type { Metadata } from 'next';
import { DownloadsPageClient } from './client';

export const metadata: Metadata = {
  title: 'Downloads — Projekt Manga',
  description: 'Open chapters and episodes offline, watch the download queue, and free up storage.',
  openGraph: {
    title: 'Downloads — Projekt Manga',
    description: 'Chapters and episodes saved on this device.',
  },
};

export default function DownloadsPage() {
  return <DownloadsPageClient />;
}
