// getMoments() (src/lib/moments.ts) against a local Postgres, read as the site's role; the rows are written by the
// table's owner, as scripts/twic/moments.py does, and taken out again. Skips without a database (tests/db.ts).
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { getMoments } from '../src/lib/moments';
import { query } from '../src/lib/games';
import { dbAvailable } from './db';

const db = await dbAvailable();
const table = db && (await query<{ t: string | null }>(`SELECT to_regclass('public.moments')::text AS t`))[0].t;
// The site only reads this table: the owner of the database made by tests/fixtures/create-test-db.sh writes it.
const ownerUrl = () => {
  const u = new URL((env as unknown as { HYPERDRIVE: { connectionString: string } }).HYPERDRIVE.connectionString);
  if (u.username === 'cm_web') [u.username, u.password] = ['cm_owner', 'cm_owner'];
  return u.toString();
};
const ISSUES = [9001, 9002, 9004];

describe.skipIf(!table)('getMoments', () => {
  let game: { id: number; moves: string };
  const owner = () => postgres(ownerUrl(), { max: 1, fetch_types: false });
  const row = (issue: number, n: number, gameId: number) =>
    [issue, n, gameId, 1, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', 'e2e4', 'e7e5', 'c7c5', 'e7e5 g1f3', '30', '250', '260', 18];
  const clean = async (sql: postgres.Sql) => void (await sql.unsafe('DELETE FROM moments WHERE issue = ANY($1::int[])', [`{${ISSUES.join(',')}}`]));

  beforeAll(async () => {
    [game] = await query<{ id: number; moves: string }>('SELECT id, moves FROM games ORDER BY id LIMIT 1');
    const sql = owner();
    await clean(sql);
    for (const r of [row(9001, 1, game.id), row(9002, 2, game.id), row(9002, 1, game.id), row(9002, 3, 2_000_000_000), row(9004, 1, game.id)])
      await sql.unsafe(`INSERT INTO moments VALUES (${r.map((_, i) => `$${i + 1}`).join(', ')})`, r);
    await sql.end();
  });
  afterAll(async () => {
    const sql = owner();
    await clean(sql);
    await sql.end();
  });

  it('gives the newest week without an issue', async () => {
    const s = (await getMoments())!;
    expect(s).toMatchObject({ issue: 9004, prev: 9002, next: null });
    expect(s.moments[0]).toMatchObject({ side: 'b', bestSan: '1… e5', playedSan: '1… c5', missed: 'blunder', note: null });
    expect(s.moments[0].href).toMatch(new RegExp(`^/games/${game.id}-.*/\\?ply=2$`));
  });
  it('gives a week in order with its neighbours, without the moment of a game that is gone', async () => {
    const s = (await getMoments(9002))!;
    expect(s).toMatchObject({ issue: 9002, prev: 9001, next: 9004 });
    expect(s.moments.map((m) => m.n)).toEqual([1, 2]);
  });
  it('is null for a week without a set', async () => {
    expect(await getMoments(9003)).toBeNull();
  });
  it.runIf(ownerUrl().includes('cm_owner'))('the site cannot write the table', async () => {
    await expect(query('DELETE FROM moments WHERE issue = 9001')).rejects.toThrow(/permission denied/);
  });
});
