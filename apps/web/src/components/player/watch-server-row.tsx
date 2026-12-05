'use client';

import { useMemo } from 'react';
import type { EpisodeStreams } from '@projekt-manga/types';
import { AudioLines, Captions, Server, SlidersHorizontal } from 'lucide-react';
import { SelectMenu, type SelectMenuOption } from '@/components/ui/select-menu';
import { cn } from '@/lib/utils';
import {
  availableAudioTracks,
  filterStreamsByAudioTrack,
  labelStreamEntries,
  type AudioTrack,
  type HlsAudioTrackInfo,
  type HlsQualityLevel,
} from './watch-helpers';

export interface WatchServerRowProps {
  streams: EpisodeStreams;
  selectedStreamIndex: number;
  onSelectStream: (streamIndex: number) => void;
  audioTrack: AudioTrack | null;
  onSelectAudioTrack: (track: AudioTrack) => void;
  /** Selected subtitle URL, or `null` when subtitles are off. */
  selectedSubtitleUrl: string | null;
  onSelectSubtitle: (url: string | null) => void;
  /** Adaptive HLS quality levels exposed by the active manifest. */
  hlsLevels?: readonly HlsQualityLevel[];
  selectedHlsLevel?: number;
  activeHlsLevel?: number;
  onSelectHlsLevel?: (level: number) => void;
  /** Embedded HLS audio tracks exposed by the active manifest. */
  hlsAudioTracks?: readonly HlsAudioTrackInfo[];
  selectedHlsAudioTrack?: number;
  onSelectHlsAudioTrack?: (trackId: number) => void;
}

const SUBTITLE_OFF_VALUE = '__off__';

export function WatchServerRow({
  streams,
  selectedStreamIndex,
  onSelectStream,
  audioTrack,
  onSelectAudioTrack,
  selectedSubtitleUrl,
  onSelectSubtitle,
  hlsLevels = [],
  selectedHlsLevel = -1,
  activeHlsLevel = -1,
  onSelectHlsLevel,
  hlsAudioTracks = [],
  selectedHlsAudioTrack = -1,
  onSelectHlsAudioTrack,
}: WatchServerRowProps) {
  const tracks = useMemo(() => availableAudioTracks(streams.streams), [streams.streams]);
  const activeTrack = audioTrack && tracks.includes(audioTrack) ? audioTrack : (tracks[0] ?? null);

  const visibleStreams = useMemo(() => {
    const filtered = filterStreamsByAudioTrack(streams.streams, activeTrack);
    return labelStreamEntries(filtered);
  }, [streams.streams, activeTrack]);

  const subtitleOptions = useMemo<SelectMenuOption[]>(() => {
    const subtitles = streams.subtitles ?? [];
    if (subtitles.length === 0) return [];
    const langCounts = new Map<string, number>();
    for (const sub of subtitles) {
      const key = sub.lang || 'Unknown';
      langCounts.set(key, (langCounts.get(key) ?? 0) + 1);
    }
    const seen = new Map<string, number>();
    return [
      { value: SUBTITLE_OFF_VALUE, label: 'Off' },
      ...subtitles.map((sub) => {
        const base = sub.lang || 'Unknown';
        if ((langCounts.get(base) ?? 0) <= 1) {
          return { value: sub.url, label: base };
        }
        const ordinal = (seen.get(base) ?? 0) + 1;
        seen.set(base, ordinal);
        return { value: sub.url, label: `${base} (${ordinal})` };
      }),
    ];
  }, [streams.subtitles]);

  const hlsQualityOptions = useMemo<SelectMenuOption[]>(() => {
    if (hlsLevels.length <= 1) return [];
    const autoActive = hlsLevels.find((lvl) => lvl.index === activeHlsLevel);
    return [
      {
        value: '-1',
        label: autoActive ? `Auto (${autoActive.label})` : 'Auto',
      },
      ...hlsLevels.map((lvl) => ({
        value: String(lvl.index),
        label: lvl.label,
      })),
    ];
  }, [hlsLevels, activeHlsLevel]);

  const hlsAudioOptions = useMemo<SelectMenuOption[]>(() => {
    if (hlsAudioTracks.length <= 1) return [];
    return hlsAudioTracks.map((track) => ({
      value: String(track.id),
      label: track.name,
    }));
  }, [hlsAudioTracks]);

  if (
    streams.streams.length === 0 &&
    subtitleOptions.length === 0 &&
    hlsQualityOptions.length === 0 &&
    hlsAudioOptions.length === 0
  ) {
    return null;
  }

  return (
    <div
      aria-label="Stream servers and subtitles"
      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/50 bg-card/60 p-3 backdrop-blur"
    >
      <div className="flex flex-wrap items-center gap-3">
        {tracks.length > 0 && (
          <div className="flex items-center gap-1.5" role="group" aria-label="Audio track">
            <span className="text-xs font-medium text-muted-foreground">Audio</span>
            <div className="inline-flex rounded-xl border border-border/60 bg-background/60 p-0.5">
              {tracks.map((track) => {
                const active = activeTrack === track;
                return (
                  <button
                    key={track}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onSelectAudioTrack(track)}
                    className={cn(
                      'inline-flex min-h-10 items-center justify-center rounded-lg px-3 text-xs font-semibold uppercase tracking-wide transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                      active
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                    )}
                  >
                    {track === 'sub' ? 'Sub' : 'Dub'}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {visibleStreams.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Servers">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Server className="h-3.5 w-3.5" aria-hidden />
              Server
            </span>
            {visibleStreams.map((item) => {
              const active = item.index === selectedStreamIndex;
              return (
                <button
                  key={`${item.index}-${item.stream.url}`}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onSelectStream(item.index)}
                  className={cn(
                    'inline-flex min-h-10 items-center justify-center rounded-xl border px-3 py-2 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                    active
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border/60 bg-background/60 text-foreground hover:bg-accent',
                  )}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        {hlsQualityOptions.length > 0 && onSelectHlsLevel && (
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden />
              Quality
            </span>
            <SelectMenu
              label="Stream quality"
              value={String(selectedHlsLevel)}
              options={hlsQualityOptions}
              onChange={(value) => onSelectHlsLevel(Number(value))}
              className="h-10 min-h-10 min-w-32 rounded-xl"
            />
          </div>
        )}

        {hlsAudioOptions.length > 0 && onSelectHlsAudioTrack && (
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <AudioLines className="h-3.5 w-3.5" aria-hidden />
              Track
            </span>
            <SelectMenu
              label="Embedded audio"
              value={String(selectedHlsAudioTrack)}
              options={hlsAudioOptions}
              onChange={(value) => onSelectHlsAudioTrack(Number(value))}
              className="h-10 min-h-10 min-w-32 rounded-xl"
            />
          </div>
        )}

        {subtitleOptions.length > 0 && (
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Captions className="h-4 w-4" aria-hidden />
              Subtitles
            </span>
            <SelectMenu
              label="Subtitles"
              value={selectedSubtitleUrl ?? SUBTITLE_OFF_VALUE}
              options={subtitleOptions}
              onChange={(value) => onSelectSubtitle(value === SUBTITLE_OFF_VALUE ? null : value)}
              className="h-10 min-h-10 min-w-36 rounded-xl"
            />
          </div>
        )}
      </div>
    </div>
  );
}
