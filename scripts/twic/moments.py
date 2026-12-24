#!/usr/bin/env python3
"""Makes the week's Moments set (/moments/): critical positions from the top games of a TWIC issue.

    # on the database server, as root, after import_pg.py --patch (needs: pip install chess, and psql)
    sudo DATABASE_URL='postgresql://cm_owner@/cm_games?host=/var/run/postgresql' STOCKFISH_TOKEN=... \\
      python3 scripts/twic/moments.py [--issue N] [--redo] [--dry-run]

Takes the highest-rated over-the-board games of the newest issue, has the engine service (ENGINE_URL, default
https://engine.chessmoments.com, its API at /llm.txt) look at every position after the opening with two lines
at depth 14, lets pick_moments.py choose the set, checks the chosen ones at depth 20 (one that doesn't hold is
replaced) and writes them to table `moments` in one transaction. A week that has a set is left alone without
--redo. Safe to stop and run again: the engine service remembers the positions it has done.

One game is one job, and the next is sent when it is done, so visitors' analyses get their turn in between.
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import chess

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import pick_moments as pm  # noqa: E402
from build import ONLINE_SITE  # noqa: E402
from import_pg import UPLOAD_ID_BASE, Psql, literal  # noqa: E402

DEPTH, CHECK_DEPTH = 14, 20
JOB_SECONDS = 30 * 60
COLS = ('issue', 'n', 'game_id', 'ply', 'fen', 'last', 'best', 'played', 'line', 'eval_best', 'eval_second', 'eval_played', 'depth')


class EngineError(Exception):
    pass


class Engine:
    """The engine service: positions in, two lines per position out."""

    def __init__(self, url: str, token: str, pause: float = 2.0):
        self.url, self.token, self.pause = url.rstrip('/'), token, pause

    def call(self, path: str, body: dict | None = None) -> tuple[int, dict]:
        """One request. A network failure or an answer that isn't JSON (a proxy's error page) is status 0."""
        req = urllib.request.Request(self.url + path, data=json.dumps(body).encode() if body else None, headers={
            'Authorization': f'Bearer {self.token}', 'Content-Type': 'application/json', 'User-Agent': 'chessmoments-moments/1.0'})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, json.load(r)
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.load(e)
            except ValueError:
                return 0, {'error': {'code': f'http {e.code}'}}
        except (OSError, ValueError) as e:
            return 0, {'error': {'code': type(e).__name__}}

    def submit(self, body: dict) -> str:
        code = '?'
        for attempt in range(8):
            status, r = self.call('/jobs', body)
            if status == 202 and r.get('job_id'):
                return r['job_id']
            code = (r.get('error') or {}).get('code', f'status {status}')
            if status == 401:
                sys.exit('the engine refused STOCKFISH_TOKEN')
            if status not in (0, 429) and status < 500:
                break  # the request itself is wrong: sending it again won't help
            time.sleep(self.pause * min(2 ** attempt, 30))
        raise EngineError(f'job refused: {code}')

    def analyse(self, fens: list[str], depth: int) -> list[list[dict]]:
        """The lines of each position, best first ([] where the game is over)."""
        if not fens:
            return []
        body = {'fens': fens, 'depth': depth, 'multipv': 2}
        for _ in range(3):  # a job lost to a restart of the engine is sent again
            job, end = self.submit(body), time.monotonic() + JOB_SECONDS
            while time.monotonic() < end:
                status, r = self.call(f'/jobs/{job}')
                error = (r.get('error') or {}).get('code')
                if status == 200 and r.get('status') == 'done':
                    lines = [x['lines'] for x in r['result']['results']]
                    if len(lines) != len(fens):
                        raise EngineError(f'{len(lines)} results for {len(fens)} positions')
                    return lines
                if status == 404 or error == 'restarted':
                    break
                if status == 401:
                    sys.exit('the engine refused STOCKFISH_TOKEN')
                if status == 200 and r.get('status') == 'failed':
                    raise EngineError(error or 'failed')
                time.sleep(self.pause)
            else:
                raise EngineError('the job took too long')
        raise EngineError('the engine lost the job three times')


def fens_of(sans: list[str]) -> list[str]:
    """The position before the first move and after every move."""
    board = chess.Board()
    out = [board.fen()]
    for san in sans:
        board.push_san(san)
        out.append(board.fen())
    return out


def scan(engine: Engine, game: dict) -> list[pm.Moment]:
    """Every moment of a game at DEPTH. The opening isn't sent: no moment can come from it."""
    sans = game['moves'].split()
    fens = fens_of(sans)[pm.FIRST_PLY:]
    return pm.find_moments(int(game['id']), sans, [[]] * pm.FIRST_PLY + engine.analyse(fens, DEPTH))


