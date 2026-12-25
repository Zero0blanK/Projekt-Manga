'use client';

import { useEffect, useState } from 'react';
import { FolderOpen, RotateCcw } from 'lucide-react';
import { desktopBridge } from '@/lib/desktop-bridge';
import { ActionButton, Field, Group, ToggleSwitch } from '@/components/settings/field-controls';
import { toast } from '@/hooks/use-toast';

export interface DesktopStorageState {
  supported: boolean;
  shared: boolean;
  activeShared: boolean;
  restartRequired: boolean;
  envOverridden: boolean;
  activePath: string;
  sharedPath: string;
  separatePath: string;
}

interface StorageEnvelope {
  success: boolean;
  message?: string;
  data?: DesktopStorageState;
}

interface StorageDesktopBridge {
  storage?: {
    getState: () => Promise<StorageEnvelope>;
    setShared: (shared: boolean) => Promise<StorageEnvelope>;
    relaunch?: () => Promise<{ success: boolean; message?: string }>;
  };
  openPath?: (targetPath: string) => Promise<unknown>;
}

/**
 * Settings › About › Data & storage: controls whether the Desktop app shares the same
 * SQLite database, library, extensions, and UI settings with the Web server (the default)
 * or keeps an isolated Desktop-only storage folder.
 */
export function SharedStorageControl() {
  const [bridge, setBridge] = useState<StorageDesktopBridge | null>(null);
  const [state, setState] = useState<DesktopStorageState | null>(null);
  const [busy, setBusy] = useState(false);
  const [relaunching, setRelaunching] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    const desktop = desktopBridge<StorageDesktopBridge>();
    if (!desktop?.storage) return;
    let active = true;
    setBridge(desktop);
    desktop.storage
      .getState()
      .then((result) => {
        if (!result.success || !result.data) throw new Error(result.message ?? 'Unavailable');
        if (active) setState(result.data);
      })
      .catch(() => {
        if (active) setLoadFailed(true);
      });
    return () => {
      active = false;
    };
  }, []);

  if (!bridge?.storage) {
    return (
      <>
        <Group label="Data & storage" />
        <Field
          label="Share data with Desktop"
          hint="Web and Desktop share the same library, database, and settings by default. Turn this off in the Desktop app under Settings › About if you want separate storage."
        >
          <span className="rounded-full bg-primary/15 px-2.5 py-0.5 text-[11px] font-medium text-primary">
            Shared by default
          </span>
        </Field>
      </>
    );
  }

  const toggle = (next: boolean) => {
    if (!bridge.storage || busy || !state?.supported) return;
    setBusy(true);
    void bridge.storage
      .setShared(next)
      .then((result) => {
        if (!result.success || !result.data) throw new Error(result.message ?? 'Failed');
        setState(result.data);
        toast({
          description: result.data.restartRequired
            ? next
              ? 'Shared storage enabled. Restart Desktop to switch.'
              : 'Separate Desktop storage enabled. Restart Desktop to switch.'
            : next
              ? 'Desktop is sharing data with Web.'
              : 'Desktop is using separate storage.',
        });
      })
      .catch((error: unknown) => {
        const message =
          error instanceof Error && error.message
            ? error.message
            : "Couldn't change storage mode. Try again.";
        toast({ variant: 'destructive', description: message });
      })
      .finally(() => setBusy(false));
  };

  const relaunch = () => {
    if (!bridge.storage?.relaunch || relaunching) return;
    setRelaunching(true);
    void bridge.storage.relaunch().catch(() => {
      setRelaunching(false);
      toast({
        variant: 'destructive',
        description: "Couldn't restart automatically. Close and reopen the app to apply.",
      });
    });
  };

  const openFolder = () => {
    if (!bridge.openPath || !state?.activePath) return;
    void bridge
      .openPath(state.activePath)
      .then((result) => {
        const env = result as { success?: boolean; message?: string } | null | undefined;
        if (env && env.success === false) {
          toast({
            variant: 'destructive',
            description: env.message || "Couldn't open the data folder.",
          });
        }
      })
      .catch(() => {
        toast({ variant: 'destructive', description: "Couldn't open the data folder." });
      });
  };

  if (loadFailed) {
    return (
      <>
        <Group label="Data & storage" />
        <Field
          label="Share data with Web"
          hint="Storage setting unavailable. Relaunch the app to retry."
        >
          <span className="text-xs text-muted-foreground">Unavailable</span>
        </Field>
      </>
    );
  }

  if (!state) return null;

  const hint = state.envOverridden
    ? 'Data directory is pinned by PROJEKT_MANGA_DATA_DIR.'
    : state.shared
      ? 'Web and Desktop share the same database, library, extensions, and settings.'
      : 'Desktop uses its own separate database, library, extensions, and settings.';

  return (
    <>
      <Group label="Data & storage" />
      <Field label="Share data with Web" hint={hint}>
        <ToggleSwitch
          on={state.shared}
          onToggle={() => toggle(!state.shared)}
          disabled={busy || !state.supported}
          label="Share database, library, and settings between Web and Desktop"
        />
      </Field>

      {state.restartRequired && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/30 bg-primary/10 px-3.5 py-2.5 text-xs"
        >
          <span className="text-foreground">
            Restart Desktop to switch to {state.shared ? 'shared' : 'separate'} storage (
            <span className="font-mono text-[11px] text-muted-foreground">
              {state.shared ? state.sharedPath : state.separatePath}
            </span>
            ).
          </span>
          {bridge.storage.relaunch && (
            <ActionButton onClick={relaunch} disabled={relaunching}>
              <span className="inline-flex items-center gap-1.5">
                <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                {relaunching ? 'Restarting…' : 'Restart now'}
              </span>
            </ActionButton>
          )}
        </div>
      )}

      <Field
        label="Data folder"
        hint={
          state.activeShared ? 'Currently shared with Web' : 'Currently isolated to Desktop only'
        }
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            title={state.activePath}
            className="max-w-56 truncate font-mono text-xs text-muted-foreground"
          >
            {state.activePath}
          </span>
          {bridge.openPath && (
            <ActionButton onClick={openFolder}>
              <span className="inline-flex items-center gap-1.5">
                <FolderOpen className="h-3.5 w-3.5" aria-hidden />
                Open
              </span>
            </ActionButton>
          )}
        </div>
      </Field>
    </>
  );
}
