'use client';

import { useEffect, useRef, useState } from 'react';

const PREVIEW_WIDTH = 160;
const DEFAULT_PREVIEW_HEIGHT = 90;
const MAX_CACHED_FRAMES = 120;
const SEEK_DEBOUNCE_MS = 80;
const SEEK_TIMEOUT_MS = 4000;

interface PreviewHlsLike {
  currentLevel: number;
  levels?: Array<{ height?: number; bitrate?: number }>;
  startLoad: (startPosition?: number) => void;
  stopLoad: () => void;
  destroy: () => void;
}

/**
 * Quantizes a hover timestamp into a cache bucket so scrubbing back and forth reuses
 * decoded frames instead of seeking on every pixel. Uses 2-second steps for standard
 * episodes and widens proportionally for multi-hour videos.
 */
export function previewBucket(seconds: number, duration: number): number {
  if (!Number.isFinite(seconds) || !Number.isFinite(duration) || duration <= 0) return 0;
  const clamped = Math.min(duration, Math.max(0, seconds));
  const step = Math.max(2, Math.round(duration / 900));
  const snapped = Math.round(clamped / step) * step;
  return Math.min(snapped, Math.max(0, duration - 0.1));
}

/** Picks the lowest-resolution HLS level so preview seeks transfer tiny segments. */
export function pickLowestHlsLevel(
  levels: ReadonlyArray<{ height?: number; bitrate?: number }> | undefined,
): number {
  if (!levels || levels.length === 0) return -1;
  let bestIndex = 0;
  let bestHeight = Infinity;
  let bestBitrate = Infinity;
  for (let i = 0; i < levels.length; i += 1) {
    const level = levels[i];
    const height = level?.height && level.height > 0 ? level.height : Infinity;
    const bitrate = level?.bitrate && level.bitrate > 0 ? level.bitrate : Infinity;
    if (i === 0 || height < bestHeight || (height === bestHeight && bitrate < bestBitrate)) {
      bestIndex = i;
      bestHeight = height;
      bestBitrate = bitrate;
    }
  }
  return bestIndex;
}

function readCachedFrame(cache: Map<number, string>, bucket: number): string | null {
  const hit = cache.get(bucket);
  if (!hit) return null;
  // Refresh LRU recency.
  cache.delete(bucket);
  cache.set(bucket, hit);
  return hit;
}

