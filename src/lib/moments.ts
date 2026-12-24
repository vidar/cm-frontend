// The weekly Moments sets from table `moments` (scripts/moments.pg.sql, filled by scripts/twic/moments.py).
// Only import from on-demand routes.
import { gamePath, query, twicIssueDate } from './games';
import { toMoment, type Moment, type MomentRow } from './moments-view';

export interface MomentsSet {
  issue: number;
  /** The Monday the TWIC issue came out. */
  date: string;
  moments: Moment[];
  prev: number | null;
  next: number | null;
}

/** The issue number of /moments/<issue>/, or null when it can't be one. */
export const issueParam = (s: string | undefined) => (s && /^[1-9]\d{2,4}$/.test(s) ? Number(s) : null);

/**
 * One week's set, the newest without `issue`; null when there is none. One statement. A game that left the
 * database (a removal request, a dropped duplicate) takes its moment with it.
 */
export async function getMoments(issue: number | null = null): Promise<MomentsSet | null> {
  const [r] = await query<{ issue: number | null; prev: number | null; next: number | null; rows: MomentRow[] | null }>(
    `WITH i AS (SELECT COALESCE($1::int, (SELECT max(issue) FROM moments)) AS issue)
     SELECT i.issue,
       (SELECT max(issue) FROM moments WHERE issue < i.issue) AS prev,
       (SELECT min(issue) FROM moments WHERE issue > i.issue) AS next,
       (SELECT json_agg(json_build_object('n', m.n, 'game_id', m.game_id, 'ply', m.ply, 'fen', m.fen, 'last', m.last, 'best', m.best,
           'played', m.played, 'line', m.line, 'eval_best', m.eval_best, 'eval_second', m.eval_second, 'eval_played', m.eval_played,
           'white_name', w.name, 'black_name', b.name, 'white_elo', g.white_elo, 'black_elo', g.black_elo, 'event_name', e.name, 'date', g.date,
           'note', (SELECT x ->> 'text' FROM game_annotation a, json_array_elements(a.notes::json) x
                    WHERE a.game_id = g.id AND a.status = 'done' AND (x ->> 'ply')::int = m.ply + 1 LIMIT 1)) ORDER BY m.n)
        FROM moments m JOIN games g ON g.id = m.game_id JOIN players w ON w.id = g.white_id JOIN players b ON b.id = g.black_id
          JOIN events e ON e.id = g.event_id
        WHERE m.issue = i.issue) AS rows
     FROM i`,
    [issue],
  );
  if (!r?.issue || !r.rows) return null;
  const moments = r.rows.map((m) => toMoment(m, gamePath({ ...m, id: m.game_id }))).filter((m) => m !== null);
  return moments.length ? { issue: r.issue, date: twicIssueDate(r.issue), moments, prev: r.prev, next: r.next } : null;
}
