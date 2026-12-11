import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';

vi.mock('axios');
const { withLatestChapters } = await import('../src/services/trackers/latestChapter.js');

const result = (title: string, rest = {}) => ({ tracker_media_id: '1', title, ...rest });
const record = (series_id: number, title: string, type: string, year: string) => ({
  hit_title: title,
  record: { series_id, title, type, year },
});

describe('withLatestChapters', () => {
  beforeEach(() => vi.resetAllMocks());

  it('fills in the series still running, by name, medium and year', async () => {
    vi.mocked(axios.post).mockResolvedValue({
      data: {
        results: [
          record(10, 'Solo Leveling (Novel)', 'Novel', '2016'),
          record(11, 'Solo Leveling', 'Manhwa', '2018'),
        ],
      },
    });
    vi.mocked(axios.get).mockImplementation(async (url) => ({
      data: { latest_chapter: url.endsWith('/11') ? 200 : 14 },
    }));

    const [comic, novel, done, remake] = await withLatestChapters(
      [
        result('Solo Leveling', { format: 'MANGA', start_year: 2018 }),
        result('Solo Leveling', { format: 'NOVEL', start_year: 2016 }),
        result('Solo Leveling', { total_units: 179 }),
        result('Solo Leveling', { format: 'MANGA', start_year: 2025 }),
      ],
      'solo leveling',
      false,
    );

    expect(comic.latest_unit).toBe(200);
    expect(novel.latest_unit).toBe(14);
    expect(done.latest_unit).toBeUndefined();
    expect(remake.latest_unit).toBeUndefined();
  });

  it('leaves the results as they were when MangaUpdates fails', async () => {
    const results = [result('Berserk')];
    vi.mocked(axios.post).mockRejectedValueOnce(new Error('down'));
    expect(await withLatestChapters(results, 'berserk', false)).toEqual(results);
    vi.mocked(axios.get).mockRejectedValueOnce(new Error('down'));
    expect(await withLatestChapters(results, 'berserk', true)).toEqual(results);
  });
});
