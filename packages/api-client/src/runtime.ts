interface DataInvokeEnvelope<T> {
  success: boolean;
  message: string;
  data?: T;
}

interface DesktopDataBridge {
  invoke: (domain: string, op: string, args?: unknown) => Promise<DataInvokeEnvelope<unknown>>;
}

function getDesktopDataBridge(): DesktopDataBridge | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const bridge = (window as unknown as { desktop?: { data?: DesktopDataBridge } }).desktop?.data;
  return bridge ?? null;
}

/** True when running inside the Electron shell with the local-first data bridge. */
export function hasLocalDataBridge(): boolean {
  return getDesktopDataBridge() !== null;
}

let localFirst: boolean | null = null;

/** Re-queries the desktop main process for local-first mode (call after sign-in/out). */
export async function refreshLocalDataMode(): Promise<boolean> {
  const bridge = getDesktopDataBridge();
  if (!bridge) return (localFirst = false);
  try {
    const result = await bridge.invoke('meta', 'mode');
    localFirst =
      result.success && (result.data as { localFirst?: unknown } | undefined)?.localFirst === true;
  } catch {
    localFirst = false;
  }
  return localFirst;
}

/** Synchronous check using the last cached local-first mode (for unload beacons). */
export function usesLocalFirstDataSync(): boolean {
  return getDesktopDataBridge() !== null && localFirst === true;
}

export async function usesLocalFirstData(): Promise<boolean> {
  if (!getDesktopDataBridge()) return false;
  if (localFirst === null) await refreshLocalDataMode();
  return localFirst === true;
}

/** Invokes the desktop local SQLite store over IPC; throws if no bridge is present. */
export async function localInvoke<T>(domain: string, op: string, args?: unknown): Promise<T> {
  const bridge = getDesktopDataBridge();
  if (!bridge) {
    throw new Error('Local data bridge is not available in this environment');
  }

  const result = await bridge.invoke(domain, op, args);
  if (!result.success) {
    throw new Error(result.message || 'Local data call failed');
  }
  return result.data as T;
}
