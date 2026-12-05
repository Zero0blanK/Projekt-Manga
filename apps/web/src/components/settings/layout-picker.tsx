'use client';

import type { ReactNode } from 'react';
import { Check } from 'lucide-react';
import { actions, useSetting } from '@/lib/app-store';

export interface LayoutOption {
  value: string;
  label: string;
  hint: string;
  /** A skeleton of the page in this layout. */
  preview: ReactNode;
}

/** A page layout setting, picked from skeleton previews of each layout. */
export function LayoutPicker({
  settingKey,
  label,
  hint,
  options,
  defaultValue,
}: {
  settingKey: string;
  label: string;
  hint: string;
  options: LayoutOption[];
  defaultValue: string;
}) {
  const stored = String(useSetting(settingKey, defaultValue));
  const value = options.some((option) => option.value === stored) ? stored : defaultValue;
  return (
    <div role="radiogroup" aria-label={label}>
      <div className="text-sm font-medium text-foreground">{label}</div>
      <div className="mt-1 text-xs text-muted-foreground">{hint}</div>
      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {options.map((option) => {
          const selected = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => actions.setSetting(settingKey, option.value)}
              className={`relative rounded-xl border p-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                selected
                  ? 'border-primary ring-1 ring-primary/40'
                  : 'border-border/60 hover:border-border'
              }`}
            >
              <div
                aria-hidden
                className="h-32 overflow-hidden rounded-lg border border-border/40 bg-background p-2"
              >
                {option.preview}
              </div>
              <div className="mt-2 flex items-center justify-between gap-2">
                <span
                  className={`text-sm font-medium ${selected ? 'text-primary' : 'text-foreground'}`}
                >
                  {option.label}
                </span>
                {selected && (
                  <span className="grid h-4 w-4 place-items-center rounded-full bg-primary text-primary-foreground">
                    <Check className="h-2.5 w-2.5" />
                  </span>
                )}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">{option.hint}</div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/* Skeleton pieces: plain blocks in the shapes each layout puts on the page. */
const Bar = ({ className = '' }: { className?: string }) => (
  <div className={`h-1.5 rounded-full bg-muted-foreground/25 ${className}`} />
);
const Block = ({ className = '' }: { className?: string }) => (
  <div className={`rounded-md bg-muted ${className}`} />
);
const Card = ({ className = '', children }: { className?: string; children?: ReactNode }) => (
  <div className={`rounded-md border border-border/50 bg-card/60 ${className}`}>{children}</div>
);
const Pill = ({ className = '' }: { className?: string }) => (
  <div className={`h-2 w-6 rounded-full bg-muted ${className}`} />
);
const Rows = ({ count }: { count: number }) => (
  <div className="space-y-1">
    {Array.from({ length: count }, (_, row) => (
      <div key={row} className="flex items-center gap-1">
        <div className="h-2 w-2 rounded-sm bg-muted" />
        <Bar className="flex-1" />
      </div>
    ))}
  </div>
);
const Player = ({ className = '' }: { className?: string }) => (
  <div className={`grid place-items-center bg-black/80 ${className}`}>
    <div className="h-0 w-0 border-y-[5px] border-l-[8px] border-y-transparent border-l-white/70" />
  </div>
);

/** Title page, Classic: cover and details over the backdrop, chapters below. */
export function TitleClassicPreview() {
  return (
    <div className="flex h-full flex-col gap-2">
      <div className="flex gap-2">
        <Block className="h-14 w-10 shrink-0" />
        <div className="flex-1 space-y-1 pt-1">
          <Bar className="w-2/3 bg-foreground/40" />
          <Bar className="w-1/2" />
          <Bar className="w-1/3" />
          <div className="flex gap-1 pt-0.5">
            <Pill className="bg-primary/60" />
            <Pill />
            <Pill />
          </div>
        </div>
      </div>
      <Rows count={4} />
    </div>
  );
}

/** Title page, Panels: a cover card with stats beside a details panel and a chapter panel. */
export function TitlePanelsPreview() {
  return (
    <div className="flex h-full gap-2">
      <div className="w-12 shrink-0 space-y-1">
        <Card className="p-1">
          <Block className="h-14" />
        </Card>
        <div className="grid grid-cols-2 gap-0.5">
          <Block className="h-3" />
          <Block className="h-3" />
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Card className="space-y-1 p-1.5">
          <Bar className="w-1/2 bg-foreground/40" />
          <div className="flex gap-1">
            <Pill />
            <Pill />
            <Pill />
          </div>
          <Bar className="w-5/6" />
          <div className="flex gap-1 pt-0.5">
            <Pill className="w-8 bg-primary/60" />
            <Pill />
          </div>
        </Card>
        <Card className="flex-1 p-1.5">
          <Rows count={3} />
        </Card>
      </div>
    </div>
  );
}

/** Watch page, Panels: player with its control strip, episode and title cards, episodes beside. */
export function WatchPanelsPreview() {
  return (
    <div className="flex h-full gap-2">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Card className="overflow-hidden">
          <Player className="h-14" />
          <div className="flex gap-1 px-1 py-0.5">
            <Pill className="w-4" />
            <Pill className="w-4 bg-primary/60" />
            <Pill className="w-4" />
            <Pill className="ml-auto w-5" />
          </div>
        </Card>
        <Card className="flex items-center gap-1 p-1">
          <Bar className="w-1/3 bg-foreground/40" />
          <Pill className="ml-auto" />
          <Pill />
        </Card>
        <Card className="flex flex-1 gap-1 p-1">
          <Block className="h-full w-6" />
          <div className="flex-1 space-y-1">
            <Bar className="w-2/3 bg-foreground/40" />
            <Bar className="w-full" />
            <Bar className="w-1/2" />
          </div>
        </Card>
      </div>
      <Card className="w-[34%] shrink-0 space-y-1 p-1">
        {Array.from({ length: 4 }, (_, row) => (
          <div key={row} className="flex gap-1">
            <Block className={`h-4 w-7 shrink-0 ${row === 0 ? 'bg-primary/50' : ''}`} />
            <div className="flex-1 space-y-0.5 pt-0.5">
              <Bar className="w-full" />
              <Bar className="w-2/3" />
            </div>
          </div>
        ))}
      </Card>
    </div>
  );
}

/** Watch page, Classic: title above the player, a toolbar of buttons, an episode list beside. */
export function WatchClassicPreview() {
  return (
    <div className="flex h-full gap-2">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Bar className="w-1/3 bg-foreground/40" />
        <Player className="h-14 rounded-md" />
        <Card className="flex flex-wrap gap-1 p-1">
          <Pill className="bg-primary/60" />
          <Pill />
          <Pill />
          <Pill className="ml-auto bg-primary/60" />
        </Card>
        <Card className="flex flex-1 gap-1 p-1">
          <Block className="h-full w-5" />
          <div className="flex-1 space-y-1">
            <Bar className="w-1/2 bg-foreground/40" />
            <Bar className="w-full" />
          </div>
        </Card>
      </div>
      <Card className="w-[34%] shrink-0 p-1">
        <Rows count={6} />
      </Card>
    </div>
  );
}
