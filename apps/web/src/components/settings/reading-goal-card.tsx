'use client';

import { useId, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowUpRight,
  Check,
  Flame,
  Minus,
  Plus,
  Sparkles,
  Target,
  TrendingUp,
} from 'lucide-react';
import type { HistoryEntry } from '@projekt-manga/api-client';
import { Panel, useFieldSetting } from '@/components/settings/field-controls';
import {
  DEFAULT_GOAL_BY_PERIOD,
  GOAL_PERIODS,
  GOAL_PRESETS_BY_PERIOD,
  GOAL_STEP_BY_PERIOD,
  MAX_GOAL_COUNT,
  READING_GOAL_COUNT,
  READING_GOAL_PERIOD,
  clampGoalCount,
  goalInsights,
  goalPeriodPhrase,
  previousPeriodLabel,
  suggestedGoalCount,
  type GoalPeriod,
} from '@/lib/reading-stats';

const RING_SIZE = 92;
const RING_STROKE = 7;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const PERIOD_LABELS: Record<GoalPeriod, { short: string; per: string }> = {
  Day: { short: 'Daily', per: 'day' },
  Week: { short: 'Weekly', per: 'week' },
  Month: { short: 'Monthly', per: 'month' },
  Year: { short: 'Yearly', per: 'year' },
};

function formatCount(value: number): string {
  return value.toLocaleString();
}

function formatPace(value: number): string {
  return value >= 10 || Number.isInteger(value) ? formatCount(Math.round(value)) : value.toFixed(1);
}

/**
 * Reimagined Reading Goal studio in Settings › Statistics:
 * circular progress gauge, live pace/schedule telemetry, 4 cadences (Day/Week/Month/Year),
 * manga-scale presets up to 10,000, adaptive stepper, and custom target input up to 50,000.
 */
