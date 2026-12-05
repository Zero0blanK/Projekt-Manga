import crypto from 'node:crypto';

export interface ParsedRelease {
  raw: string;
  seriesTitle: string;
  seriesSlug: string;
  episodeNumber: number | null;
  season: number | null;
  resolution: string | null;
  group: string | null;
  isBatch: boolean;
  batchEnd: number | null;
}

export interface TorrentFeedItem {
  title: string;
  link: string;
  magnet: string | null;
  torrentUrl: string | null;
  infoHash: string | null;
  pubDate: string;
  sizeBytes: number | null;
  seeders: number | null;
  peers: number | null;
  guid?: string;
  description?: string;
  thumbnailUrl?: string | null;
}

export interface GroupedTorrentRelease extends TorrentFeedItem {
  parsed: ParsedRelease;
}

export interface GroupedTorrentEpisode {
  id: string;
  episodeNumber: number;
  season: number | null;
  name: string;
  releaseDate: string;
  scanlator?: string;
  isBatch: boolean;
  releases: GroupedTorrentRelease[];
}

export interface GroupedTorrentSeries {
  slug: string;
  title: string;
  thumbnailUrl: string;
  latestDate: string;
  groups: string[];
  episodes: GroupedTorrentEpisode[];
}

const FILE_EXT_RE = /\.(?:mkv|mp4|avi|webm|m4v|mov|ts|cbz|cbr|zip|rar|7z|torrent)$/i;
const LEADING_GROUP_RE = /^\s*\[([^\]]{1,48})\]\s*/;
const RESOLUTION_RE = /\b(2160p|4K|UHD|1440p|1080p|720p|576p|540p|480p|360p)\b/i;
const RESOLUTION_RANK: Record<string, number> = {
  '2160p': 6,
  '1440p': 5,
  '1080p': 4,
  '720p': 3,
  '576p': 2,
  '540p': 2,
  '480p': 1,
  '360p': 0,
};

const CRC_BRACKET_RE = /\[[0-9a-fA-F]{6,8}\]/g;
const BATCH_KEYWORD_RE = /\b(?:batch|complete(?:\s+series)?)\b/i;

const TECH_TAG_WORDS = new Set([
  '1080p',
  '720p',
  '480p',
  '540p',
  '576p',
  '360p',
  '2160p',
  '1440p',
  '4k',
  'uhd',
  'hevc',
  'x265',
  'x264',
  'h264',
  'h265',
  'av1',
  '10bit',
  '10-bit',
  '8bit',
  'web',
  'web-dl',
  'webdl',
  'webrip',
  'bluray',
  'bdrip',
  'bd',
  'dvd',
  'dvdrip',
  'hdtv',
  'aac',
  'flac',
  'opus',
  'ac3',
  'eac3',
  'ddp',
  'ddp2.0',
  'ddp5.1',
  'dts',
  'multi-sub',
  'multisub',
  'dual-audio',
  'dual audio',
  'eng',
  'sub',
  'subs',
  'raw',
  'uncensored',
  'remux',
  'batch',
  'complete',
]);

function normalizeResolution(raw: string | null): string | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === '4k' || lower === 'uhd') return '2160p';
  return lower;
}

/** Deterministic URL-safe slug for grouping series titles. */
export function slugifySeriesTitle(title: string): string {
  const ascii = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (ascii.length >= 2) return ascii.slice(0, 120);
  const hash = crypto
    .createHash('sha1')
    .update(title.trim().toLowerCase())
    .digest('hex')
    .slice(0, 12);
  return ascii ? `${ascii}-${hash}` : `series-${hash}`;
}

