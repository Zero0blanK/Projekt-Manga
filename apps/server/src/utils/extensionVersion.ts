import type { ExtensionLifecycleStatus } from '@projekt-manga/types';

function tokenizeVersion(raw: string): string[] {
  return raw
    .trim()
    .replace(/^v/i, '')
    .split(/[._\-+]+/)
    .filter(Boolean);
}

/** Compares two version strings numerically by token (`1.4.10 > 1.4.2`, `v1.4.0 === 1.4.0`). */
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

export function extensionHasUpdate(
  installedVersion: string | null | undefined,
  availableVersion: string | null | undefined,
  installedCode?: number | null,
  availableCode?: number | null,
): boolean {
  if (
    typeof installedCode === 'number' &&
    typeof availableCode === 'number' &&
    installedCode > 0 &&
    availableCode > 0
  ) {
    return availableCode > installedCode;
  }
  const inst = installedVersion?.trim() ?? '';
  const avail = availableVersion?.trim() ?? '';
  if (!inst || !avail) return false;
  return compareExtensionVersions(avail, inst) > 0;
}

export function resolveExtensionLifecycleStatus(input: {
  installed: boolean;
  hasUpdate: boolean;
  orphaned: boolean;
  obsolete: boolean;
  incompatible: boolean;
}): ExtensionLifecycleStatus {
  if (input.incompatible) return 'incompatible';
  if (input.obsolete) return 'obsolete';
  if (input.orphaned) return 'orphaned';
  if (input.installed && input.hasUpdate) return 'update';
  if (input.installed) return 'installed';
  return 'available';
}