def choose(engine: Engine, games: dict[int, dict], found: list[pm.Moment], count: int) -> list[pm.Moment]:
    """pick(), with every chosen moment confirmed at CHECK_DEPTH; one that fails makes room for the next best."""
    pool, checked = list(found), set()
    while True:
        chosen = pm.pick(pool, count)
        todo = [m for m in chosen if (m.game_id, m.ply) not in checked]
        if not todo:
            return chosen
        # The position and the one after the move of the game, for each.
        fens = [f for m in todo for f in fens_of(games[m.game_id]['moves'].split())[m.ply:m.ply + 2]]
        lines = engine.analyse(fens, CHECK_DEPTH)
        for i, m in enumerate(todo):
            sans = games[m.game_id]['moves'].split()
            positions = [[]] * m.ply + lines[2 * i:2 * i + 2]
            deep = next((x for x in pm.find_moments(m.game_id, sans, positions) if x.ply == m.ply), None)
            pool.remove(m)
            if deep:
                pool.append(deep)
            checked.add((m.game_id, m.ply))


def top_games(db: Psql, issue: int, limit: int) -> list[dict]:
    """
    The issue's highest-rated games, without engine events (they have no elo_avg), online events (events.kind isn't
    in Postgres: by site and name, as build.py tells them) and short games.
    """
    return db(f"""SELECT g.id, g.moves, w.name AS white, b.name AS black
        FROM games g JOIN events e ON e.id = g.event_id JOIN players w ON w.id = g.white_id JOIN players b ON b.id = g.black_id
        WHERE g.twic = $1 AND g.id < {UPLOAD_ID_BASE} AND g.elo_avg IS NOT NULL AND g.plies >= 40
          AND COALESCE(e.site, '') !~* $2 AND e.name !~* $2
        ORDER BY g.elo_avg DESC, g.id LIMIT $3""", [issue, ONLINE_SITE.pattern, limit])['rows']


def store(db: Psql, issue: int, chosen: list[pm.Moment]):
    rows = [(issue, n, m.game_id, m.ply, m.fen, m.last, m.best, m.played, m.line, m.eval_best, m.eval_second, m.eval_played, CHECK_DEPTH)
            for n, m in enumerate(chosen, 1)]
    db.transaction([f'DELETE FROM moments WHERE issue = {int(issue)}',
                    f"INSERT INTO moments ({', '.join(COLS)}) VALUES " + ', '.join(f"({', '.join(literal(v) for v in r)})" for r in rows)])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--issue', type=int, help='TWIC issue (default: the newest one loaded)')
    ap.add_argument('--games', type=int, default=40, help='how many games to look at')
    ap.add_argument('--count', type=int, default=8, help='moments in the set')
    ap.add_argument('--redo', action='store_true', help='make the set again when the issue has one')
    ap.add_argument('--dry-run', action='store_true', help='print the set, write nothing')
    a = ap.parse_args()
    if not os.environ.get('DATABASE_URL') or not os.environ.get('STOCKFISH_TOKEN'):
        sys.exit('set DATABASE_URL (the owner role, as for import_pg.py) and STOCKFISH_TOKEN (the engine service)')
    db = Psql(os.environ['DATABASE_URL'])
    engine = Engine(os.environ.get('ENGINE_URL', 'https://engine.chessmoments.com'), os.environ['STOCKFISH_TOKEN'])
    if not a.dry_run:
        db.script(HERE.parent / 'moments.pg.sql')
    issue = a.issue
    if issue is None:
        rows = db("SELECT value FROM meta WHERE key = 'last_issue'")['rows']
        issue = int(rows[0]['value']) if rows else sys.exit('no last_issue in table meta: give --issue')
    if not a.dry_run and not a.redo and db('SELECT 1 AS x FROM moments WHERE issue = $1 LIMIT 1', [issue])['rows']:
        print(f'TWIC {issue} has its moments already (--redo makes them again)')
        return
    games = {int(g['id']): g for g in top_games(db, issue, a.games)}
    if not games:
        sys.exit(f'no rated over-the-board games of TWIC {issue} in this database')
    found, failed = [], 0
    for i, g in enumerate(games.values(), 1):
        try:
            mine = scan(engine, g)
        except EngineError as e:
            failed += 1
            print(f'  {i}/{len(games)} {g["white"]} - {g["black"]}: skipped ({e})', file=sys.stderr)
            if failed > len(games) // 4:
                sys.exit('too many games failed: nothing written, try again later')
            continue
        found += mine
        print(f'  {i}/{len(games)} {g["white"]} - {g["black"]}: {len(mine)}', flush=True)
    try:
        chosen = choose(engine, games, found, a.count)
    except EngineError as e:
        sys.exit(f'checking the chosen positions failed ({e}): nothing written, try again later')
    if not chosen:
        sys.exit(f'no clear moments in {len(games)} games of TWIC {issue}: nothing written')
    for n, m in enumerate(chosen, 1):
        g = games[m.game_id]
        print(f'{n}. {g["white"]} - {g["black"]}, {m.ply // 2 + 1}{"..." if m.ply % 2 else "."} best {m.best} ({m.eval_best}), '
              f'played {m.played} ({m.eval_played}), next best {m.eval_second}{", missed" if m.missed else ""}')
    if a.dry_run:
        print('dry run: nothing written')
        return
    store(db, issue, chosen)
    print(f'TWIC {issue}: {len(chosen)} moments written. Purge the games-db cache tag to show them now.')


if __name__ == '__main__':
    main()