function stripTechnicalTrailing(text: string): string {
  // Strip trailing bracketed/parenthesized groups that contain technical metadata or CRCs.
  let cleaned = text.replace(CRC_BRACKET_RE, ' ');
  cleaned = cleaned.replace(/[[(]([^\]()]{1,80})[\])]/g, (full, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed) return ' ';
    const lower = trimmed.toLowerCase();
    // Preserve explicit season markers inside parens/brackets only if not technical.
    if (/^(?:s|season\s*)\d{1,2}$/i.test(trimmed)) return ` ${trimmed} `;
    // Preserve episode ranges inside brackets/parens (handled before stripping if needed).
    if (/^\d{1,3}\s*[-~]\s*\d{1,3}$/.test(trimmed)) return ` ${trimmed} `;
    const tokens = lower.split(/[\s,._/+]+/).filter(Boolean);
    const looksTechnical =
      RESOLUTION_RE.test(trimmed) ||
      BATCH_KEYWORD_RE.test(trimmed) ||
      tokens.some((tok) => TECH_TAG_WORDS.has(tok)) ||
      /^(?:19|20)\d{2}$/.test(trimmed);
    return looksTechnical ? ' ' : full;
  });
  return cleaned;
}

function cleanSeriesName(raw: string): string {
  let title = raw.trim();
  // Convert dot- or underscore-separated scene names into spaces when spaces are scarce.
  if (!title.includes(' ') && (title.includes('.') || title.includes('_'))) {
    title = title.replace(/[._]+/g, ' ');
  } else {
    title = title.replace(/_/g, ' ');
  }
  // Drop leftover technical suffixes after resolution/codec/source tokens.
  title = title.replace(
    /\b(?:2160p|1440p|1080p|720p|576p|540p|480p|360p|4K|UHD|WEB[-.\s]?DL|WEBRip|Blu[-.\s]?Ray|BDRip|DVDRip|HDTV|HEVC|x265|x264|H\.?26[45]|AV1|10[-.\s]?bit|Dual[-.\s]?Audio|Multi[-.\s]?Sub|FLAC|AAC|DDP\d(?:\.\d)?|Batch|Complete)\b.*$/i,
    '',
  );
  // Drop trailing season markers that belong to the season metadata rather than the series name.
  title = title.replace(/\s*(?:[-–—|:]\s*)?$/g, '');
  // Collapse whitespace and trim stray brackets/dashes.
  title = title
    .replace(/\s*\(\s*\)\s*/g, ' ')
    .replace(/\s*\[\s*\]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:|.]+|[\s\-–—:|.]+$/g, '');
  return title;
}

/**
 * Pure release title parser supporting common anime and scene release conventions:
 * - `[SubsPlease] Frieren - 01 (1080p) [ABC12345].mkv`
 * - `Show.Name.S01E05.1080p.WEB-DL.mkv`
 * - `Title Episode 12 720p`
 * - Batch ranges (`01-12`, `S01E01-E12`, `[Batch]`, `Complete`)
 */
