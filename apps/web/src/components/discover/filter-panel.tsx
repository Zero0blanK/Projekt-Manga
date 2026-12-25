'use client';

import { useEffect, useId, useState } from 'react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SelectMenu } from '@/components/ui/select-menu';
import type { MangaFilter } from '@projekt-manga/types';
import type { FilterValue, TriStateFilterValue } from '@projekt-manga/types';
import { countActiveFilters, isTriState, type FilterValues } from '@/lib/filter-values';
import { ArrowDown, ArrowUp, Check, ChevronDown, RotateCcw } from 'lucide-react';

type SortCriterion = {
  id: string;
  label: string;
  descValue: string;
  ascValue: string;
};

/** Detects paired `{id}:desc` / `{id}:asc` sort options (Mihon/Aniyomi/Suwayomi SortFilter) so
 * each sort criterion renders once with a toggleable direction icon instead of duplicated rows. */
function parseDirectionalSortOptions(options: MangaFilter['options']): SortCriterion[] | null {
  if (!options || options.length < 2 || options.length % 2 !== 0) return null;
  const order: string[] = [];
  const byId = new Map<string, { label: string; desc?: string; asc?: string }>();
  for (const option of options) {
    const match = /^(.+):(asc|desc)$/.exec(option.value);
    if (!match) return null;
    const [, id, dir] = match;
    const cleanLabel = option.label.replace(/\s*[↓↑]\s*$/, '').trim() || option.label;
    let entry = byId.get(id);
    if (!entry) {
      entry = { label: cleanLabel };
      byId.set(id, entry);
      order.push(id);
    }
    if (dir === 'desc') entry.desc = option.value;
    else entry.asc = option.value;
  }
  const criteria: SortCriterion[] = [];
  for (const id of order) {
    const entry = byId.get(id);
    if (!entry?.desc || !entry.asc) return null;
    criteria.push({
      id,
      label: entry.label,
      descValue: entry.desc,
      ascValue: entry.asc,
    });
  }
  return criteria.length > 0 ? criteria : null;
}

/** Dropdown for paired `{id}:desc`/`{id}:asc` sort filters: lists each criterion once without
 * arrow text bloat, flips the direction icon when the active option is clicked again, and
 * provides a 1-click direction toggle button beside the dropdown trigger. */
