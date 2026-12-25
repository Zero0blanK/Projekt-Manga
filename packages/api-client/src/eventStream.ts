/**
 * An EventSource that comes back after the server refused it. The browser retries a dropped
 * stream on its own, but gives up for good on an error response (a 500 from the web app's
 * proxy while the API is still starting, say), which left the page without live updates
 * until it was reloaded. `attach` adds the listeners to each new connection.
 * Browser-only (relies on the global EventSource). Returns a function that closes it.
 */
export function openEventStream(
  url: string,
  init: EventSourceInit | undefined,
  attach: (source: EventSource) => void,
): () => void {
  let source: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1_000;
  let closed = false;
  const open = () => {
    if (closed) return;
    retry = undefined;
    const current = new EventSource(url, init);
    source = current;
    current.addEventListener('open', () => {
      if (current === source) delay = 1_000;
    });
    current.addEventListener('error', () => {
      if (closed || current !== source || current.readyState !== EventSource.CLOSED) return;
      if (retry !== undefined) return;
      retry = setTimeout(open, delay);
      delay = Math.min(delay * 2, 30_000);
    });
    attach(current);
  };
  open();
  return () => {
    closed = true;
    clearTimeout(retry);
    retry = undefined;
    source?.close();
    source = undefined;
  };
}
