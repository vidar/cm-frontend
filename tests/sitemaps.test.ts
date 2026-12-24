// Tests for the names /sitemaps/<name>.xml answers without asking the database (src/pages/sitemaps/[name].xml.ts).
import { describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn(async () => []));
vi.mock('../src/lib/games', async (original) => ({ ...(await original<typeof import('../src/lib/games')>()), query }));
const { GET } = await import('../src/pages/sitemaps/[name].xml');
const status = async (name: string) => ((await GET({ params: { name } } as never)) as Response).status;

describe('sitemap files', () => {
  it('a file beyond the highest possible id, or another spelling of a number, is a 404 without a query', async () => {
    for (const name of ['games-999999', 'players-42950', 'events-858994', 'events-999999', 'games-0', 'games-01', 'games-1.5', 'games', 'other-1'])
      expect(await status(name), name).toBe(404);
    expect(query).not.toHaveBeenCalled();
  });
  it('asks for the ids of a file that could exist', async () => {
    for (const [name, lo, hi] of [
      ['games-2', 50_001, 100_000],
      ['players-42949', 2_147_400_001, 2_147_450_000],
      ['events-3', 5_001, 7_500],
    ] as const) {
      expect(await status(name)).toBe(404); // no rows here
      expect(query).toHaveBeenLastCalledWith(expect.any(String), [lo, hi]);
    }
  });
});
