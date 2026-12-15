/** `Promise.all` over `items`, at most `limit` running at once, results in input order.
 * Stops scheduling further items on first error and waits for in-flight workers to settle
 * before rethrowing so sibling workers never outlive the caller. */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
  options?: { onError?: (error: unknown) => void },
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index]);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
          options?.onError?.(error);
        }
        return;
      }
    }
  };
  await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw firstError;
  return results;
}