export function ReadingGoalSettingsCard({
  history,
  unitLabel,
  unitsLabel,
  verbLabel,
  yearHref,
  yearTitle,
}: {
  history: readonly HistoryEntry[];
  unitLabel?: string;
  unitsLabel: string;
  verbLabel: string;
  yearHref: string;
  yearTitle: string;
}) {
  const [rawCount, setRawCount] = useFieldSetting<unknown>(READING_GOAL_COUNT, 0);
  const [rawPeriod, setRawPeriod] = useFieldSetting<unknown>(READING_GOAL_PERIOD, 'Week');

  const count = clampGoalCount(typeof rawCount === 'number' ? rawCount : Number(rawCount));
  const period: GoalPeriod = (GOAL_PERIODS as readonly string[]).includes(String(rawPeriod))
    ? (String(rawPeriod) as GoalPeriod)
    : 'Week';

  const lastActiveCount = useRef<number>(count > 0 ? count : DEFAULT_GOAL_BY_PERIOD[period]);
  const [editingDraft, setEditingDraft] = useState<string | null>(null);
  const draft = editingDraft ?? (count > 0 ? String(count) : '');

  const inputId = useId();
  const unitsLower = unitsLabel.toLowerCase();
  const unitLower = (unitLabel ?? unitsLabel.replace(/s$/i, '')).toLowerCase();
  const presets = GOAL_PRESETS_BY_PERIOD[period];
  const step = GOAL_STEP_BY_PERIOD[period];
  const active = count > 0;

  const insights = useMemo(
    () => goalInsights(history, { count, period }),
    [history, count, period],
  );
  const suggestion = useMemo(() => suggestedGoalCount(history, period), [history, period]);

  const commitCount = (next: number) => {
    const clamped = clampGoalCount(next);
    if (clamped > 0) lastActiveCount.current = clamped;
    setRawCount(clamped);
    setEditingDraft(null);
  };

  const handleToggleActive = () => {
    if (active) {
      lastActiveCount.current = count;
      commitCount(0);
    } else {
      const restore =
        lastActiveCount.current > 0 ? lastActiveCount.current : DEFAULT_GOAL_BY_PERIOD[period];
      commitCount(restore);
    }
  };

  const handleStep = (direction: -1 | 1) => {
    if (!active && direction > 0) {
      commitCount(DEFAULT_GOAL_BY_PERIOD[period]);
      return;
    }
    const base = active ? count : 0;
    const next = base + direction * step;
    commitCount(Math.max(0, next));
  };

  const handleDraftChange = (value: string) => {
    const digitsOnly = value.replace(/[^\d]/g, '');
    setEditingDraft(digitsOnly);
    if (digitsOnly === '') return;
    const parsed = Number.parseInt(digitsOnly, 10);
    if (Number.isFinite(parsed)) {
      const clamped = clampGoalCount(parsed);
      if (clamped > 0) lastActiveCount.current = clamped;
      setRawCount(clamped);
    }
  };

  const handleDraftCommit = () => {
    if (editingDraft === null) return;
    if (editingDraft.trim() === '') {
      commitCount(0);
      return;
    }
    const parsed = Number.parseInt(editingDraft, 10);
    commitCount(Number.isFinite(parsed) ? parsed : 0);
  };

  const pct = active ? Math.round(insights.fraction * 100) : 0;
  const dashOffset = RING_CIRCUMFERENCE * (1 - (active ? insights.fraction : 0));

  const statusBadge = (() => {
    if (!active) {
      return {
        label: 'Goal off',
        tone: 'border-border/60 bg-muted/40 text-muted-foreground',
      };
    }
    switch (insights.paceStatus) {
      case 'reached':
        return {
          label:
            insights.overBy > 0
              ? `Goal reached · +${formatCount(insights.overBy)}`
              : 'Goal reached',
          tone: 'border-primary/40 bg-primary/15 text-primary',
        };
      case 'ahead':
        return {
          label: `Ahead by ${formatCount(insights.paceDelta)}`,
          tone: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
        };
      case 'on-track':
        return {
          label: 'On pace',
          tone: 'border-primary/35 bg-primary/10 text-primary',
        };
      case 'behind':
        return {
          label: `${formatCount(Math.abs(insights.paceDelta))} behind pace`,
          tone: 'border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-400',
        };
      default:
        return {
          label: 'Goal off',
          tone: 'border-border/60 bg-muted/40 text-muted-foreground',
        };
    }
  })();

  const timeLeftLabel =
    period === 'Day'
      ? `${insights.hoursRemaining}h left today`
      : insights.daysRemaining === 0
        ? `Last day ${goalPeriodPhrase(period)}`
        : `${insights.daysRemaining} day${insights.daysRemaining === 1 ? '' : 's'} left`;

  const stretchTarget = clampGoalCount(count + step);

  return (
    <Panel
      title="Reading goal"
      subtitle={`Set a daily, weekly, monthly, or yearly ${unitLower} target to ${verbLabel.toLowerCase()} at your own pace`}
    >
      {/* Live Goal Overview */}
      <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
        {/* Progress Ring */}
        <div
          role="progressbar"
          aria-label="Reading goal progress"
          aria-valuemin={0}
          aria-valuemax={active ? count : 100}
          aria-valuenow={active ? Math.min(insights.read, count) : 0}
          aria-valuetext={
            active
              ? `${formatCount(insights.read)} of ${formatCount(count)} ${unitsLower} ${goalPeriodPhrase(period)} (${pct}%)`
              : 'No reading goal active'
          }
          className="relative grid h-[92px] w-[92px] shrink-0 place-items-center self-start sm:self-center"
        >
          <svg
            width={RING_SIZE}
            height={RING_SIZE}
            viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
            className="-rotate-90"
            aria-hidden="true"
          >
            <circle
              cx={RING_SIZE / 2}
              cy={RING_SIZE / 2}
              r={RING_RADIUS}
              fill="none"
              strokeWidth={RING_STROKE}
              strokeDasharray={active ? undefined : '4 5'}
              className="stroke-muted"
            />
            {active && (
              <circle
                cx={RING_SIZE / 2}
                cy={RING_SIZE / 2}
                r={RING_RADIUS}
                fill="none"
                strokeWidth={RING_STROKE}
                strokeLinecap="round"
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
                className="stroke-primary transition-[stroke-dashoffset] duration-300"
              />
            )}
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
            {active ? (
              insights.met ? (
                <>
                  <Check className="h-5 w-5 text-primary" aria-hidden="true" />
                  <span className="mt-0.5 text-[11px] font-semibold tabular-nums text-primary">
                    100%
                  </span>
                </>
              ) : (
                <>
                  <span className="text-lg font-semibold leading-none tabular-nums text-foreground">
                    {pct}%
                  </span>
                  <span className="mt-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                    {PERIOD_LABELS[period].per}
                  </span>
                </>
              )
            ) : (
              <Target className="h-6 w-6 text-muted-foreground/70" aria-hidden="true" />
            )}
          </div>
        </div>

        {/* Summary + Metrics */}
        <div className="min-w-0 flex-1 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${statusBadge.tone}`}
            >
              {insights.met ? (
                <Flame className="h-3 w-3" aria-hidden="true" />
              ) : active ? (
                <TrendingUp className="h-3 w-3" aria-hidden="true" />
              ) : null}
              {statusBadge.label}
            </span>

            <div className="flex items-center gap-2">
              {active && insights.met && stretchTarget > count && (
                <button
                  type="button"
                  onClick={() => commitCount(stretchTarget)}
                  className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary transition hover:bg-primary/20"
                >
                  Raise to {formatCount(stretchTarget)}
                </button>
              )}
              <button
                type="button"
                onClick={handleToggleActive}
                className="rounded-full border border-border/60 px-2.5 py-1 text-xs font-medium text-muted-foreground transition hover:bg-accent hover:text-foreground"
              >
                {active ? 'Turn off' : 'Enable goal'}
              </button>
            </div>
          </div>

          {active ? (
            <div>
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="text-2xl font-semibold tracking-tight tabular-nums text-foreground">
                  {formatCount(insights.read)}
                </span>
                <span className="text-sm tabular-nums text-muted-foreground">
                  / {formatCount(count)} {unitsLower} {goalPeriodPhrase(period)}
                </span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {insights.met
                  ? `Target hit ${goalPeriodPhrase(period)} · ${timeLeftLabel}`
                  : insights.read === 0 && history.length === 0
                    ? `Start reading any chapter to track progress · ${timeLeftLabel}`
                    : `${formatCount(insights.remaining)} ${unitsLower} left · ${timeLeftLabel}`}
              </p>
            </div>
          ) : (
            <div>
              <div className="text-base font-medium text-foreground">No reading goal active</div>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                Pick a preset below or enter any target to track your pace and show a compact goal
                badge on the Library toolbar.
              </p>
            </div>
          )}

          {active && (
            <div className="grid grid-cols-3 gap-3 border-t border-border/45 pt-3">
              <div className="min-w-0">
                <div className="text-[11px] text-muted-foreground">
                  {insights.met
                    ? insights.overBy > 0
                      ? 'Over target'
                      : 'Status'
                    : period === 'Day'
                      ? 'Remaining'
                      : 'Needed pace'}
                </div>
                <div className="mt-0.5 truncate text-sm font-semibold tabular-nums text-foreground">
                  {insights.met
                    ? insights.overBy > 0
                      ? `+${formatCount(insights.overBy)} ch`
                      : 'Complete'
                    : period === 'Day'
                      ? `${formatCount(insights.remaining)} ch`
                      : `${formatCount(insights.neededPerDay)} ch/day`}
                </div>
              </div>
              <div className="min-w-0 border-l border-border/45 pl-3">
                <div className="text-[11px] text-muted-foreground">
                  {period === 'Day' ? 'Read today' : 'Current pace'}
                </div>
                <div className="mt-0.5 truncate text-sm font-semibold tabular-nums text-foreground">
                  {period === 'Day'
                    ? `${formatCount(insights.read)} ch`
                    : `${formatPace(insights.pacePerDay)} ch/day`}
                </div>
              </div>
              <div className="min-w-0 border-l border-border/45 pl-3">
                <div className="text-[11px] text-muted-foreground">
                  {previousPeriodLabel(period)}
                </div>
                <div className="mt-0.5 truncate text-sm font-semibold tabular-nums text-foreground">
                  {formatCount(insights.previousRead)} ch
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Cadence & Target Controls */}
      <div className="space-y-4 border-t border-border/45 pt-5">
        {/* Cadence selector */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="text-sm font-medium text-foreground">Cadence</div>
          <div
            role="radiogroup"
            aria-label="Reading goal cadence"
            className="grid grid-cols-4 gap-1 rounded-xl border border-border/60 bg-background/60 p-1 sm:w-auto"
          >
            {GOAL_PERIODS.map((p) => {
              const selected = period === p;
              return (
                <button
                  key={p}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setRawPeriod(p)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    selected
                      ? 'bg-primary text-primary-foreground shadow-sm'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  {PERIOD_LABELS[p].short}
                </button>
              );
            })}
          </div>
        </div>

        {/* Presets */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              Quick targets ({unitsLower} per {PERIOD_LABELS[period].per})
            </span>
            {suggestion !== null && suggestion !== count && (
              <button
                type="button"
                onClick={() => commitCount(suggestion)}
                className="inline-flex items-center gap-1 rounded-full border border-primary/35 bg-primary/10 px-2.5 py-0.5 text-[11px] font-medium text-primary transition hover:bg-primary/20"
              >
                <Sparkles className="h-3 w-3" aria-hidden="true" />
                Match your pace ({formatCount(suggestion)})
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {presets.map((preset) => {
              const selected = active && count === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => commitCount(preset)}
                  className={`rounded-lg border px-3 py-1.5 text-xs font-medium tabular-nums transition ${
                    selected
                      ? 'border-primary/70 bg-primary/15 text-primary'
                      : 'border-border/60 bg-background/40 text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground'
                  }`}
                >
                  {formatCount(preset)}
                </button>
              );
            })}
          </div>
        </div>

        {/* Custom target stepper & direct input */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <label htmlFor={inputId} className="text-sm font-medium text-foreground">
              Custom target
            </label>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Any number up to {formatCount(MAX_GOAL_COUNT)} {unitsLower} · step ±{step}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => handleStep(-1)}
              disabled={!active}
              aria-label={`Decrease goal by ${step}`}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-border/60 bg-background/60 text-foreground transition hover:bg-accent disabled:pointer-events-none disabled:opacity-40"
            >
              <Minus className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <div className="relative flex items-center">
              <input
                id={inputId}
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                placeholder="Off"
                value={draft}
                onChange={(event) => handleDraftChange(event.target.value)}
                onBlur={handleDraftCommit}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    handleDraftCommit();
                    event.currentTarget.blur();
                  }
                }}
                aria-label={`Custom target (${unitsLower} per ${PERIOD_LABELS[period].per})`}
                className="h-9 w-36 rounded-lg border border-border/60 bg-background/80 pl-3 pr-14 text-sm font-medium tabular-nums text-foreground outline-none transition placeholder:text-muted-foreground/60 focus:border-primary/70"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute right-2.5 text-[11px] text-muted-foreground"
              >
                /{PERIOD_LABELS[period].per}
              </span>
            </div>
            <button
              type="button"
              onClick={() => handleStep(1)}
              disabled={count >= MAX_GOAL_COUNT}
              aria-label={`Increase goal by ${step}`}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-border/60 bg-background/60 text-foreground transition hover:bg-accent disabled:pointer-events-none disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      {/* Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/45 pt-4 text-xs">
        <span className="text-muted-foreground">
          {active
            ? 'Shown as a live progress pill on your Library toolbar.'
            : 'Turn on a goal to show live progress on your Library toolbar.'}
        </span>
        <Link
          href={yearHref}
          className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
        >
          {yearTitle}
          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
        </Link>
      </div>
    </Panel>
  );
}
