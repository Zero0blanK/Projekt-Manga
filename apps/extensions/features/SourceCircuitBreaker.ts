// Tracks consecutive failures per source and short-circuits during cooldown to skip browser launches.

import { getBreakerFailureThreshold, getBreakerCooldownMs } from '../config/source.config.js';

export interface CircuitBreakerStats {
  source: string;
  consecutiveFailures: number;
  isOpen: boolean;
  openRemainingMs: number;
}

interface BreakerEntry {
  consecutiveFailures: number;
  openUntil: number;
}

const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_COOLDOWN_MS = 2 * 60 * 1000;

export class SourceCircuitBreaker {
  private state = new Map<string, BreakerEntry>();

  constructor(
    private failureThreshold: number = DEFAULT_FAILURE_THRESHOLD,
    private cooldownMs: number = DEFAULT_COOLDOWN_MS,
  ) {}

  /** Remaining cooldown in ms when open, or 0 when closed (lazily resets expired entries). */
  getOpenRemainingMs(source: string): number {
    const entry = this.state.get(source);
    if (!entry || entry.openUntil === 0) {
      return 0;
    }

    const remaining = entry.openUntil - Date.now();
    if (remaining <= 0) {
      entry.openUntil = 0;
      entry.consecutiveFailures = 0;
      return 0;
    }

    return remaining;
  }

  recordSuccess(source: string): void {
    this.state.delete(source);
  }

  recordFailure(source: string): void {
    const entry = this.state.get(source) || { consecutiveFailures: 0, openUntil: 0 };
    entry.consecutiveFailures++;

    if (entry.consecutiveFailures >= this.failureThreshold) {
      entry.openUntil = Date.now() + this.cooldownMs;
    }

    this.state.set(source, entry);
  }

  getStats(): CircuitBreakerStats[] {
    const now = Date.now();
    return Array.from(this.state.entries()).map(([source, entry]) => ({
      source,
      consecutiveFailures: entry.consecutiveFailures,
      isOpen: entry.openUntil > now,
      openRemainingMs: Math.max(0, entry.openUntil - now),
    }));
  }

  setFailureThreshold(threshold: number): void {
    this.failureThreshold = threshold;
  }

  setCooldownMs(cooldownMs: number): void {
    this.cooldownMs = cooldownMs;
  }

  reset(source?: string): void {
    if (source) {
      this.state.delete(source);
    } else {
      this.state.clear();
    }
  }
}

let breakerInstance: SourceCircuitBreaker | null = null;

export function getSourceCircuitBreaker(): SourceCircuitBreaker {
  if (!breakerInstance) {
    breakerInstance = new SourceCircuitBreaker(
      getBreakerFailureThreshold(),
      getBreakerCooldownMs(),
    );
  }
  return breakerInstance;
}

export function resetSourceCircuitBreaker(): void {
  breakerInstance = null;
}
