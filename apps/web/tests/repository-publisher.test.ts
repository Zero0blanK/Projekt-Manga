import { describe, expect, it } from 'vitest';
import { repositoryAuthor, repositoryPublisher } from '@/lib/repository-url';

describe('repositoryPublisher', () => {
  it('names the account that owns a repository on known code hosts and mirrors', () => {
    expect(
      repositoryPublisher({
        url: 'https://raw.githubusercontent.com/maintainer/sources/main/index.json',
        name: 'Sources',
      }),
    ).toBe('maintainer');
    expect(
      repositoryPublisher({ url: 'https://github.com/someone/repo/raw/main/index.json' }),
    ).toBe('someone');
    expect(repositoryPublisher({ url: 'https://someone.github.io/repo/index.json' })).toBe(
      'someone',
    );
    expect(repositoryPublisher({ url: 'https://someone.gitlab.io/repo/index.json' })).toBe(
      'someone',
    );
    expect(
      repositoryPublisher({
        url: 'https://cdn.jsdelivr.net/gh/alice/personal-repo@main/index.min.json',
      }),
    ).toBe('alice');
    expect(
      repositoryPublisher({
        url: 'https://codeberg.org/bob/my-extensions/raw/branch/main/index.json',
      }),
    ).toBe('bob');
  });

  it('falls back to the website, then the repository name, then the URL', () => {
    expect(
      repositoryPublisher({
        url: 'https://cdn.example.com/index.json',
        website: 'https://gitlab.com/maintainer/sources',
        name: 'Sources',
      }),
    ).toBe('maintainer');
    expect(
      repositoryPublisher({ url: 'https://cdn.example.com/index.json', name: 'Sources' }),
    ).toBe('Sources');
    expect(repositoryPublisher({ url: 'https://cdn.example.com/index.json', name: null })).toBe(
      'https://cdn.example.com/index.json',
    );
  });
});

describe('repositoryAuthor', () => {
  it('formats code-host owners as @author without any repository slug', () => {
    expect(
      repositoryAuthor({
        url: 'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json',
        name: 'yuzono/anime-repo',
      }),
    ).toBe('@yuzono');
    expect(
      repositoryAuthor({
        url: 'https://cdn.jsdelivr.net/gh/personaluser/my-ext@repo/index.min.json',
      }),
    ).toBe('@personaluser');
  });

  it('normalizes legacy owner/repo slug names when no repository URL is available', () => {
    expect(repositoryAuthor({ url: '', name: 'yuzono/anime-repo' })).toBe('@yuzono');
    expect(repositoryAuthor({ url: '', name: 'alice/personal-extensions' })).toBe('@alice');
    expect(repositoryAuthor({ url: '', name: 'Custom Catalog' })).toBe('Custom Catalog');
    expect(repositoryAuthor({ url: 'https://selfhosted.example.org/index.json' })).toBe(
      'https://selfhosted.example.org/index.json',
    );
  });
});
