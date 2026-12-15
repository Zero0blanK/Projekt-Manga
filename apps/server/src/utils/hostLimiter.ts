import { ServiceUnavailableError } from './customErrors.js';

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup?: () => void;
}

/**
 * Caps how many requests run at once against one upstream host.
 *
 * A reader opens a chapter and asks for every page at once; forwarding that burst
 * unchanged to an image CDN gets the server rate-limited or blocked. Requests beyond the cap wait their turn,
 * in arrival order, bounded by `maxQueue` and cancellable via `AbortSignal`.
 */
export class HostLimiter {
  private readonly active = new Map<string, number>();
  private readonly waiting = new Map<string, Waiter[]>();

  constructor(
    private readonly perHost: number,
    private readonly maxQueue = 200,
  ) {}

  async run<T>(host: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(host, signal);
    try {
      return await task();
    } finally {
      this.release(host);
    }
  }

  private acquire(host: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(
        new ServiceUnavailableError('Request cancelled while waiting for host slot'),
      );
    }
    const running = this.active.get(host) ?? 0;
    if (running < this.perHost) {
      this.active.set(host, running + 1);
      return Promise.resolve();
    }
    const queue = this.waiting.get(host) ?? [];
    if (queue.length >= this.maxQueue) {
      return Promise.reject(
        new ServiceUnavailableError(`Too many queued requests for host ${host}`),
      );
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { resolve, reject };
      if (signal) {
        const onAbort = () => {
          const list = this.waiting.get(host);
          if (list) {
            const index = list.indexOf(waiter);
            if (index !== -1) {
              list.splice(index, 1);
              if (list.length === 0) this.waiting.delete(host);
              reject(new ServiceUnavailableError('Request cancelled while waiting for host slot'));
            }
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      queue.push(waiter);
      this.waiting.set(host, queue);
    });
  }

  private release(host: string): void {
    const queue = this.waiting.get(host);
    const next = queue?.shift();
    if (next) {
      // The slot passes straight to the next waiter; the active count is unchanged.
      if (!queue!.length) this.waiting.delete(host);
      next.cleanup?.();
      next.resolve();
      return;
    }
    const running = (this.active.get(host) ?? 1) - 1;
    if (running <= 0) this.active.delete(host);
    else this.active.set(host, running);
  }
}
