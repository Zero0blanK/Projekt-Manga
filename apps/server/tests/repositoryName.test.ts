import { describe, expect, it } from 'vitest';
import {
  normalizeRepositoryDisplayName,
  repositoryNameFromUrl,
} from '../src/utils/repositoryName.js';

describe('repository names from their address', () => {
  it("uses a code host index's owner without the repo slug", () => {
    expect(
      repositoryNameFromUrl(
        'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json',
      ),
    ).toBe('Yuzono');
    expect(repositoryNameFromUrl('https://github.com/keiyoushi/extensions')).toBe('Keiyoushi');
    expect(repositoryNameFromUrl('https://gitlab.com/alice/my-repo/-/raw/main/index.json')).toBe(
      'Alice',
    );
    expect(
      repositoryNameFromUrl('https://codeberg.org/bob/personal-ext/raw/branch/main/index.json'),
    ).toBe('Bob');
    expect(
      repositoryNameFromUrl('https://bitbucket.org/carol/extensions/raw/HEAD/index.json'),
    ).toBe('Carol');
    expect(repositoryNameFromUrl('https://cdn.jsdelivr.net/gh/someone/repo@main/index.json')).toBe(
      'Someone',
    );
    expect(repositoryNameFromUrl('https://foo.github.io/repo/index.json')).toBe('Foo');
    expect(repositoryNameFromUrl('https://bar.gitlab.io/repo/index.json')).toBe('Bar');
  });

  it("falls back to the site's host, and to nothing for a bad address", () => {
    expect(repositoryNameFromUrl('https://www.example.com/index.json')).toBe('example.com');
    expect(repositoryNameFromUrl('not a url')).toBeNull();
  });

  it('normalizes legacy owner/repo stored names while preserving real titles', () => {
    expect(
      normalizeRepositoryDisplayName(
        'yuzono/anime-repo',
        'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json',
      ),
    ).toBe('Yuzono');
    expect(
      normalizeRepositoryDisplayName(
        'alice/my-personal-repo',
        'https://github.com/alice/my-personal-repo/raw/main/index.json',
      ),
    ).toBe('Alice');
    expect(
      normalizeRepositoryDisplayName('My Custom Catalog', 'https://example.com/index.json'),
    ).toBe('My Custom Catalog');
  });
});
