'use client';

import { useEffect, useState, type KeyboardEvent } from 'react';
import {
  clearSavedTranslations,
  configureLocalTranslation,
  countSavedTranslations,
  downloadLocalTranslation,
  getLocalTranslationStatus,
  getTranslateSettings,
  getTranslateStatus,
  removeLocalTranslation,
  removeTranslateSettings,
  saveTranslateSettings,
  type LocalTranslationStatus,
  type TranslateSettings,
  type TranslateStatus,
} from '@projekt-manga/api-client';
import { ActionButton, LoadingBlock } from '@/components/settings/field-controls';
import {
  READER_TRANSLATE_TARGET,
  forgetLocalModels,
  forgetTranslationStatus,
  resetPageTranslations,
  translateTargetFor,
} from '@/lib/page-translation';
import { useSetting } from '@/lib/app-store';
import { useConfirm } from '@/hooks/use-confirm';

type Provider = TranslateSettings['provider'];

const PROVIDERS: Array<{ provider: Provider; label: string; help: string }> = [
  {
    provider: 'deepl',
    label: 'DeepL',
    help: 'Your DeepL API key (Account › API keys). Keys ending in :fx use the free API.',
  },
  {
    provider: 'libretranslate',
    label: 'LibreTranslate',
    help: 'The address of a LibreTranslate instance, e.g. http://localhost:5000, and its API key if it asks for one.',
  },
];

const INPUT =
  'w-full rounded-lg border border-border/60 bg-background px-3 py-1.5 text-sm text-foreground outline-none focus:border-primary/60';

const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;
const gigabytes = (bytes: number) => `${Math.round(bytes / 1024 ** 3)} GB`;

const ACCELERATORS = [
  { value: 'auto', label: 'Auto' },
  { value: 'gpu', label: 'GPU' },
  { value: 'cpu', label: 'CPU' },
] as const;

function moveRadioSelection<T>(
  event: KeyboardEvent<HTMLButtonElement>,
  items: readonly T[],
  index: number,
  onSelect: (item: T) => void,
) {
  let nextIndex: number | null = null;
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    nextIndex = (index + 1) % items.length;
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    nextIndex = (index - 1 + items.length) % items.length;
  } else if (event.key === 'Home') {
    nextIndex = 0;
  } else if (event.key === 'End') {
    nextIndex = items.length - 1;
  }
  if (nextIndex === null) return;
  event.preventDefault();
  onSelect(items[nextIndex]!);
  const group = event.currentTarget.closest('[role="radiogroup"]');
  const radios = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
  radios?.[nextIndex]?.focus();
}

type ReadyLocal = Extract<LocalTranslationStatus, { enabled: true }>;
type LocalModel = NonNullable<ReadyLocal['models']>[number];

