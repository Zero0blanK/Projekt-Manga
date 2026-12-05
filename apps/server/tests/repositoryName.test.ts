import { describe, expect, it } from 'vitest';
import { repositoryNameFromUrl } from '../src/utils/repositoryName.js';

describe('repository names from their address', () => {
  it("uses a GitHub-hosted index's owner", () => {
    expect(
      repositoryNameFromUrl(
        'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json',
      ),
    ).toBe('Yuzono');
    expect(repositoryNameFromUrl('https://github.com/keiyoushi/extensions')).toBe('Keiyoushi');
    expect(repositoryNameFromUrl('https://cdn.jsdelivr.net/gh/someone/repo@main/index.json')).toBe(
      'Someone',
    );
    expect(repositoryNameFromUrl('https://foo.github.io/repo/index.json')).toBe('Foo');
  });

  it("falls back to the site's host, and to nothing for a bad address", () => {
    expect(repositoryNameFromUrl('https://www.example.com/index.json')).toBe('example.com');
    expect(repositoryNameFromUrl('not a url')).toBeNull();
  });
});
