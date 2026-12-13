import type { Metadata } from 'next';
import { NotificationsPageClient } from './client';

export const metadata: Metadata = {
  title: 'Notifications — Projekt Manga',
  description: 'New chapters and episodes for titles in your library, plus the source update log.',
  openGraph: {
    title: 'Notifications — Projekt Manga',
    description: 'New chapters and episodes for titles in your library.',
  },
};

export default function NotificationsPage() {
  return <NotificationsPageClient />;
}