/** One model local translation can run: its size, languages, licence, and what to do. */
function ModelCard({
  model,
  active,
  busy,
  onUse,
  onDownload,
  onRemove,
}: {
  model: LocalModel;
  active: boolean;
  busy: boolean;
  onUse: () => void;
  onDownload: () => void;
  onRemove: () => void;
}) {
  const progress = model.downloading;
  return (
    <li
      aria-label={model.name}
      className={`space-y-1.5 rounded-lg border p-3 ${active ? 'border-primary/60 bg-primary/5' : 'border-border/60'}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-foreground">
            {model.name}
            {active && (
              <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] text-primary">
                In use
              </span>
            )}
            {model.recommended && (
              <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] text-primary">
                Recommended for your PC
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {megabytes(model.size)} ·{' '}
            {model.targets.length > 1 ? `${model.targets.length} languages` : 'English only'} ·{' '}
            {model.license}
          </p>
        </div>
        <div className="flex gap-2">
          {!model.installed && !progress && (
            <ActionButton onClick={onDownload} disabled={busy}>
              Download and use
            </ActionButton>
          )}
          {model.installed && !active && (
            <ActionButton onClick={onUse} disabled={busy}>
              Use
            </ActionButton>
          )}
          {model.installed && (
            <ActionButton variant="destructive" onClick={onRemove} disabled={busy}>
              Remove
            </ActionButton>
          )}
        </div>
      </div>
      {progress && (
        <div role="status" className="space-y-1">
          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full bg-primary transition-[width]"
              style={{
                width: `${progress.total ? Math.round((progress.downloaded / progress.total) * 100) : 0}%`,
              }}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Downloading: {megabytes(progress.downloaded)} of {megabytes(progress.total)}
          </p>
        </div>
      )}
    </li>
  );
}

/**
 * Translation on this server: the text detector and manga-ocr read the page, and the model
 * picked here translates it, downloaded once. Lists the models with the one that suits this
 * computer, where the llama.cpp ones run, and any download while it runs.
 */
function LocalTranslation({ active }: { active: boolean }) {
  const [local, setLocal] = useState<LocalTranslationStatus | null | undefined>(undefined);
  const [failed, setFailed] = useState('');
  const [busy, setBusy] = useState(false);
  const { confirm, dialog } = useConfirm();
  const translateInto = useSetting(READER_TRANSLATE_TARGET, 'English') as string;

  const isDownloading = Boolean(
    local?.enabled &&
    (local.state === 'downloading' || local.models?.some((model) => model.downloading)),
  );

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () =>
      getLocalTranslationStatus()
        .then((next) => {
          if (stopped) return;
          setLocal(next);
          const downloading =
            next.enabled &&
            (next.state === 'downloading' || next.models?.some((model) => model.downloading));
          if (downloading) timer = setTimeout(poll, 1500);
        })
        .catch(() => {
          if (!stopped) setLocal((prev) => (prev === undefined ? null : prev));
        });
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [isDownloading]);

  // A server from before local translation, or one whose host turned it off.
  if (local === undefined || local === null || !local.enabled) return null;

  const act = async (work: () => Promise<LocalTranslationStatus>, fallback: string) => {
    setFailed('');
    setBusy(true);
    try {
      setLocal(await work());
      forgetLocalModels();
    } catch (error) {
      setFailed(errorText(error, fallback));
    } finally {
      setBusy(false);
    }
  };

  const use = (model: LocalModel['id']) =>
    act(() => configureLocalTranslation({ model }), "Couldn't switch the model.");

  const download = (model?: LocalModel['id']) =>
    act(async () => {
      if (model && model !== local.activeModel) await configureLocalTranslation({ model });
      return downloadLocalTranslation(model);
    }, "Couldn't start the download.");

  const remove = async (model?: LocalModel) => {
    const yes = await confirm({
      title: model ? `Remove ${model.name}?` : 'Remove the translation models?',
      description: model
        ? 'Its files are deleted. You can download it again at any time.'
        : `This frees about ${megabytes(local.size)}. Pages are then read on this device until you download them again.`,
      confirmLabel: 'Remove',
    });
    if (yes) await act(() => removeLocalTranslation(model?.id), "Couldn't remove the models.");
  };

  const models = local.models ?? [];
  const activeModel = models.find((model) => model.id === local.activeModel);
  const target = translateTargetFor(translateInto);
  const gpus = local.hardware?.gpus ?? [];

  return (
    <section
      aria-label="Translate on this computer"
      className="space-y-3 border-t border-border/50 pt-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-medium text-foreground">Translate on this computer</div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            The page&apos;s text is found and read on this server, then translated by the model you
            pick. No account or key, and nothing goes to another service.
            {active ? ' In use.' : ''}
          </p>
        </div>
        {models.length === 0 && (local.state === 'missing' || local.state === 'error') && (
          <ActionButton onClick={() => void download()} disabled={busy}>
            Download ({megabytes(local.size)})
          </ActionButton>
        )}
        {models.length === 0 && local.state === 'ready' && (
          <ActionButton variant="destructive" onClick={() => void remove()} disabled={busy}>
            Remove
          </ActionButton>
        )}
      </div>
      {dialog}

      {local.hardware && (
        <p className="text-xs text-muted-foreground">
          This computer: {gigabytes(local.hardware.ramBytes)} memory
          {gpus.length > 0
            ? `, ${gpus.map((gpu) => `${gpu.name} (${gigabytes(gpu.vramBytes)})`).join(', ')}`
            : '. Graphics cards are found once a PLaMo or Hunyuan-MT model is downloaded.'}
        </p>
      )}

      {models.length > 0 && (
        <ul aria-label="Translation models" className="space-y-2">
          {models.map((model) => (
            <ModelCard
              key={model.id}
              model={model}
              active={model.id === local.activeModel}
              busy={busy || isDownloading}
              onUse={() => void use(model.id)}
              onDownload={() => void download(model.id)}
              onRemove={() => void remove(model)}
            />
          ))}
        </ul>
      )}

      {local.accelerator && models.some((model) => model.id !== 'fugumt-fp32') && (
        <div className="space-y-1">
          <div
            className="flex flex-wrap items-center gap-2"
            role="radiogroup"
            aria-label="Run PLaMo and Hunyuan-MT on"
          >
            <span className="text-xs text-foreground">Run PLaMo and Hunyuan-MT on</span>
            {ACCELERATORS.map((option, index) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={local.accelerator === option.value}
                tabIndex={local.accelerator === option.value ? 0 : -1}
                disabled={busy}
                onKeyDown={(event) =>
                  moveRadioSelection(
                    event,
                    ACCELERATORS,
                    index,
                    (next) =>
                      void act(
                        () => configureLocalTranslation({ accelerator: next.value }),
                        "Couldn't change where the model runs.",
                      ),
                  )
                }
                onClick={() =>
                  void act(
                    () => configureLocalTranslation({ accelerator: option.value }),
                    "Couldn't change where the model runs.",
                  )
                }
                className={`rounded-full border px-3 py-1 text-xs ${
                  local.accelerator === option.value
                    ? 'border-primary/60 bg-primary/10 text-primary'
                    : 'border-border/60 text-muted-foreground'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            Auto uses the graphics card when the model fits on it, and the processor otherwise.
          </p>
        </div>
      )}

      {activeModel && !activeModel.targets.includes(target) && (
        <p role="alert" className="text-xs text-destructive">
          {activeModel.name} translates into English only, but pages are set to be translated into{' '}
          {translateInto}. Pick Hunyuan-MT, or change Translate pages into above.
        </p>
      )}

      <p className="text-xs text-muted-foreground">
        Reading: comic text detector by ogkalu (Apache-2.0) and manga-ocr by kha-white (Apache-2.0).
        PLaMo and Hunyuan-MT run in llama.cpp (MIT), downloaded with them.
      </p>
      {models.length === 0 && local.state === 'downloading' && (
        <div role="status" className="space-y-1">
          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full bg-primary transition-[width]"
              style={{
                width: `${local.total > 0 ? Math.round((local.downloaded / local.total) * 100) : 0}%`,
              }}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Downloading the models: {megabytes(local.downloaded)} of {megabytes(local.total)}
          </p>
        </div>
      )}
      {models.some((model) => model.installed) && (
        <div className="flex justify-end">
          <ActionButton variant="destructive" onClick={() => void remove()} disabled={busy}>
            Remove all models
          </ActionButton>
        </div>
      )}
      {(local.state === 'error' || failed) && (
        <p role="alert" className="text-xs text-destructive">
          {failed || (local.state === 'error' ? local.message : '')}
        </p>
      )}
    </section>
  );
}

