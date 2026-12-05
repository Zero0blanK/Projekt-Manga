'use client';

import { Fragment, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

type Block =
  | { type: 'heading'; level: number; text: string }
  | { type: 'code'; lang: string; lines: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'hr' }
  | { type: 'paragraph'; text: string };

const TABLE_SEPARATOR = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*(?:\s*:?-{3,}:?\s*)?\|?\s*$/;

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '\\' && i + 1 < trimmed.length) {
      current += trimmed[i + 1]!;
      i++;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = /^```(\S*)\s*$/.exec(trimmed);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', lang: fence[1] ?? '', lines: codeLines });
      continue;
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Heading
    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1]!.length, text: heading[2]!.trim() });
      i++;
      continue;
    }

    // GFM table
    if (trimmed.includes('|') && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim().includes('|')) {
        rows.push(splitTableRow(lines[i]!));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*+]\s+/, ''));
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^\d+\.\s+/, ''));
        i++;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const para: string[] = [trimmed];
    i++;
    while (i < lines.length) {
      const next = lines[i]!.trim();
      if (
        !next ||
        /^```/.test(next) ||
        /^#{1,4}\s+/.test(next) ||
        /^[-*+]\s+/.test(next) ||
        /^\d+\.\s+/.test(next) ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(next) ||
        (next.includes('|') && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]!))
      ) {
        break;
      }
      para.push(next);
      i++;
    }
    blocks.push({ type: 'paragraph', text: para.join('\n') });
  }

  return blocks;
}

const INLINE_TOKEN =
  /(`[^`]+`|\*\*[^*]+\*\*|(?<!\w)_[^_]+_(?!\w)|\*[^*\n]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;

function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;

  for (const match of text.matchAll(INLINE_TOKEN)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      out.push(text.slice(lastIndex, start));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      out.push(
        <code
          key={key++}
          className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em] text-foreground"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      out.push(
        <strong key={key++} className="font-semibold text-foreground">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (
      (token.startsWith('_') && token.endsWith('_')) ||
      (token.startsWith('*') && token.endsWith('*'))
    ) {
      out.push(
        <em key={key++} className="italic text-muted-foreground">
          {token.slice(1, -1)}
        </em>,
      );
    } else if (match[2] && match[3]) {
      out.push(
        <a
          key={key++}
          href={match[3]}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary underline underline-offset-2 hover:opacity-85"
        >
          {match[2]}
        </a>,
      );
    } else {
      out.push(token);
    }
    lastIndex = start + token.length;
  }

  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex));
  }
  return out;
}

function renderLinesWithBreaks(text: string): ReactNode {
  const lines = text.split('\n');
  if (lines.length === 1) return renderInline(text);
  return lines.map((line, index) => (
    <Fragment key={index}>
      {index > 0 && <br />}
      {renderInline(line)}
    </Fragment>
  ));
}

/**
 * Lightweight, zero-dependency, XSS-safe Markdown preview renderer (headings, tables,
 * fenced code blocks, lists, inline code/emphasis/bold, safe https links).
 */
export function MarkdownPreview({
  content,
  className,
  ariaLabel,
}: {
  content: string;
  className?: string;
  ariaLabel?: string;
}) {
  const blocks = parseBlocks(content);

  return (
    <div
      role="region"
      aria-label={ariaLabel}
      className={cn(
        'space-y-3 overflow-y-auto rounded-xl border border-border/60 bg-surface/40 p-4 text-xs leading-relaxed text-foreground/90',
        className,
      )}
    >
      {blocks.length === 0 ? (
        <p className="italic text-muted-foreground">Nothing to preview.</p>
      ) : (
        blocks.map((block, index) => {
          switch (block.type) {
            case 'heading': {
              const cls =
                block.level === 1
                  ? 'text-base font-bold text-foreground'
                  : block.level === 2
                    ? 'border-b border-border/50 pb-1.5 text-sm font-semibold text-foreground'
                    : 'pt-1 text-xs font-semibold uppercase tracking-wider text-foreground';
              if (block.level === 1)
                return (
                  <h1 key={index} className={cls}>
                    {renderInline(block.text)}
                  </h1>
                );
              if (block.level === 2)
                return (
                  <h2 key={index} className={cls}>
                    {renderInline(block.text)}
                  </h2>
                );
              if (block.level === 3)
                return (
                  <h3 key={index} className={cls}>
                    {renderInline(block.text)}
                  </h3>
                );
              return (
                <h4 key={index} className={cls}>
                  {renderInline(block.text)}
                </h4>
              );
            }
            case 'code':
              return (
                <pre
                  key={index}
                  className="max-h-60 overflow-auto rounded-lg border border-border/50 bg-background/80 p-3 font-mono text-[11px] leading-snug text-foreground/90"
                >
                  <code>{block.lines.join('\n')}</code>
                </pre>
              );
            case 'table':
              return (
                <div
                  key={index}
                  className="overflow-x-auto rounded-lg border border-border/50 bg-background/60"
                >
                  <table className="w-full border-collapse text-left text-[11px]">
                    <thead>
                      <tr className="border-b border-border/50 bg-muted/40">
                        {block.headers.map((header, cellIdx) => (
                          <th
                            key={cellIdx}
                            className="whitespace-nowrap px-2.5 py-1.5 font-semibold text-foreground"
                          >
                            {renderInline(header)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/40">
                      {block.rows.map((row, rowIdx) => (
                        <tr key={rowIdx} className="hover:bg-accent/40">
                          {block.headers.map((_, cellIdx) => (
                            <td
                              key={cellIdx}
                              className="px-2.5 py-1.5 align-top text-foreground/85"
                            >
                              {renderInline(row[cellIdx] ?? '')}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            case 'ul':
              return (
                <ul key={index} className="list-disc space-y-1 pl-5 text-foreground/85">
                  {block.items.map((item, itemIdx) => (
                    <li key={itemIdx}>{renderInline(item)}</li>
                  ))}
                </ul>
              );
            case 'ol':
              return (
                <ol key={index} className="list-decimal space-y-1 pl-5 text-foreground/85">
                  {block.items.map((item, itemIdx) => (
                    <li key={itemIdx}>{renderInline(item)}</li>
                  ))}
                </ol>
              );
            case 'hr':
              return <hr key={index} className="border-border/50" />;
            case 'paragraph':
              return (
                <p key={index} className="text-foreground/85">
                  {renderLinesWithBreaks(block.text)}
                </p>
              );
          }
        })
      )}
    </div>
  );
}
