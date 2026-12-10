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
  let source: EventSource;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1_000;
  let closed = false;
  const open = () => {
    source = new EventSource(url, init);
    source.addEventListener('open', () => {
      delay = 1_000;
    });
    source.addEventListener('error', () => {
      if (closed || source.readyState !== EventSource.CLOSED) return;
      retry = setTimeout(open, delay);
      delay = Math.min(delay * 2, 30_000);
    });
    attach(source);
  };
  open();
  return () => {
    closed = true;
    clearTimeout(retry);
    source.close();
  };
}
