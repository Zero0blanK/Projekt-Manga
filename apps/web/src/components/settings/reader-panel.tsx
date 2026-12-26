'use client';

import { Panel, Field, Select, OptionSelect } from '@/components/settings/field-controls';
import { useSetting } from '@/lib/app-store';
import { useMangaLibrary, useSources } from '@/lib/library-store';
import { formatSourceLabel } from '@/lib/source-label';
import { ReaderPresets } from '@/components/reader/reader-personal-tools';
import { TranslationService } from '@/components/settings/translation-service';
import {
  ChapterFields,
  ChromeFields,
  ClickZoneFields,
  ColourFields,
  DirectionField,
  LayoutFields,
  PageShapeFields,
  PreloadFields,
  TranslateFields,
} from '@/components/settings/reader-fields';

export function ReaderPanel() {
  const { manga } = useMangaLibrary();
  const directionSource = useSetting('readerDirectionSource', '') as string;
  // Stored by id (the setting key is per id), shown by the installed source's name —
  // "MangaGeko", not "mangageko". The id stands in until the source list loads, or for
  // a source that is no longer installed.
  const { sources: installed, loading: sourcesLoading } = useSources();
  const sourceName = (id: string) => formatSourceLabel(id, installed, { loading: sourcesLoading });
  const sources = [...new Set(manga.map((entry) => entry.source))]
    .map((id) => ({ value: id, label: sourceName(id) }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const activeDirectionSource =
    sources.find((s) => s.value === directionSource)?.value ?? sources[0]?.value ?? '';

  return (
    <div className="space-y-6">
      <Panel title="Reader" subtitle="How chapters are laid out">
        <DirectionField />
        {sources.length > 0 && (
          <>
            <Field
              label="Per-source direction"
              hint="Override the default for titles from one source"
            >
              <OptionSelect
                settingKey="readerDirectionSource"
                options={sources}
                defaultValue={sources[0].value}
              />
            </Field>
            {activeDirectionSource && (
              <Field label={`Direction for ${sourceName(activeDirectionSource)}`}>
                <Select
                  settingKey={`readerDirection:${activeDirectionSource}`}
                  options={['Use default', 'Right to left', 'Left to right', 'Vertical (webtoon)']}
                  defaultValue="Use default"
                />
              </Field>
            )}
          </>
        )}
        <LayoutFields />
      </Panel>

      <Panel
        title="Click zones"
        subtitle="Paged reading only; swipes and zoom gestures keep their normal behavior"
      >
        <ClickZoneFields />
      </Panel>

      <Panel title="Chapters" subtitle="Listing chapters and moving between them">
        <ChapterFields />
      </Panel>
      <Panel title="Reader presets" subtitle="Save settings and apply them explicitly">
        <ReaderPresets />
      </Panel>

      <Panel title="Display" subtitle="What the page sits on">
        <ColourFields />
        <TranslateFields />
        <PageShapeFields />
        <ChromeFields />
      </Panel>

      <Panel
        title="Page translation"
        subtitle="How Translate page reads and translates speech bubbles"
      >
        <TranslationService />
      </Panel>

      <Panel title="Preloading" subtitle="Trading bandwidth for instant page turns">
        <PreloadFields />
      </Panel>
    </div>
  );
}
