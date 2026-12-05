'use client';

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import {
  installedExtensionFor,
  type InstalledExtension,
  type SourceSummary,
} from '@projekt-manga/types';
import { useInstalledExtensions } from '@/lib/extensions-store';
import { useMangaLibrary, useSources } from '@/lib/library-store';
import { isAdultSource, useContentPrivacy } from './content-privacy';

type CoverPrivacyPolicy = {
  blurAdult: boolean;
  sources: Set<string>;
  manga: Set<string>;
};

const CoverPrivacy = createContext<CoverPrivacyPolicy>({
  blurAdult: false,
  sources: new Set<string>(),
  manga: new Set<string>(),
});

/**
 * Whether a source's covers should be blurred when adult cover blur is enabled.
 * Installed JS extensions carry a finer `content_rating` (`safe` | `mixed` | `nsfw`);
 * engine sources (`anime-engine`, `suwayomi`) and built-ins have no extension record,
 * so `SourceSummary.isNSFW` decides for them.
 */
export function isSourceCoverBlurred(
  source: Pick<SourceSummary, 'id' | 'isNSFW' | 'provider'>,
  installed: readonly Pick<InstalledExtension, 'source_key' | 'content_rating' | 'is_nsfw'>[],
): boolean {
  const usesExtensionRecord = !source.provider || source.provider === 'extension';
  const extension = usesExtensionRecord ? installedExtensionFor(installed, source.id) : undefined;
  return extension
    ? isAdultSource(extension.content_rating, extension.is_nsfw)
    : isAdultSource(null, Boolean(source.isNSFW));
}

export function CoverPrivacyProvider({ children }: { children: ReactNode }) {
  const [privacy] = useContentPrivacy();
  const { installed } = useInstalledExtensions();
  const { sources } = useSources();
  const { manga } = useMangaLibrary();
  const blurredSources = useMemo<CoverPrivacyPolicy>(() => {
    const ids = new Set<string>();
    if (!privacy.blurAdult) {
      return { blurAdult: false, sources: ids, manga: new Set<string>() };
    }
    for (const source of sources) {
      if (isSourceCoverBlurred(source, installed)) ids.add(source.id);
    }
    return {
      blurAdult: true,
      sources: ids,
      manga: new Set(manga.filter((item) => ids.has(item.source)).map((item) => item.id)),
    };
  }, [privacy.blurAdult, installed, sources, manga]);
  return <CoverPrivacy.Provider value={blurredSources}>{children}</CoverPrivacy.Provider>;
}

export function useCoverBlur(sourceId?: string, mangaId?: string, sourceIsNSFW?: boolean): boolean {
  return useCoverBlurCheck()(sourceId, mangaId, sourceIsNSFW);
}

/** The same rule as a function, for covers drawn outside React (the saved year card). */
export function useCoverBlurCheck(): (
  sourceId?: string,
  mangaId?: string,
  sourceIsNSFW?: boolean,
) => boolean {
  const policy = useContext(CoverPrivacy);
  return (sourceId, mangaId, sourceIsNSFW) =>
    (policy.blurAdult && sourceIsNSFW === true) ||
    (!!sourceId && policy.sources.has(sourceId)) ||
    (!!mangaId && policy.manga.has(mangaId));
}