export function parseReleaseTitle(raw: string): ParsedRelease {
  const original = raw.trim();
  let working = original.replace(FILE_EXT_RE, '').trim();

  // Extract leading subgroup `[Group]` unless it looks like a resolution or batch tag.
  let group: string | null = null;
  const groupMatch = LEADING_GROUP_RE.exec(working);
  if (groupMatch) {
    const candidate = groupMatch[1].trim();
    if (
      candidate &&
      !RESOLUTION_RE.test(candidate) &&
      !BATCH_KEYWORD_RE.test(candidate) &&
      !/^[0-9a-fA-F]{8}$/.test(candidate)
    ) {
      group = candidate;
      working = working.slice(groupMatch[0].length).trim();
    }
  }

  // Extract resolution before stripping metadata tags.
  const resMatch = RESOLUTION_RE.exec(working);
  const resolution = normalizeResolution(resMatch ? resMatch[1] : null);

  let isBatch = BATCH_KEYWORD_RE.test(working);
  let season: number | null = null;
  let episodeNumber: number | null = null;
  let batchEnd: number | null = null;

  // Prepare a cleaned copy for episode/season pattern extraction.
  let core = stripTechnicalTrailing(working);
  // Normalize dots/underscores when dot-delimited (e.g. Show.Name.S01E05.1080p.WEB-DL).
  if (!core.includes(' ') && (core.includes('.') || core.includes('_'))) {
    core = core.replace(/[._]+/g, ' ');
  } else {
    core = core.replace(/_/g, ' ');
  }
  core = core.replace(/\s+/g, ' ').trim();

  let titlePart = core;

  // 1. S01E01-E12 or S01E01-12 (batch season range)
  const sxeBatchRe = /\bS(\d{1,2})\s*E(\d{1,4})(?:v\d+)?\s*[-~]\s*E?(\d{1,4})\b/i;
  const sxeBatch = sxeBatchRe.exec(core);
  if (sxeBatch) {
    season = Number(sxeBatch[1]);
    episodeNumber = Number(sxeBatch[2]);
    batchEnd = Number(sxeBatch[3]);
    isBatch = true;
    titlePart = core.slice(0, sxeBatch.index);
  }

  // 2. S01E05 or 1x05 (single episode)
  if (episodeNumber === null) {
    const sxeRe = /\bS(\d{1,2})\s*E(\d{1,4}(?:\.\d+)?)(?:v\d+)?\b/i;
    const sxe = sxeRe.exec(core);
    if (sxe) {
      season = Number(sxe[1]);
      episodeNumber = Number(sxe[2]);
      titlePart = core.slice(0, sxe.index);
    } else {
      const altSxE = /\b(\d{1,2})x(\d{1,4}(?:\.\d+)?)\b/i.exec(core);
      if (altSxE) {
        season = Number(altSxE[1]);
        episodeNumber = Number(altSxE[2]);
        titlePart = core.slice(0, altSxE.index);
      }
    }
  }

  // 3. Explicit batch range: `Title - 01-12`, `Title Ep 01-24`, `Title 01 ~ 12`
  if (episodeNumber === null) {
    const rangeRe =
      /(?:\s*[-–—]\s*|\s+(?:Ep(?:isode)?\.?|E)\s*|\s+)(\d{1,4})\s*[-~]\s*(?:Ep?\.?\s*)?(\d{1,4})\b/i;
    const rangeMatch = rangeRe.exec(core);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      // Avoid confusing years like 2020-2024 with episode ranges unless preceded by Ep/E.
      const looksLikeYear = start >= 1900 && end >= 1900;
      if (!looksLikeYear && end > start) {
        episodeNumber = start;
        batchEnd = end;
        isBatch = true;
        titlePart = core.slice(0, rangeMatch.index);
      }
    }
  }

  // 4. Explicit `Episode 12`, `Ep. 12`, `Ep 12.5`
  if (episodeNumber === null) {
    const epRe = /\b(?:Episode|Ep\.?)\s*(\d{1,4}(?:\.\d+)?)(?:v\d+)?\b/i;
    const epMatch = epRe.exec(core);
    if (epMatch) {
      episodeNumber = Number(epMatch[1]);
      titlePart = core.slice(0, epMatch.index);
    }
  }

  // 5. Anime dash convention: `Title - 01` or `Title - 01v2` or `Title - 12.5`
  if (episodeNumber === null) {
    // Match the last ` - <number>` separator so titles containing hyphens (e.g. `Re:Zero - Starting Life - 05`) parse properly.
    const dashMatches = [...core.matchAll(/\s+[-–—]\s+(\d{1,4}(?:\.\d+)?)(?:v\d+)?(?=\s|$|[[(])/g)];
    if (dashMatches.length > 0) {
      const last = dashMatches[dashMatches.length - 1];
      const num = Number(last[1]);
      if (Number.isFinite(num) && (num < 1900 || num > 2100)) {
        episodeNumber = num;
        titlePart = core.slice(0, last.index);
      }
    }
  }

  // Extract standalone season from titlePart if not already found (e.g. `Show Season 2` or `Show S2`)
  if (season === null) {
    const seasonRe = /\b(?:Season\s*|S)(\d{1,2})\b/i;
    const seasonMatch = seasonRe.exec(titlePart);
    if (seasonMatch) {
      season = Number(seasonMatch[1]);
      titlePart = `${titlePart.slice(0, seasonMatch.index)} ${titlePart.slice(seasonMatch.index + seasonMatch[0].length)}`;
    }
  }

  // If still marked as batch via season-only tag (e.g. `Show S01 Complete`)
  if (season === null) {
    const sMatch = /\b(?:Season\s*|S)(\d{1,2})\b/i.exec(core);
    if (sMatch) {
      season = Number(sMatch[1]);
      if (titlePart === core) {
        titlePart = core.slice(0, sMatch.index);
      }
    }
  }

  const seriesTitle = cleanSeriesName(titlePart) || cleanSeriesName(working) || original;
  const seriesSlug = slugifySeriesTitle(seriesTitle);

  return {
    raw: original,
    seriesTitle,
    seriesSlug,
    episodeNumber,
    season,
    resolution,
    group,
    isBatch,
    batchEnd,
  };
}

function compareReleases(a: GroupedTorrentRelease, b: GroupedTorrentRelease): number {
  const seedDiff = (b.seeders ?? -1) - (a.seeders ?? -1);
  if (seedDiff !== 0) return seedDiff;
  const resA = a.parsed.resolution ? (RESOLUTION_RANK[a.parsed.resolution] ?? -1) : -1;
  const resB = b.parsed.resolution ? (RESOLUTION_RANK[b.parsed.resolution] ?? -1) : -1;
  if (resB !== resA) return resB - resA;
  const timeA = a.pubDate ? Date.parse(a.pubDate) || 0 : 0;
  const timeB = b.pubDate ? Date.parse(b.pubDate) || 0 : 0;
  return timeB - timeA;
}

function buildEpisodeId(primary: GroupedTorrentRelease, episodeNumber: number): string {
  if (primary.infoHash) {
    return `btih:${primary.infoHash.toLowerCase()}:${episodeNumber}`;
  }
  const key = primary.magnet || primary.torrentUrl || primary.link || primary.title;
  const digest = crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
  return `rel:${digest}:${episodeNumber}`;
}

function formatEpisodeName(parsed: ParsedRelease, episodeNumber: number): string {
  const parts: string[] = [];
  if (parsed.isBatch && parsed.batchEnd !== null) {
    const seasonPrefix = parsed.season ? `S${parsed.season} ` : '';
    parts.push(`${seasonPrefix}Batch (${episodeNumber}–${parsed.batchEnd})`);
  } else if (parsed.isBatch) {
    parts.push(parsed.season ? `Season ${parsed.season} Batch` : 'Batch');
  } else if (parsed.season && parsed.season > 1) {
    parts.push(`S${parsed.season} Episode ${episodeNumber}`);
  } else {
    parts.push(`Episode ${episodeNumber}`);
  }
  if (parsed.resolution) parts.push(`[${parsed.resolution}]`);
  return parts.join(' ');
}

/**
 * Groups flat Torznab/RSS feed items into structured series with deduplicated, sorted episodes.
 * Multiple releases for the same episode (e.g. 1080p vs 720p or different groups) are kept
 * together as alternates sorted by seeders and quality.
 */
export function groupTorrentItems(items: TorrentFeedItem[]): GroupedTorrentSeries[] {
  const bySlug = new Map<
    string,
    {
      slug: string;
      titleCounts: Map<string, number>;
      thumbnailUrl: string;
      latestTime: number;
      latestDate: string;
      groups: Set<string>;
      releases: GroupedTorrentRelease[];
      firstSeenIndex: number;
    }
  >();

  items.forEach((item, idx) => {
    if (!item.title.trim()) return;
    const parsed = parseReleaseTitle(item.title);
    const release: GroupedTorrentRelease = { ...item, parsed };
    let bucket = bySlug.get(parsed.seriesSlug);
    if (!bucket) {
      bucket = {
        slug: parsed.seriesSlug,
        titleCounts: new Map(),
        thumbnailUrl: '',
        latestTime: 0,
        latestDate: '',
        groups: new Set(),
        releases: [],
        firstSeenIndex: idx,
      };
      bySlug.set(parsed.seriesSlug, bucket);
    }
    bucket.titleCounts.set(
      parsed.seriesTitle,
      (bucket.titleCounts.get(parsed.seriesTitle) ?? 0) + 1,
    );
    if (!bucket.thumbnailUrl && item.thumbnailUrl) {
      bucket.thumbnailUrl = item.thumbnailUrl;
    }
    if (parsed.group) {
      bucket.groups.add(parsed.group);
    }
    const time = item.pubDate ? Date.parse(item.pubDate) || 0 : 0;
    if (time > bucket.latestTime) {
      bucket.latestTime = time;
      bucket.latestDate = item.pubDate;
    } else if (!bucket.latestDate && item.pubDate) {
      bucket.latestDate = item.pubDate;
    }
    bucket.releases.push(release);
  });

  const seriesList: Array<GroupedTorrentSeries & { _latestTime: number; _firstSeenIndex: number }> =
    [];

  for (const bucket of bySlug.values()) {
    // Pick the most frequent display title (tie-breaking on shortest clean title).
    let displayTitle = bucket.slug;
    let bestCount = -1;
    for (const [candidate, count] of bucket.titleCounts.entries()) {
      if (count > bestCount || (count === bestCount && candidate.length < displayTitle.length)) {
        bestCount = count;
        displayTitle = candidate;
      }
    }

    const byEpisodeKey = new Map<string, GroupedTorrentRelease[]>();
    let fallbackIndex = 1;

    for (const release of bucket.releases) {
      const { season, episodeNumber, isBatch, batchEnd } = release.parsed;
      let key: string;
      if (episodeNumber !== null) {
        key = `${season ?? 0}:${episodeNumber}:${isBatch ? `batch:${batchEnd ?? ''}` : 'ep'}`;
      } else if (isBatch) {
        key = `${season ?? 0}:batch:${release.infoHash || release.link || fallbackIndex++}`;
      } else {
        key = `${season ?? 0}:single:${release.infoHash || release.link || fallbackIndex++}`;
      }
      const list = byEpisodeKey.get(key) ?? [];
      list.push(release);
      byEpisodeKey.set(key, list);
    }

    const episodes: GroupedTorrentEpisode[] = [];
    let syntheticNumber = 1;

    for (const releases of byEpisodeKey.values()) {
      releases.sort(compareReleases);
      const primary = releases[0];
      const epNum = primary.parsed.episodeNumber ?? syntheticNumber++;
      const latestDate =
        releases
          .map((r) => r.pubDate)
          .filter(Boolean)
          .sort((a, b) => (Date.parse(b) || 0) - (Date.parse(a) || 0))[0] ?? '';

      episodes.push({
        id: buildEpisodeId(primary, epNum),
        episodeNumber: epNum,
        season: primary.parsed.season,
        name: formatEpisodeName(primary.parsed, epNum),
        releaseDate: latestDate,
        scanlator: primary.parsed.group ?? undefined,
        isBatch: primary.parsed.isBatch,
        releases,
      });
    }

    episodes.sort((a, b) => {
      const seasonDiff = (a.season ?? 1) - (b.season ?? 1);
      if (seasonDiff !== 0) return seasonDiff;
      if (a.episodeNumber !== b.episodeNumber) return a.episodeNumber - b.episodeNumber;
      // Single episodes before batch packs if sharing the same starting number.
      return Number(a.isBatch) - Number(b.isBatch);
    });

    seriesList.push({
      slug: bucket.slug,
      title: displayTitle,
      thumbnailUrl: bucket.thumbnailUrl,
      latestDate: bucket.latestDate,
      groups: [...bucket.groups],
      episodes,
      _latestTime: bucket.latestTime,
      _firstSeenIndex: bucket.firstSeenIndex,
    });
  }

  seriesList.sort((a, b) => {
    if (b._latestTime !== a._latestTime) return b._latestTime - a._latestTime;
    return a._firstSeenIndex - b._firstSeenIndex;
  });

  return seriesList.map(({ _latestTime: _t, _firstSeenIndex: _i, ...series }) => series);
}
