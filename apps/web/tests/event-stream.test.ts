import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openEventStream } from '@projekt-manga/api-client/eventStream';

/** Stands in for the browser's EventSource: each test drives its connections by hand. */
class FakeEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static made: FakeEventSource[] = [];
  readyState = FakeEventSource.CONNECTING;
  constructor(readonly url: string) {
    super();
    FakeEventSource.made.push(this);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
  /** The server answered with an error status: the browser gives up on this connection. */
  refuse() {
    this.readyState = FakeEventSource.CLOSED;
    this.dispatchEvent(new Event('error'));
  }
  /** The connection dropped: the browser retries it itself. */
  drop() {
    this.readyState = FakeEventSource.CONNECTING;
    this.dispatchEvent(new Event('error'));
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.made = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('openEventStream', () => {
  it('opens a new connection, with its listeners, after the server refused one', () => {
    const attach = vi.fn();
    openEventStream('/api/events', undefined, attach);
    FakeEventSource.made[0]!.refuse();
    vi.advanceTimersByTime(999);
    expect(FakeEventSource.made).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.made).toHaveLength(2);
    expect(attach).toHaveBeenLastCalledWith(FakeEventSource.made[1]);
    // Waits longer each time it is refused again.
    FakeEventSource.made[1]!.refuse();
    vi.advanceTimersByTime(1_999);
    expect(FakeEventSource.made).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.made).toHaveLength(3);
  });

  it('leaves a dropped connection to the browser, and stops for good once closed', () => {
    const close = openEventStream('/api/events', undefined, () => {});
    FakeEventSource.made[0]!.drop();
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.made).toHaveLength(1);
    FakeEventSource.made[0]!.refuse();
    close();
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.made).toHaveLength(1);
    expect(FakeEventSource.made[0]!.readyState).toBe(FakeEventSource.CLOSED);
  });
});