function writeCachedFrame(cache: Map<number, string>, bucket: number, dataUrl: string): void {
  if (cache.has(bucket)) {
    cache.delete(bucket);
  } else if (cache.size >= MAX_CACHED_FRAMES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(bucket, dataUrl);
}

export interface UseSeekPreviewOptions {
  streamUrl: string | null;
  streamType: 'hls' | 'mp4' | null;
  duration: number;
  hoverTime: number | null;
}

export interface SeekPreviewState {
  /** Data URL (`image/jpeg`) of the decoded frame, or null before the first frame loads. */
  thumbnailUrl: string | null;
  /** True while seeking/decoding an uncached hovered timestamp. */
  loading: boolean;
  /** False when preview decoding isn't supported or failed (falls back to timecode-only). */
  available: boolean;
}

/**
 * Lazily decodes low-resolution hover thumbnails for the player seek bar using a muted,
 * offscreen `<video>` (and a lowest-quality `hls.js` instance for HLS streams) backed by
 * a bounded LRU canvas frame cache. Does zero network work until the user hovers the bar.
 */
export function useSeekPreview({
  streamUrl,
  streamType,
  duration,
  hoverTime,
}: UseSeekPreviewOptions): SeekPreviewState {
  const [thumbnailUrl, setThumbnailUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [activated, setActivated] = useState(false);

  const cacheRef = useRef<Map<number, string>>(new Map());
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hlsRef = useRef<PreviewHlsLike | null>(null);
  const readyRef = useRef(false);
  const seekingRef = useRef(false);
  const activeBucketRef = useRef<number | null>(null);
  const pendingBucketRef = useRef<number | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seekTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startSeekRef = useRef<(bucket: number) => void>(() => {});

  const canPreview = Boolean(streamUrl && streamType && Number.isFinite(duration) && duration > 0);
  const available = canPreview && !failed;

  // Reset decoder activation, cache, and error state whenever the stream changes.
  useEffect(() => {
    cacheRef.current.clear();
    setThumbnailUrl(null);
    setLoading(false);
    setFailed(false);
    setActivated(false);
    readyRef.current = false;
    seekingRef.current = false;
    activeBucketRef.current = null;
    pendingBucketRef.current = null;
  }, [streamUrl, streamType]);

  // Activate the offscreen decoder lazily on the first hover of the current stream.
  useEffect(() => {
    if (hoverTime !== null && available && !activated) {
      setActivated(true);
    }
  }, [hoverTime, available, activated]);

  // Own the hidden <video> + optional hls.js instance once activated.
  useEffect(() => {
    if (!activated || !streamUrl || !streamType || typeof document === 'undefined') return;

    let destroyed = false;
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.crossOrigin = 'anonymous';
    videoRef.current = video;

    const canvas = document.createElement('canvas');
    canvas.width = PREVIEW_WIDTH;
    canvas.height = DEFAULT_PREVIEW_HEIGHT;
    canvasRef.current = canvas;

    const clearSeekTimer = () => {
      if (seekTimerRef.current) {
        clearTimeout(seekTimerRef.current);
        seekTimerRef.current = null;
      }
    };

    const failPreview = () => {
      if (destroyed) return;
      clearSeekTimer();
      seekingRef.current = false;
      pendingBucketRef.current = null;
      setLoading(false);
      setFailed(true);
    };

    const performSeek = (bucket: number) => {
      if (destroyed || !readyRef.current) return;
      const cached = readCachedFrame(cacheRef.current, bucket);
      if (cached) {
        setThumbnailUrl(cached);
        setLoading(false);
        return;
      }
      if (seekingRef.current) {
        pendingBucketRef.current = bucket;
        return;
      }
      seekingRef.current = true;
      activeBucketRef.current = bucket;
      pendingBucketRef.current = null;
      setLoading(true);
      clearSeekTimer();
      seekTimerRef.current = setTimeout(() => {
        if (destroyed) return;
        seekingRef.current = false;
        const queued = pendingBucketRef.current;
        pendingBucketRef.current = null;
        if (queued !== null) {
          performSeek(queued);
        } else {
          hlsRef.current?.stopLoad();
          setLoading(false);
        }
      }, SEEK_TIMEOUT_MS);

      try {
        if (hlsRef.current) {
          hlsRef.current.startLoad(bucket);
        }
        // If the video is already parked at this exact timestamp, capture immediately.
        if (Math.abs(video.currentTime - bucket) < 0.05 && video.readyState >= 2) {
          captureFrame();
          return;
        }
        video.currentTime = bucket;
      } catch {
        failPreview();
      }
    };

    const captureFrame = () => {
      if (destroyed) return;
      clearSeekTimer();
      const bucket = activeBucketRef.current;
      seekingRef.current = false;

      if (bucket !== null && video.videoWidth > 0 && video.videoHeight > 0) {
        const aspectHeight = Math.round((PREVIEW_WIDTH * video.videoHeight) / video.videoWidth);
        canvas.width = PREVIEW_WIDTH;
        canvas.height = Math.max(72, Math.min(120, aspectHeight || DEFAULT_PREVIEW_HEIGHT));
        const ctx = canvas.getContext('2d');
        if (ctx) {
          try {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
            if (dataUrl.startsWith('data:image/')) {
              writeCachedFrame(cacheRef.current, bucket, dataUrl);
              setThumbnailUrl(dataUrl);
            }
          } catch {
            // Cross-origin frame access blocked (tainted canvas) — degrade gracefully.
            failPreview();
            return;
          }
        }
      }

      const nextBucket = pendingBucketRef.current;
      pendingBucketRef.current = null;
      if (nextBucket !== null && nextBucket !== bucket) {
        performSeek(nextBucket);
      } else {
        hlsRef.current?.stopLoad();
        setLoading(false);
      }
    };

    startSeekRef.current = performSeek;

    const onSeeked = () => captureFrame();
    const onLoadedMetadata = () => {
      if (destroyed) return;
      readyRef.current = true;
      const queued = pendingBucketRef.current;
      pendingBucketRef.current = null;
      if (queued !== null) {
        performSeek(queued);
      }
    };
    const onError = () => {
      if (hlsRef.current || !video.getAttribute('src')) return;
      failPreview();
    };

    video.addEventListener('seeked', onSeeked);
    video.addEventListener('loadedmetadata', onLoadedMetadata);
    video.addEventListener('error', onError);

    let detach = () => {};

    if (streamType === 'hls') {
      void import('hls.js')
        .then(({ default: Hls }) => {
          if (destroyed) return;
          if (!Hls.isSupported()) {
            if (video.canPlayType('application/vnd.apple.mpegurl')) {
              video.src = streamUrl;
              video.load();
              detach = () => {
                video.removeAttribute('src');
                video.load();
              };
              return;
            }
            failPreview();
            return;
          }
          const hls = new Hls({
            enableWorker: true,
            autoStartLoad: false,
            startLevel: 0,
            maxBufferLength: 2,
            maxMaxBufferLength: 4,
            backBufferLength: 0,
            fragLoadingMaxRetry: 1,
            manifestLoadingMaxRetry: 1,
            levelLoadingMaxRetry: 1,
          });
          hlsRef.current = hls as unknown as PreviewHlsLike;

          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (destroyed) return;
            const lowest = pickLowestHlsLevel(hls.levels);
            if (lowest >= 0) {
              hls.currentLevel = lowest;
            }
            readyRef.current = true;
            const queued = pendingBucketRef.current;
            pendingBucketRef.current = null;
            if (queued !== null) {
              performSeek(queued);
            }
          });

          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (destroyed || !data?.fatal) return;
            hls.destroy();
            hlsRef.current = null;
            failPreview();
          });

          hls.loadSource(streamUrl);
          hls.attachMedia(video);
          detach = () => {
            hlsRef.current = null;
            hls.destroy();
          };
        })
        .catch(() => {
          failPreview();
        });
    } else {
      video.src = streamUrl;
      video.load();
      detach = () => {
        video.removeAttribute('src');
        video.load();
      };
    }

    return () => {
      destroyed = true;
      readyRef.current = false;
      seekingRef.current = false;
      startSeekRef.current = () => {};
      clearSeekTimer();
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      video.removeEventListener('error', onError);
      video.pause();
      detach();
      videoRef.current = null;
      canvasRef.current = null;
    };
  }, [activated, streamUrl, streamType]);

  // Respond to hover timestamp updates: instant LRU hit or debounced offscreen seek.
  useEffect(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (hoverTime === null || !available) {
      pendingBucketRef.current = null;
      if (!seekingRef.current) setLoading(false);
      return;
    }

    const bucket = previewBucket(hoverTime, duration);
    const cached = readCachedFrame(cacheRef.current, bucket);
    if (cached) {
      pendingBucketRef.current = null;
      setThumbnailUrl(cached);
      setLoading(false);
      return;
    }

    setLoading(true);
    pendingBucketRef.current = bucket;
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      if (readyRef.current) {
        startSeekRef.current(bucket);
      }
    }, SEEK_DEBOUNCE_MS);
  }, [hoverTime, duration, available]);

  return { thumbnailUrl, loading, available };
}
