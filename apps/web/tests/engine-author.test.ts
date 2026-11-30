import { describe, expect, it } from 'vitest';
import { engineAuthor } from '@/lib/engine-extensions';
import {
  engineOrigin,
  engineOriginRepo,
  isEngineOrigin,
  originRepositoryId,
  readDiscoverFilters,
  repositoryOrigin,
} from '@/lib/discover-filters';

describe('who published an engine extension', () => {
  it('is read from its repository, as the app does for its own repositories', () => {
    expect(engineAuthor('https://github.com/keiyoushi/extensions/raw/repo/index.pb')).toBe(
      '@keiyoushi',
    );
    expect(
      engineAuthor('https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.min.json'),
    ).toBe('@keiyoushi');
  });

  it('falls back to the repository host, and to nothing when the server does not say', () => {
    expect(engineAuthor('https://example.org/extensions/index.json')).toBe('example.org');
    expect(engineAuthor(null)).toBeNull();
    expect(engineAuthor('')).toBeNull();
  });
});

describe('the engine repository filter', () => {
  it('names the repository, apart from the app’s own', () => {
    const repo = 'https://github.com/keiyoushi/extensions/raw/repo/index.pb';
    expect(isEngineOrigin(engineOrigin(repo))).toBe(true);
    expect(engineOriginRepo(engineOrigin(repo))).toBe(repo);
    expect(engineOriginRepo(repositoryOrigin('r1'))).toBeNull();
    expect(originRepositoryId(engineOrigin(repo))).toBeNull();
    expect(isEngineOrigin('')).toBe(false);
  });

  it('drops the old single "suwayomi" origin from an old link', () => {
    expect(readDiscoverFilters(new URLSearchParams('from=suwayomi')).origin).toBe('');
    const repo = engineOrigin('https://example.org/index.json');
    expect(readDiscoverFilters(new URLSearchParams({ from: repo })).origin).toBe(repo);
  });
});
