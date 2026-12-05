'use client';

import { Field, Group, Panel, ToggleSwitch } from '@/components/settings/field-controls';
import { SelectMenu } from '@/components/ui/select-menu';
import { useProfilePreference } from '@/lib/profile-preferences';

export type WatchAspectMode = 'contain' | 'cover' | 'fill';
export type WatchSubtitleSize = 'small' | 'medium' | 'large';

const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;
const SKIP_INTRO_OPTIONS = [60, 75, 80, 85, 90, 95, 105, 120] as const;

const ASPECT_OPTIONS: Array<{ value: WatchAspectMode; label: string }> = [
  { value: 'contain', label: 'Fit (contain)' },
  { value: 'cover', label: 'Fill screen (crop)' },
  { value: 'fill', label: 'Stretch' },
];

const SUBTITLE_SIZE_OPTIONS: Array<{ value: WatchSubtitleSize; label: string }> = [
  { value: 'small', label: 'Small' },
  { value: 'medium', label: 'Medium' },
  { value: 'large', label: 'Large' },
];

const parseBool =
  (fallback: boolean) =>
  (value: unknown): boolean =>
    typeof value === 'boolean' ? value : fallback;

const parseAutoPlay = parseBool(true);
const parseAutoNext = parseBool(true);
const parseAutoFallback = parseBool(true);

const parsePlaybackRate = (value: unknown): number => {
  const numeric = typeof value === 'number' ? value : Number(value);
  return PLAYBACK_RATES.includes(numeric as (typeof PLAYBACK_RATES)[number]) ? numeric : 1;
};

const parseAspectMode = (value: unknown): WatchAspectMode =>
  value === 'cover' || value === 'fill' ? value : 'contain';

const parseSkipIntroSec = (value: unknown): number => {
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) && numeric >= 0 && numeric <= 600 ? Math.round(numeric) : 85;
};

const parseSubtitleSize = (value: unknown): WatchSubtitleSize =>
  value === 'small' || value === 'large' ? value : 'medium';

/**
 * Settings › Player: video playback defaults shared with the anime player via
 * profile preferences (`watch-*` keys).
 */
export function PlayerPanel() {
  const [autoPlay, setAutoPlay] = useProfilePreference('watch-auto-play', parseAutoPlay, true);
  const [autoNext, setAutoNext] = useProfilePreference('watch-auto-next', parseAutoNext, true);
  const [autoFallback, setAutoFallback] = useProfilePreference(
    'watch-auto-fallback',
    parseAutoFallback,
    true,
  );
  const [playbackRate, setPlaybackRate] = useProfilePreference(
    'watch-playback-rate',
    parsePlaybackRate,
    1,
  );
  const [aspectMode, setAspectMode] = useProfilePreference<WatchAspectMode>(
    'watch-aspect-mode',
    parseAspectMode,
    'contain',
  );
  const [skipIntroSec, setSkipIntroSec] = useProfilePreference(
    'watch-skip-intro-sec',
    parseSkipIntroSec,
    85,
  );
  const [subtitleSize, setSubtitleSize] = useProfilePreference<WatchSubtitleSize>(
    'watch-subtitle-size',
    parseSubtitleSize,
    'medium',
  );

  return (
    <div className="space-y-6">
      <Panel title="Player" subtitle="Video playback, episode flow, aspect mode and subtitles">
        <Group label="Playback" />
        <Field label="Autoplay episodes" hint="Start playback as soon as an episode loads">
          <ToggleSwitch on={autoPlay} onToggle={() => setAutoPlay((v) => !v)} />
        </Field>
        <Field
          label="Autoplay next episode"
          hint="Automatically continue to the next episode when playback ends"
        >
          <ToggleSwitch on={autoNext} onToggle={() => setAutoNext((v) => !v)} />
        </Field>
        <Field
          label="Automatic stream fallback"
          hint="Switch to the next available stream if the active mirror fails to play"
        >
          <ToggleSwitch on={autoFallback} onToggle={() => setAutoFallback((v) => !v)} />
        </Field>
        <Field label="Default playback speed" hint="Applied when opening an episode">
          <SelectMenu
            label="Default playback speed"
            value={String(playbackRate)}
            options={PLAYBACK_RATES.map((rate) => ({ value: String(rate), label: `${rate}x` }))}
            onChange={(next) => setPlaybackRate(Number(next))}
          />
        </Field>
        <Field
          label="Intro skip length"
          hint="How many seconds the Skip Intro action jumps forward"
        >
          <SelectMenu
            label="Intro skip length"
            value={String(skipIntroSec)}
            options={SKIP_INTRO_OPTIONS.map((sec) => ({ value: String(sec), label: `${sec}s` }))}
            onChange={(next) => setSkipIntroSec(Number(next))}
          />
        </Field>

        <Group label="Display & subtitles" />
        <Field label="Video aspect mode" hint="How video fits inside the player frame">
          <SelectMenu
            label="Video aspect mode"
            value={aspectMode}
            options={ASPECT_OPTIONS}
            onChange={(next) => setAspectMode(parseAspectMode(next))}
          />
        </Field>
        <Field label="Subtitle size" hint="Text scale for soft-subtitled streams">
          <SelectMenu
            label="Subtitle size"
            value={subtitleSize}
            options={SUBTITLE_SIZE_OPTIONS}
            onChange={(next) => setSubtitleSize(parseSubtitleSize(next))}
          />
        </Field>
      </Panel>
    </div>
  );
}
