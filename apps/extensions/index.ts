export { getOrchestrator } from './features/Orchestrator.js';
export { getCacheStats } from './utils/scraper.js';
export { getSourceCircuitBreaker } from './features/SourceCircuitBreaker.js';
export type { ProxyPoolStats } from './features/ProxyManager.js';
export type { DetectionStats, LogEntry } from './features/DetectionLogger.js';
export type { CacheStats } from './utils/cache.js';
export type { CircuitBreakerStats } from './features/SourceCircuitBreaker.js';

export { spawnSandboxedSource } from './sandbox/index.js';
export type { SandboxedSourceMetadata, SandboxedSourceOptions } from './sandbox/index.js';
