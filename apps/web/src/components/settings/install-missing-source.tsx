'use client';

import { useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { extensionActions, useSourceCatalog } from '@/lib/extensions-store';
import {
  engineAuthor,
  useEngineExtensionActions,
  useSuwayomiExtensions,
} from '@/lib/engine-extensions';
import { unsignedBatchAuthorKey } from '@/lib/extension-status';
import { findInstallableSource } from '@/lib/external-backup/mapping';
import { repositoryAuthor } from '@/lib/repository-url';
import { repairSourceName } from '@/lib/source-language';
import {
  useUnsignedInstallConfirm,
  type UnsignedInstallConfirmOptions,
} from '@/hooks/use-unsigned-install-confirm';
import { toast } from '@/hooks/use-toast';

/**
 * For a source in an import that isn't installed: installs it right there, from whichever
 * repository (or the extension engine) offers a source of that name, so the reader doesn't
 * have to leave the import for Discover and come back. Renders nothing when none does.
 */
export function InstallMissingSource({
  name,
  disabled,
  onInstalled,
  confirmUnsigned: externalConfirmUnsigned,
}: {
  /** The source's name as the backup gives it, e.g. "MangaDex (EN)". */
  name: string;
  disabled?: boolean;
  /** After installing: re-read the installed sources and match them again. */
  onInstalled: () => Promise<void>;
  /** Shared unsigned confirmation handler lifted by the enclosing import dialog so the
   * confirmation modal stacks cleanly above it and queues across rows. */
  confirmUnsigned?: (options?: UnsignedInstallConfirmOptions) => Promise<boolean>;
}) {
  const { entries, repositories } = useSourceCatalog();
  const engine = useSuwayomiExtensions();
  const engineActions = useEngineExtensionActions();
  const localConfirm = useUnsignedInstallConfirm();
  const confirmUnsigned = externalConfirmUnsigned ?? localConfirm.confirmUnsigned;
  const [installing, setInstalling] = useState(false);

  const fromRepository = findInstallableSource(
    name,
    entries
      .filter((item) => item.installedId === null && !item.conflictsWithInstalled && !item.obsolete)
      .map((item) => ({ name: repairSourceName(item.entry.name), lang: item.entry.lang, item })),
  );
  const availableEngine = engine.enabled
    ? (engine.list.data ?? []).filter(
        (extension) => !extension.installed && !extension.obsolete && !extension.incompatible,
      )
    : [];
  const fromEngine = fromRepository
    ? null
    : (findInstallableSource(name, availableEngine) ??
      findInstallableSource(
        name,
        availableEngine.flatMap((extension) =>
          (extension.sources ?? []).map((source) => ({
            name: source.name,
            lang: source.lang || extension.lang,
            extension,
          })),
        ),
      )?.extension ??
      null);
  if (!fromRepository && !fromEngine) return null;

  const repository = fromRepository
    ? repositories.find((entry) => entry.id === fromRepository.item.repositoryId)
    : null;
  const author = fromEngine
    ? engineAuthor(fromEngine.repo)
    : repository
      ? repositoryAuthor(repository)
      : null;
  const authorKey = unsignedBatchAuthorKey(
    author,
    fromEngine ? fromEngine.repo : fromRepository?.item.repositoryId,
  );

  const install = async () => {
    setInstalling(true);
    let declinedUnsigned = false;
    const askUnsigned = async (kind: 'extension' | 'apk', displayName: string) => {
      const ok = await confirmUnsigned({
        name: displayName,
        kind,
        author: author ?? undefined,
        authorKey,
      });
      if (!ok) declinedUnsigned = true;
      return ok;
    };
    try {
      if (fromRepository) {
        await extensionActions.install(
          fromRepository.item.repositoryId,
          fromRepository.item.entry.source_key,
          () => askUnsigned('extension', fromRepository.name),
        );
        toast({ description: `${fromRepository.name} installed.` });
        await onInstalled();
      } else if (fromEngine) {
        const installed = await engineActions.change(fromEngine, 'install', () =>
          askUnsigned('apk', fromEngine.name),
        );
        if (installed) {
          await onInstalled();
        }
      }
    } catch (error) {
      if (declinedUnsigned) return;
      toast({
        description:
          error instanceof Error && error.message
            ? `Couldn't install ${name}: ${error.message}`
            : `Couldn't install ${name}.`,
      });
    } finally {
      setInstalling(false);
    }
  };

  return (
    <>
      <button
        type="button"
        disabled={disabled || installing}
        onClick={() => void install()}
        aria-label={`Install ${fromRepository?.name ?? fromEngine?.name}${author ? ` from ${author}` : ''}`}
        className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-primary/35 bg-primary/10 px-2.5 text-xs font-medium text-primary transition hover:bg-primary/15 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {installing ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        ) : (
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
        )}
        <span>{installing ? 'Installing…' : `Install${author ? ` from ${author}` : ''}`}</span>
      </button>
      {externalConfirmUnsigned ? null : localConfirm.dialog}
    </>
  );
}
