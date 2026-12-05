import type { Metadata } from 'next';
import { TitleDetailPage, titleDetailMetadata } from '@/components/manga-detail/title-detail-page';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  return titleDetailMetadata((await params).id);
}

export default async function AnimeDetailPage({ params }: { params: Promise<{ id: string }> }) {
  return <TitleDetailPage id={(await params).id} route="anime" />;
}
