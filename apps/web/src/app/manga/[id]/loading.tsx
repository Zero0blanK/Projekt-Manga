import { TitlePageSkeleton } from '@/components/layout-skeletons';

/** Shown while the manga/[id] page's own server-side fetch (getMangaDetailsById) is in
 * flight — this route has no client-side loading state to fall back on since the whole
 * detail header renders from data the server component awaits before responding. Shaped
 * like the title page layout chosen in Settings. */
export default function Loading() {
  return <TitlePageSkeleton />;
}