/** Pages translated before are kept and shown again; this forgets them all. */
function SavedTranslations() {
  const [count, setCount] = useState<number | null>(null);
  const [failed, setFailed] = useState('');
  const [busy, setBusy] = useState(false);
  const { confirm, dialog } = useConfirm();
  useEffect(() => {
    countSavedTranslations()
      .then((result) => setCount(result.count))
      .catch(() => setCount(null));
  }, []);
  // A server from before saved translations, or nothing saved yet.
  if (!count) return null;
  const clear = async () => {
    if (busy) return;
    const yes = await confirm({
      title: 'Clear saved translations?',
      description: `The translations of ${count} pages are deleted. Pages are translated again when you ask.`,
      confirmLabel: 'Clear',
    });
    if (!yes) return;
    setFailed('');
    setBusy(true);
    try {
      await clearSavedTranslations();
      resetPageTranslations();
      setCount(0);
    } catch (error) {
      setFailed(errorText(error, "Couldn't clear the saved translations."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-label="Saved translations" className="space-y-2 border-t border-border/50 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          Translated pages are saved and shown again the next time you read them.
        </p>
        <ActionButton variant="destructive" disabled={busy} onClick={() => void clear()}>
          Clear saved translations ({count} {count === 1 ? 'page' : 'pages'})
        </ActionButton>
      </div>
      {dialog}
      {failed && (
        <p role="alert" className="text-xs text-destructive">
          {failed}
        </p>
      )}
    </section>
  );
}

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

/**
 * Settings › Reader › Page translation: the reader's own machine-translation service.
 *
 * The API key is write-only. The server stores it encrypted and only ever says that one is
 * saved, so the field starts empty every time, is cleared after a save, and leaving it
 * empty keeps the saved key.
 */
export function TranslationService() {
  const [saved, setSaved] = useState<TranslateSettings | null | undefined>(undefined);
  const [status, setStatus] = useState<TranslateStatus | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [provider, setProvider] = useState<Provider>('deepl');
  const [url, setUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const refreshStatus = () => {
    forgetTranslationStatus();
    getTranslateStatus()
      .then(setStatus)
      .catch(() => setStatus(null));
  };

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([getTranslateSettings(controller.signal), getTranslateStatus(controller.signal)])
      .then(([settings, current]) => {
        setSaved(settings);
        setStatus(current);
        if (settings) {
          setProvider(settings.provider);
          setUrl(settings.url ?? '');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setUnavailable(true);
      });
    return () => controller.abort();
  }, []);

  if (unavailable)
    return (
      <p className="text-xs text-muted-foreground">
        Saving a translation service needs a server that supports it.
      </p>
    );
  if (saved === undefined) return <LoadingBlock label="Loading the translation service" rows={3} />;

  const act = async (work: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setMessage('');
    try {
      await work();
    } catch (error) {
      setMessage(errorText(error, fallback));
    } finally {
      // The key never stays on screen, saved or not.
      setApiKey('');
      setBusy(false);
    }
  };

  const save = (clearKey = false) =>
    act(async () => {
      const next = await saveTranslateSettings({
        provider,
        ...(url.trim() ? { url: url.trim() } : {}),
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
        ...(clearKey ? { clear_api_key: true } : {}),
      });
      setSaved(next);
      setMessage(clearKey ? 'API key removed.' : 'Saved.');
      refreshStatus();
    }, "Couldn't save the translation service.");

  const remove = () =>
    act(async () => {
      await removeTranslateSettings();
      setSaved(null);
      setUrl('');
      setMessage('Removed.');
      refreshStatus();
    }, "Couldn't remove the translation service.");

  const keySaved = saved?.provider === provider && saved.has_key;
  const current = PROVIDERS.find((p) => p.provider === provider) ?? PROVIDERS[0];

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {saved
          ? `Pages are translated with your ${PROVIDERS.find((p) => p.provider === saved.provider)?.label ?? 'own'} service.`
          : status?.server_configured
            ? 'Pages are translated with the service this server provides. Add your own to use it instead.'
            : status?.provider === 'local'
              ? 'Pages are translated on this server by the model picked below. You can also add DeepL or LibreTranslate.'
              : 'No translation service yet. Add one to use Translate page in the reader.'}{' '}
        A DeepL or LibreTranslate service only ever gets the text read off a page, never the image.
      </p>

      <LocalTranslation active={status?.provider === 'local'} />
      <SavedTranslations />

      {saved?.has_key && !saved.key_readable && (
        <p role="alert" className="text-xs text-destructive">
          The saved API key can no longer be read on this server. Enter it again.
        </p>
      )}

      <form
        aria-label="Translation service"
        className="space-y-3 border-t border-border/50 pt-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Service">
          {PROVIDERS.map((option, index) => (
            <button
              key={option.provider}
              type="button"
              role="radio"
              aria-checked={provider === option.provider}
              tabIndex={provider === option.provider ? 0 : -1}
              onKeyDown={(event) =>
                moveRadioSelection(event, PROVIDERS, index, (next) => {
                  setProvider(next.provider);
                  setUrl(saved?.provider === next.provider ? (saved.url ?? '') : '');
                })
              }
              onClick={() => {
                setProvider(option.provider);
                setUrl(saved?.provider === option.provider ? (saved.url ?? '') : '');
              }}
              className={`rounded-full border px-3 py-1 text-xs ${
                provider === option.provider
                  ? 'border-primary/60 bg-primary/10 text-primary'
                  : 'border-border/60 text-muted-foreground'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{current.help}</p>
        <input
          aria-label={provider === 'deepl' ? 'Service address (optional)' : 'Service address'}
          placeholder={
            provider === 'deepl' ? 'Chosen from the key (optional)' : 'http://localhost:5000'
          }
          type="url"
          required={provider === 'libretranslate'}
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          className={INPUT}
        />
        <input
          aria-label={provider === 'deepl' ? 'API key' : 'API key (optional)'}
          aria-describedby="translation-key-note"
          placeholder={
            keySaved
              ? 'A key is saved. Type a new one to replace it'
              : provider === 'deepl'
                ? 'API key'
                : 'API key (optional)'
          }
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          required={provider === 'deepl' && !keySaved}
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          className={INPUT}
        />
        <p id="translation-key-note" className="text-xs text-muted-foreground">
          {keySaved
            ? 'Your key is stored encrypted and is never shown again. Leave this empty to keep it.'
            : 'The key is stored encrypted on the server and is never shown again after saving.'}
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          {saved && (
            <ActionButton variant="destructive" disabled={busy} onClick={() => void remove()}>
              Remove service
            </ActionButton>
          )}
          {keySaved && provider === 'libretranslate' && (
            <ActionButton disabled={busy} onClick={() => void save(true)}>
              Remove key
            </ActionButton>
          )}
          <button
            type="submit"
            disabled={busy}
            className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
      {message && (
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
      )}
    </div>
  );
}