function DirectionalSortMenu({
  label,
  criteria,
  value,
  onChange,
}: {
  label: string;
  criteria: SortCriterion[];
  value: string;
  onChange: (next: string | undefined) => void;
}) {
  const activeCriterion = criteria.find((c) => value === c.descValue || value === c.ascValue);
  const activeDir: 'desc' | 'asc' | null = activeCriterion
    ? value === activeCriterion.ascValue
      ? 'asc'
      : 'desc'
    : null;
  const shown = activeCriterion?.label ?? 'Any';

  return (
    <div className="flex items-center gap-1.5">
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          aria-label={`${label}: ${shown}`}
          data-sort-direction={activeDir ?? undefined}
          className="flex h-8 min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-border/60 bg-background px-3 py-1.5 text-xs text-foreground outline-none focus:border-primary/60"
        >
          <span className="truncate">{shown}</span>
          <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 opacity-50" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="max-h-72 min-w-(--radix-dropdown-menu-trigger-width)"
        >
          <DropdownMenuItem
            onSelect={() => onChange(undefined)}
            className={`gap-2 text-xs ${!activeCriterion ? 'text-primary' : ''}`}
          >
            <span className="grid w-3.5 shrink-0 place-items-center">
              {!activeCriterion && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
            </span>
            <span>Any</span>
          </DropdownMenuItem>
          {criteria.map((criterion) => {
            const isDesc = value === criterion.descValue;
            const isAsc = value === criterion.ascValue;
            const isActive = isDesc || isAsc;
            return (
              <DropdownMenuItem
                key={criterion.id}
                data-sort-direction={isDesc ? 'desc' : isAsc ? 'asc' : undefined}
                onSelect={(event) => {
                  if (isActive) {
                    event.preventDefault();
                    onChange(isDesc ? criterion.ascValue : criterion.descValue);
                  } else {
                    onChange(criterion.descValue);
                  }
                }}
                className={`gap-2 text-xs ${isActive ? 'text-primary' : ''}`}
              >
                <span className="grid w-3.5 shrink-0 place-items-center">
                  {isDesc && <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />}
                  {isAsc && <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />}
                </span>
                <span>{criterion.label}</span>
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      {activeCriterion && activeDir && (
        <button
          type="button"
          onClick={() =>
            onChange(activeDir === 'desc' ? activeCriterion.ascValue : activeCriterion.descValue)
          }
          aria-label={
            activeDir === 'desc'
              ? `${activeCriterion.label} descending — switch to ascending`
              : `${activeCriterion.label} ascending — switch to descending`
          }
          title={activeDir === 'desc' ? 'Descending (click to flip)' : 'Ascending (click to flip)'}
          data-sort-direction={activeDir}
          className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-primary/50 bg-primary/10 text-primary transition hover:bg-primary/20"
        >
          {activeDir === 'desc' ? (
            <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>
      )}
    </div>
  );
}

function cycleTriStateOption(
  current: FilterValue | undefined,
  option: string,
): FilterValue | undefined {
  const base: TriStateFilterValue = isTriState(current) ? current : {};
  const include = base.include ?? [];
  const exclude = base.exclude ?? [];

  let next: TriStateFilterValue;
  if (include.includes(option)) {
    next = { include: include.filter((v) => v !== option), exclude: [...exclude, option] };
  } else if (exclude.includes(option)) {
    next = { include, exclude: exclude.filter((v) => v !== option) };
  } else {
    next = { include: [...include, option], exclude };
  }

  return (next.include?.length ?? 0) > 0 || (next.exclude?.length ?? 0) > 0 ? next : undefined;
}

/** Uniform shell for one filter: label above, control below. Keeps a 38-option tag list
 * and a single dropdown from producing wildly different row heights. */
function FilterSection({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  // aria-labelledby names the group for screen readers (tag filters are rows of up to 38
  // pills). The form controls below also carry their own aria-label, because a group name
  // is not an accessible name for the control inside it.
  const labelId = useId();
  return (
    <section aria-labelledby={labelId}>
      <div className="mb-2 flex items-baseline gap-2">
        <span id={labelId} className="text-xs font-semibold text-foreground">
          {label}
        </span>
        {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

const PILL_BASE =
  'rounded-full border px-3 py-1.5 text-xs leading-none transition whitespace-nowrap max-w-full';

/**
 * A group of option pills, laid straight on the panel with no inner box, every option
 * shown: the group has a row of its own, so even a long genre list reads as one block.
 */
function PillGroup<T>({
  options,
  renderPill,
}: {
  options: T[];
  renderPill: (option: T) => React.ReactNode;
}) {
  if (options.length === 0) {
    return <p className="text-xs text-muted-foreground">No options available.</p>;
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      {options.map((option) => renderPill(option))}
    </div>
  );
}

/** Field types shown as a group of pills, on a row of their own. */
const PILL_TYPES = new Set<string>(['tri-state', 'multi', 'checkbox', 'radio']);

export function FilterPanel({
  fields,
  values,
  onApply,
}: {
  fields: MangaFilter[];
  /** Currently applied values — the draft resets to these whenever they change. */
  values: FilterValues;
  onApply: (next: FilterValues) => void;
}) {
  // Edits stay local until Apply: every keystroke/pill hitting the network would mean a
  // scrape request per change, and the result set jumping around mid-selection.
  const [draft, setDraft] = useState<FilterValues>(values);
  useEffect(() => setDraft(values), [values]);

  const set = (key: string, value: FilterValue | undefined) =>
    setDraft((prev) => {
      const next = { ...prev };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return next;
    });

  const dirty = JSON.stringify(draft) !== JSON.stringify(values);
  const activeCount = countActiveFilters(draft);

  if (fields.length === 0) return null;

  const renderField = (field: MangaFilter) => {
    const value = draft[field.value];

    if (field.type === 'tri-state') {
      const tri = isTriState(value) ? value : {};
      return (
        <FilterSection key={field.value} label={field.label} hint="click: include · again: exclude">
          <PillGroup
            options={field.options ?? []}
            renderPill={(o) => {
              const included = tri.include?.includes(o.value);
              const excluded = tri.exclude?.includes(o.value);
              return (
                <button
                  key={o.value}
                  type="button"
                  onClick={() => set(field.value, cycleTriStateOption(value, o.value))}
                  className={`${PILL_BASE} ${
                    included
                      ? 'border-primary/60 bg-primary/15 text-primary'
                      : excluded
                        ? 'border-destructive/60 bg-destructive/15 text-destructive line-through'
                        : 'border-border/60 bg-background text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {o.label}
                </button>
              );
            }}
          />
        </FilterSection>
      );
    }

    if (field.type === 'multi' || field.type === 'checkbox' || field.type === 'radio') {
      const selected = Array.isArray(value) ? value : [];
      return (
        <FilterSection key={field.value} label={field.label}>
          <PillGroup
            options={field.options ?? []}
            renderPill={(o) => {
              const on = selected.includes(o.value);
              return (
                <button
                  key={o.value}
                  type="button"
                  onClick={() => {
                    const next = on
                      ? selected.filter((x) => x !== o.value)
                      : [...selected, o.value];
                    set(field.value, next.length > 0 ? next : undefined);
                  }}
                  className={`${PILL_BASE} ${
                    on
                      ? 'border-primary/60 bg-primary/15 text-primary'
                      : 'border-border/60 bg-background text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {o.label}
                </button>
              );
            }}
          />
        </FilterSection>
      );
    }

    if (field.type === 'select') {
      const sortCriteria = parseDirectionalSortOptions(field.options);
      if (sortCriteria) {
        return (
          <FilterSection key={field.value} label={field.label}>
            <DirectionalSortMenu
              label={field.label}
              criteria={sortCriteria}
              value={typeof value === 'string' ? value : ''}
              onChange={(next) => set(field.value, next)}
            />
          </FilterSection>
        );
      }

      return (
        <FilterSection key={field.value} label={field.label}>
          <SelectMenu
            label={field.label}
            value={typeof value === 'string' ? value : ''}
            onChange={(next) => set(field.value, next || undefined)}
            // A source's own list may already start with its "any" choice (value '').
            options={
              field.options?.some((option) => option.value === '')
                ? field.options
                : [{ value: '', label: 'Any' }, ...(field.options ?? [])]
            }
            className="w-full"
          />
        </FilterSection>
      );
    }

    return (
      <FilterSection key={field.value} label={field.label}>
        <input
          aria-label={field.label}
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => set(field.value, e.target.value || undefined)}
          className="h-9 w-full rounded-lg border border-border/60 bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary/60 placeholder:text-muted-foreground"
        />
      </FilterSection>
    );
  };
  /** Dropdowns and text: short controls that sit side by side. */
  const compact = fields.filter((field) => !PILL_TYPES.has(field.type));
  const grouped = fields.filter((field) => PILL_TYPES.has(field.type));

  return (
    <div className="mt-4 overflow-hidden rounded-2xl border border-border/60 bg-surface/40">
      <div className="flex items-center justify-between border-b border-border/50 px-4 py-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
          Filters{activeCount > 0 && ` · ${activeCount} active`}
        </span>
        <button
          type="button"
          onClick={() => setDraft({})}
          disabled={activeCount === 0}
          className="flex items-center gap-1 text-xs text-muted-foreground transition hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        >
          <RotateCcw className="h-3 w-3" /> Clear all
        </button>
      </div>

      <div className="space-y-6 p-4">
        {/* Dropdowns and text inputs share rows: two fill the width half and half, and more
            wrap into as many columns as the width allows. */}
        {compact.length > 0 && (
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-x-6 gap-y-4">
            {compact.map(renderField)}
          </div>
        )}
        {/* A pill group (genres, tags…) takes a whole row, so all of it shows at once. */}
        {grouped.map(renderField)}
      </div>

      <div className="flex items-center justify-end gap-3 border-t border-border/50 px-4 py-3">
        {dirty && <span className="mr-auto text-xs text-muted-foreground">Unapplied changes</span>}
        <button
          type="button"
          onClick={() => setDraft(values)}
          disabled={!dirty}
          className="text-xs text-muted-foreground transition hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => onApply(draft)}
          disabled={!dirty}
          className="rounded-full bg-primary px-4 py-1.5 text-xs font-semibold text-primary-foreground shadow-glow transition hover:opacity-90 disabled:pointer-events-none disabled:opacity-40"
        >
          Apply filters
        </button>
      </div>
    </div>
  );
}
