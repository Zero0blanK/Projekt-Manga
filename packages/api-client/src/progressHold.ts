/** Returns a promise that resolves when held writes may proceed, or null if unheld. */
export type ProgressWriteHold = () => Promise<void> | null;

let hold: ProgressWriteHold | null = null;
let tickets = 0;
const newestByKey = new Map<string, number>();

export function setProgressWriteHold(next: ProgressWriteHold | null): void {
  hold = next;
}

/** Waits while writes are held (e.g. during a restore); returns false if superseded by a newer write for `key`. */
export async function awaitProgressWrite(key: string): Promise<boolean> {
  const waiting = hold?.();
  if (!waiting) return true;
  const ticket = ++tickets;
  newestByKey.set(key, ticket);
  await waiting;
  if (newestByKey.get(key) !== ticket) return false;
  newestByKey.delete(key);
  return true;
}
