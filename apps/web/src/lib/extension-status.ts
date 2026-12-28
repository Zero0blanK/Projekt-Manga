import type { ExtensionLifecycleStatus } from '@projekt-manga/types';
import type { ExtensionBadge } from '@/components/media';

export type ExtensionStatusFilter = '' | 'attention' | 'update' | 'installed' | 'available';

function tokenizeVersion(raw: string): string[] {
  return raw
    .trim()
    .replace(/^v/i, '')
    .split(/[._\-+]+/)
    .filter(Boolean);
}

/** Numerically compares two extension version strings (`1.4.10 > 1.4.2`, `v1.4.0 === 1.4.0`). */
export function compareExtensionVersions(a: string, b: string): number {
  const ta = tokenizeVersion(a);
  const tb = tokenizeVersion(b);
  const maxLen = Math.max(ta.length, tb.length);
  for (let i = 0; i < maxLen; i++) {
    const sa = ta[i] ?? '0';
    const sb = tb[i] ?? '0';
    const na = /^\d+$/.test(sa) ? Number(sa) : NaN;
    const nb = /^\d+$/.test(sb) ? Number(sb) : NaN;
    if (!Number.isNaN(na) && !Number.isNaN(nb)) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else {
      const cmp = sa.toLowerCase().localeCompare(sb.toLowerCase());
      if (cmp !== 0) return cmp < 0 ? -1 : 1;
    }
  }
  return 0;
}

/** True when `available` is strictly newer than `installed`. */
export function isNewerExtensionVersion(
  installed: string | null | undefined,
  available: string | null | undefined,
): boolean {
  const inst = installed?.trim() ?? '';
  const avail = available?.trim() ?? '';
  if (!inst || !avail) return false;
  return compareExtensionVersions(avail, inst) > 0;
}

/** Formats version text for an extension card, showing `installed → available` on updates. */
export function formatExtensionVersion(
  installedVersion: string | null | undefined,
  availableVersion: string | null | undefined,
  hasUpdate: boolean,
): string | null {
  const inst = installedVersion?.trim().replace(/^v/i, '') || '';
  const avail = availableVersion?.trim().replace(/^v/i, '') || '';
  if (hasUpdate && inst && avail && inst !== avail) {
    return `${inst} → ${avail}`;
  }
  return inst || avail || null;
}

export function needsAttentionStatus(status: ExtensionLifecycleStatus): boolean {
  return status === 'orphaned' || status === 'obsolete' || status === 'incompatible';
}

export function resolveExtensionStatus(input: {
  status?: ExtensionLifecycleStatus;
  installed: boolean;
  hasUpdate: boolean;
  orphaned?: boolean;
  obsolete?: boolean;
  incompatible?: boolean;
}): ExtensionLifecycleStatus {
  if (input.status) return input.status;
  if (input.incompatible) return 'incompatible';
  if (input.obsolete) return 'obsolete';
  if (input.orphaned) return 'orphaned';
  if (input.installed && input.hasUpdate) return 'update';
  if (input.installed) return 'installed';
  return 'available';
}

export function matchesExtensionStatusFilter(
  input: {
    status: ExtensionLifecycleStatus;
    installed: boolean;
  },
  filter: ExtensionStatusFilter,
): boolean {
  if (!filter) return true;
  if (filter === 'attention') return needsAttentionStatus(input.status);
  if (filter === 'update') return input.status === 'update';
  if (filter === 'installed') {
    return input.installed;
  }
  if (filter === 'available') return !input.installed;
  return true;
}

export function buildExtensionStatusBadges(input: {
  status: ExtensionLifecycleStatus;
  repoOffline?: boolean;
  conflictsWithInstalled?: boolean;
  isMixed?: boolean;
  sourceCount?: number;
  repositoryBadge?: string | null;
  duplicateRepoCount?: number;
}): ExtensionBadge[] {
  const badges: ExtensionBadge[] = [];

  if (input.status === 'orphaned') {
    badges.push({
      label: 'Orphaned',
      tone: 'destructive',
      title: "No active repository lists this extension anymore — it won't receive updates.",
    });
  } else if (input.status === 'obsolete') {
    badges.push({
      label: 'Obsolete',
      tone: 'destructive',
      title: 'Marked obsolete by its repository.',
    });
  } else if (input.status === 'incompatible') {
    badges.push({
      label: 'Incompatible',
      tone: 'destructive',
      title: 'Requires a different runtime API version.',
    });
  } else if (input.repoOffline) {
    badges.push({
      label: 'Repo offline',
      tone: 'muted',
      title: 'A repository failed to refresh — status will update once it is reachable again.',
    });
  }

  if (input.conflictsWithInstalled) {
    badges.push({
      label: 'Conflict',
      tone: 'amber',
      title: 'Another repository already provides this extension id.',
    });
  }

  if (input.isMixed) {
    badges.push({ label: 'Mixed', tone: 'primary' });
  }

  if (typeof input.sourceCount === 'number' && input.sourceCount > 1) {
    badges.push({
      label: `${input.sourceCount} sources`,
      tone: 'muted',
      title: `Bundles ${input.sourceCount} browsable sources`,
    });
  }

  if (typeof input.duplicateRepoCount === 'number' && input.duplicateRepoCount > 0) {
    badges.push({
      label: `+${input.duplicateRepoCount} repo${input.duplicateRepoCount === 1 ? '' : 's'}`,
      tone: 'muted',
      title: `Also offered by ${input.duplicateRepoCount} other ${input.duplicateRepoCount === 1 ? 'repository' : 'repositories'}`,
    });
  }

  if (input.repositoryBadge) {
    badges.push({ label: input.repositoryBadge, tone: 'muted' });
  }

  return badges;
}

/**
 * Canonical key representing an unsigned repository's author/publisher for batch updates:
 * items from the same author/repository share one prompt per batch, while items from
 * different authors each trigger their own confirmation prompt.
 */
export function unsignedBatchAuthorKey(
  authorLabel: string | null | undefined,
  repoIdentifier: string | null | undefined,
): string {
  const author = (authorLabel ?? '').trim().toLowerCase();
  if (author) return `author:${author}`;
  const repo = (repoIdentifier ?? '').trim().toLowerCase();
  return repo ? `repo:${repo}` : 'unknown';
}
