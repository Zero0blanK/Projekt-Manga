import { redirect } from 'next/navigation';

/** `/anime` is retired: the unified library at `/` holds every kind under `?kind=`. */
export default function AnimeLibraryPage() {
  redirect('/?kind=anime');
}
