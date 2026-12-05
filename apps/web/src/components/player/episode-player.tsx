'use client';

import { useEffect, useRef, useState } from 'react';
import type { EpisodeStreams } from '@projekt-manga/types';
import { SelectMenu } from '@/components/ui/select-menu';

/**
 * One episode in the browser's own video controls (play, seek, volume, captions,
 * fullscreen, picture-in-picture, all keyboard accessible). HLS goes through hls.js, loaded
 * only when needed; Safari plays HLS natively, and MP4 always plays natively.
 */
export function EpisodePlayer({
  streams,
  startAt,
  onTime,
  onEnded,
}: {
  streams: EpisodeStreams;
  startAt: number;
  /** Every time update; `now` marks moments that should be saved straight away. */
  onTime: (position: number, duration: number | undefined, now?: boolean) => void;
  onEnded: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [choice, setChoice] = useState(0);
  const [failed, setFailed] = useState<string | null>(null);
  const stream = streams.streams[Math.min(choice, streams.streams.length - 1)];
  // A quality switch keeps the place; the first load starts at the saved position.
  const resumeFrom = useRef(startAt);

  useEffect(() => {
    const element = video.current;
    if (!element || !stream) return;
    setFailed(null);
    let destroyed = false;
    let detach = () => {};
    const seek = () => {
      if (resumeFrom.current > 0) element.currentTime = resumeFrom.current;
    };
    element.addEventListener('loadedmetadata', seek, { once: true });

    if (stream.type === 'hls' && !element.canPlayType('application/vnd.apple.mpegurl')) {
      void import('hls.js').then(({ default: Hls }) => {
        if (destroyed) return;
        if (!Hls.isSupported()) {
          setFailed("This browser can't play this video.");
          return;
        }
        const hls = new Hls();
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal) setFailed('The video stopped loading. Try another quality or reopen it.');
        });
        hls.loadSource(stream.url);
        hls.attachMedia(element);
        detach = () => hls.destroy();
      });
    } else {
      element.src = stream.url;
      detach = () => {
        element.removeAttribute('src');
        element.load();
      };
    }
    return () => {
      destroyed = true;
      resumeFrom.current = element.currentTime || resumeFrom.current;
      element.removeEventListener('loadedmetadata', seek);
      detach();
    };
  }, [stream]);

  const report = (now = false) => {
    const element = video.current;
    if (element) onTime(element.currentTime, element.duration || undefined, now);
  };

  return (
    // The player fills its frame; the quality picker and any failure sit on the video, so the
    // page around it can be a dark theatre.
    <div className="group/player relative">
      <video
        ref={video}
        controls
        playsInline
        autoPlay
        crossOrigin="anonymous"
        className="block aspect-video w-full bg-black"
        onTimeUpdate={() => report()}
        onPause={() => report(true)}
        onSeeked={() => report(true)}
        onEnded={() => {
          report(true);
          onEnded();
        }}
        onError={() => setFailed('The video could not be played. Try another quality.')}
      >
        {(streams.subtitles ?? []).map((track, index) => (
          <track
            key={track.url}
            kind="subtitles"
            src={track.url}
            srcLang={track.lang}
            label={track.lang}
            default={index === 0}
          />
        ))}
      </video>
      {failed && (
        <p
          role="alert"
          className="absolute inset-x-4 top-4 rounded-xl bg-black/80 px-3 py-2 text-sm text-white backdrop-blur"
        >
          {failed}
        </p>
      )}
      {streams.streams.length > 1 && (
        <SelectMenu
          label="Quality"
          className="absolute right-3 top-3 w-40 opacity-0 transition focus-within:opacity-100 group-hover/player:opacity-100"
          value={String(choice)}
          onChange={(value) => setChoice(Number(value))}
          options={streams.streams.map((option, index) => ({
            value: String(index),
            label: option.quality || `Stream ${index + 1}`,
          }))}
        />
      )}
    </div>
  );
}
