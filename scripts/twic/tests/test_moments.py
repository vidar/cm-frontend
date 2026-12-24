"""pick_moments.py: which positions count as moments, and how a week's set is chosen, with engine lines written by
hand. moments.py: the engine client and the choice against a stand-in for the engine service (its API: /llm.txt),
and, with TWIC_TEST_DATABASE_URL (a scratch database it may wipe) and psql, a whole run.

    python3 -m unittest discover -s scripts/twic/tests
"""
import contextlib
import io
import json
import os
import shutil
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import chess

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import import_pg  # noqa: E402
import moments  # noqa: E402
import pick_moments as pm  # noqa: E402

# Quiet moves up to move 9 (16 half-moves), White to move afterwards; no captures, no checks.
OPENING = 'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O Re1 a6 Bb3 Ba7'.split()


def cp(value, best='a2a3', pv=None):
    return {'cp': value, 'mate': None, 'best': best, 'pv': pv or [best]}


def mate(n, best='a2a3'):
    return {'cp': None, 'mate': n, 'best': best, 'pv': [best]}


def level(n):
    """n positions where nothing stands out."""
    return [[cp(20), cp(15, 'h2h3')] for _ in range(n)]


def game(sans, last_lines, after=None):
    """The moments of a game whose last move is made in a position with `last_lines`."""
    return pm.find_moments(7, sans, level(len(sans) - 1) + [last_lines] + ([[after]] if after else []))


class Find(unittest.TestCase):
    def test_found(self):
        [m] = game(OPENING + ['h3'], [cp(200, 'h2h3', ['h2h3', 'h7h6']), cp(10, 'a2a3')])
        self.assertEqual((m.game_id, m.ply, m.best, m.played, m.last), (7, 16, 'h2h3', 'h2h3', 'c5a7'))
        self.assertEqual((m.eval_best, m.eval_second, m.eval_played, m.line), ('200', '10', '200', 'h2h3 h7h6'))
        self.assertEqual((m.missed, m.quiet), (False, True))
        self.assertTrue(m.fen.split()[1] == 'w' and m.fen.endswith(' 2 9'), m.fen)

    def test_missed_needs_the_next_search_to_agree(self):
        lines = [cp(200, 'h2h3'), cp(10, 'b1d2')]
        [m] = game(OPENING + ['a3'], lines, after=cp(-30, 'h7h6'))
        self.assertEqual((m.missed, m.eval_played, m.eval_second), (True, '-30', '10'))
        self.assertEqual(game(OPENING + ['a3'], lines, after=cp(170, 'h7h6')), [], 'the move played was about as good')
        self.assertEqual(game(OPENING + ['a3'], lines), [], 'no evaluation after the last move')

    def test_second_is_the_most_any_other_move_is_worth(self):
        [m] = game(OPENING + ['a3'], [cp(300, 'h2h3'), cp(10, 'b1d2')], after=cp(60, 'h7h6'))
        self.assertEqual((m.eval_second, m.eval_played), ('60', '60'))

    def test_black_to_move(self):
        sans = OPENING + ['h3', 'h6']
        [m] = game(sans, [cp(-200, 'h7h6'), cp(0, 'c8e6')])
        self.assertEqual((m.ply, m.best, m.missed), (17, 'h7h6', False))
        self.assertEqual(game(sans, [cp(200, 'h7h6'), cp(0, 'c8e6')]), [], 'evals are from White\'s view')

    def test_no_clear_answer(self):
        self.assertEqual(game(OPENING + ['h3'], [cp(60, 'h2h3'), cp(20, 'a2a3')]), [])
        self.assertEqual(game(OPENING + ['h3'], [cp(1500, 'h2h3'), cp(900, 'a2a3')]), [], 'winning either way')
        self.assertEqual(game(OPENING + ['h3'], [mate(3, 'h2h3'), mate(5, 'a2a3')]), [])
        self.assertEqual(game(OPENING + ['h3'], [cp(-500, 'h2h3'), mate(-2, 'a2a3')]), [], 'lost either way')
        self.assertEqual(game(OPENING + ['h3'], [cp(200, 'h2h3')]), [], 'one line only')
        self.assertEqual(game(OPENING + ['h3'], [{'cp': None, 'mate': None, 'best': 'h2h3'}, cp(0)]), [])

    def test_mate_against_an_even_position(self):
        [m] = game(OPENING + ['h3'], [mate(4, 'h2h3'), cp(50, 'a2a3')])
        self.assertEqual(m.eval_best, '#4')
        self.assertEqual(game(OPENING + ['h3'], [mate(1, 'h2h3'), cp(50, 'a2a3')]), [], 'mate in one is no puzzle')
        self.assertEqual(game(OPENING + ['h3', 'h6'], [mate(-1, 'h7h6'), cp(50, 'c8e6')]), [])

    def test_opening_moves_are_skipped(self):
        self.assertEqual(game(OPENING[:10] + ['h3'], [cp(200, 'h2h3'), cp(0, 'a2a3')]), [])

    def test_obvious_answers_are_skipped(self):
        # Black's bishop takes on f2; taking it back with the king isn't a find.
        sans = OPENING + ['h3', 'Bxf2+', 'Kxf2']
        self.assertEqual(game(sans, [cp(400, 'g1f2'), cp(-300, 'g1h1')]), [])
        # A knight for a pawn's capture (a5xb6 later in the game: d3-d4, e5xd4, c3xd4 ... Nc6xd4 loses to the queen).
        sans = OPENING + ['d4', 'Nxd4', 'cxd4']
        self.assertEqual(game(sans, [cp(300, 'c3d4'), cp(0, 'f3d4')]), [])

    def test_a_piece_left_hanging_elsewhere_is_skipped(self):
        # Black leaves the bishop on g4 to h2-h3 and plays elsewhere: h3xg4 is a pawn taking a piece.
        sans = 'e4 e5 Nf3 Nc6 Bc4 d6 O-O Bg4 h3 a6 a3 h6 d3 Nf6 c3 a5 hxg4'.split()
        self.assertEqual(game(sans, [cp(320, 'h3g4'), cp(-20, 'c1e3')]), [])


class Pick(unittest.TestCase):
    def make(self, game_id, ply, gap=0.3, quiet=False, missed=False):
        return pm.Moment(game_id, ply, 'fen', 'a', 'b', 'c', 'l', '1', '2', '3', gap, quiet, missed)

    def test_one_per_game_while_there_are_enough(self):
        many = [self.make(g, p, gap) for g in range(1, 10) for p, gap in ((20, 0.9), (60, 0.8))]
        chosen = pm.pick(many, 8)
        self.assertEqual(len(chosen), 8)
        self.assertEqual(len({m.game_id for m in chosen}), 8)

    def test_a_second_one_from_another_phase(self):
        chosen = pm.pick([self.make(1, 20, 0.9), self.make(1, 22, 0.8), self.make(1, 40, 0.3)], 8)
        self.assertEqual(sorted(m.ply for m in chosen), [20, 40])

    def test_prefers_quiet_moves_and_puts_easy_ones_first(self):
        plain, quiet, missed = self.make(1, 20), self.make(2, 20, quiet=True), self.make(3, 20, quiet=True, missed=True)
        self.assertEqual([m.game_id for m in pm.pick([plain, quiet], 1)], [2])
        self.assertEqual([m.game_id for m in pm.pick([missed, quiet, plain], 8)], [1, 2, 3])

    def test_half_missed_half_found(self):
        found = [self.make(g, 20, 0.9) for g in range(1, 21)]
        missed = [self.make(g, 60, 0.3, missed=True) for g in range(1, 21)]
        chosen = pm.pick(found + missed, 8)
        self.assertEqual(sum(m.missed for m in chosen), 4)
        self.assertEqual(len({m.game_id for m in chosen}), 8)
        self.assertEqual(sum(m.missed for m in pm.pick(found + missed[:2], 8)), 2, 'fewer misses than places')
        self.assertEqual(len(pm.pick(missed, 8)), 8, 'only misses')

    def test_same_input_same_set(self):
        ms = [self.make(g, 20) for g in range(1, 12)]
        self.assertEqual(pm.pick(ms, 8), pm.pick(list(reversed(ms)), 8))


class StandIn(ThreadingHTTPServer):
    """The engine service. `answer(fen, depth)` gives a position's lines; `script` holds answers to give first."""

    def __init__(self, answer):
        super().__init__(('127.0.0.1', 0), Handler)
        self.answer, self.script, self.jobs, self.posts = answer, [], {}, []
        threading.Thread(target=self.serve_forever, daemon=True).start()

    @property
    def url(self):
        return f'http://127.0.0.1:{self.server_port}'

    def close(self):
        self.shutdown()
        self.server_close()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, status, body):
        self.send_response(status)
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if self.headers['Authorization'] != 'Bearer secret':
            return self.reply(401, {'error': {'code': 'unauthorized', 'message': ''}})
        self.server.posts.append(body)
        if self.server.script and self.server.script[0][0] == 'POST':
            return self.reply(*self.server.script.pop(0)[1:])
        job = f'j_{len(self.server.posts)}'
        self.server.jobs[job] = body
        self.reply(202, {'job_id': job, 'status_url': f'/jobs/{job}'})

    def do_GET(self):
        if self.server.script and self.server.script[0][0] == 'GET':
            return self.reply(*self.server.script.pop(0)[1:])
        body = self.server.jobs[self.path.removeprefix('/jobs/')]
        results = [{'fen': f, 'depth': body['depth'], 'lines': self.server.answer(f, body['depth'])} for f in body['fens']]
        self.reply(200, {'status': 'done', 'result': {'results': results}, 'error': None})


def failed(code):
    return ('GET', 200, {'status': 'failed', 'result': None, 'error': {'code': code, 'message': ''}})


class EngineClient(unittest.TestCase):
    def setUp(self):
        self.server = StandIn(lambda fen, depth: [cp(depth)])
        self.addCleanup(self.server.close)
        self.engine = moments.Engine(self.server.url + '/', 'secret', pause=0.001)

    def test_asks_for_two_lines(self):
        self.assertEqual(self.engine.analyse(['a', 'b'], 14), [[cp(14)], [cp(14)]])
        self.assertEqual(self.server.posts, [{'fens': ['a', 'b'], 'depth': 14, 'multipv': 2}])
        self.assertEqual(self.engine.analyse([], 14), [])

    def test_waits_for_a_full_queue_a_fault_and_a_running_job(self):
        self.server.script = [('POST', 429, {'error': {'code': 'queue_full'}}), ('POST', 502, {}), ('GET', 200, {'status': 'running'}), ('GET', 502, {})]
        self.assertEqual(self.engine.analyse(['a'], 14), [[cp(14)]])
        self.assertEqual(len(self.server.posts), 3)

    def test_sends_a_lost_job_again_but_not_for_ever(self):
        self.server.script = [failed('restarted'), ('GET', 404, {'error': {'code': 'not_found'}})]
        self.assertEqual(self.engine.analyse(['a'], 14), [[cp(14)]])
        self.server.script = [failed('restarted')] * 3
        with self.assertRaisesRegex(moments.EngineError, 'three times'):
            self.engine.analyse(['a'], 14)

    def test_errors(self):
        self.server.script = [failed('engine_failure')]
        with self.assertRaisesRegex(moments.EngineError, 'engine_failure'):
            self.engine.analyse(['a'], 14)
        self.server.script = [('POST', 400, {'error': {'code': 'invalid_fen'}})]
        with self.assertRaisesRegex(moments.EngineError, 'invalid_fen'):
            self.engine.analyse(['a'], 14)
        with self.assertRaisesRegex(SystemExit, 'STOCKFISH_TOKEN'):
            moments.Engine(self.server.url, 'wrong', pause=0.001).analyse(['a'], 14)


GAME = OPENING + ['h3', 'h6', 'Be3', 'Bxe3', 'Rxe3', 'Be6', 'Nbd2', 'Qd7', 'Nf1', 'Rfe8', 'Ng3', 'Ne7', 'Nh4', 'Ng6', 'Nxg6', 'fxg6',
                  'Qf3', 'Kh7', 'Rd1', 'c6', 'd4', 'exd4', 'Rxd4', 'd5', 'exd5', 'cxd5']
CLEAR_AT = {16: 'h2h3', 32: 'd1f3'}  # half-move -> the move that stands out there


def stand_in_lines(deep_says=None):
    """Lines for GAME: level everywhere but at CLEAR_AT. `deep_says` overrides the second line's eval at CHECK_DEPTH."""
    fens = moments.fens_of(GAME)

    def answer(fen, depth):
        best = CLEAR_AT.get(fens.index(fen))
        if not best:
            return [cp(20), cp(15, 'h2h3')]
        second = (deep_says or {}).get(best, 0) if depth == moments.CHECK_DEPTH else 0
        return [cp(200, best), cp(second, 'a2a3')]
    return answer


class Choose(unittest.TestCase):
    def run_with(self, answer, count):
        server = StandIn(answer)
        self.addCleanup(server.close)
        engine = moments.Engine(server.url, 'secret', pause=0.001)
        game = {'id': '5', 'moves': ' '.join(GAME)}
        found = moments.scan(engine, game)
        return server, found, moments.choose(engine, {5: game}, found, count)

    def test_only_positions_after_the_opening_are_sent(self):
        server, found, _ = self.run_with(stand_in_lines(), 8)
        self.assertEqual(len(server.posts[0]['fens']), len(GAME) + 1 - pm.FIRST_PLY)
        self.assertEqual(server.posts[0]['depth'], 14)
        self.assertEqual([m.ply for m in found], [16, 32])

    def test_a_moment_the_deeper_search_does_not_confirm_is_dropped(self):
        server, _, chosen = self.run_with(stand_in_lines(), 8)
        self.assertEqual([m.ply for m in chosen], [16, 32])
        self.assertEqual([(p['depth'], len(p['fens'])) for p in server.posts[1:]], [(20, 4)])
        self.assertEqual([m.ply for m in self.run_with(stand_in_lines({'h2h3': 180}), 8)[2]], [32])

    def test_the_next_best_takes_its_place(self):
        server, _, chosen = self.run_with(stand_in_lines({'h2h3': 180}), 1)
        self.assertEqual([m.ply for m in chosen], [32])
        self.assertEqual([p['depth'] for p in server.posts], [14, 20, 20])


URL = os.environ.get('TWIC_TEST_DATABASE_URL')
TABLES = 'games, players, events, openings, meta, event_redirects, moments'


@unittest.skipUnless(URL and shutil.which('psql'), 'set TWIC_TEST_DATABASE_URL (a scratch database) and install psql')
class Run(unittest.TestCase):
    def setUp(self):
        self.db = import_pg.Psql(URL)
        self.db.run(f'DROP TABLE IF EXISTS {TABLES}')
        self.addCleanup(self.db.run, f'DROP TABLE IF EXISTS {TABLES}')
        self.db.script(Path(moments.HERE) / 'schema.pg.sql')
        game = "INSERT INTO games (id, event_id, white_id, black_id, elo_avg, result, plies, twic, moves) VALUES "
        moves = ' '.join(GAME)
        self.db.transaction([
            "INSERT INTO meta VALUES ('last_issue', '1675')",
            "INSERT INTO events (id, name, site, slug, games) VALUES (1, 'Club''s Cup', NULL, 'a', 1), (2, 'Titled Tuesday', 'chess.com INT', 'b', 1), (3, 'Online Open', NULL, 'c', 1)",
            "INSERT INTO players (id, name, slug, search, games) VALUES (1, 'A', 'a', 'a', 1), (2, 'B', 'b', 'b', 1)",
            game + ', '.join(f"({i}, {e}, 1, 2, {elo}, '1-0', {plies}, {twic}, '{moves}')" for i, e, elo, plies, twic in (
                (5, 1, 2700, 42, 1675), (6, 2, 2900, 42, 1675), (7, 3, 2900, 42, 1675), (8, 1, 'NULL', 42, 1675),
                (9, 1, 2800, 30, 1675), (10, 1, 2800, 42, 1674), (import_pg.UPLOAD_ID_BASE, 1, 2800, 42, 1675)))])
        self.server = StandIn(stand_in_lines())
        self.addCleanup(self.server.close)

    def main(self, *args):
        out = io.StringIO()
        env = {'DATABASE_URL': URL, 'STOCKFISH_TOKEN': 'secret', 'ENGINE_URL': self.server.url}
        with mock.patch.dict(os.environ, env), mock.patch.object(sys, 'argv', ['moments.py', *args]), contextlib.redirect_stdout(out):
            moments.main()
        return out.getvalue()

    def rows(self):
        return [tuple(r.values()) for r in self.db('SELECT issue, n, game_id, ply, best, played, eval_best, eval_second, depth FROM moments ORDER BY issue, n')['rows']]

    def test_a_week(self):
        want = [('1675', '1', '5', '16', 'h2h3', 'h2h3', '200', '0', '20'), ('1675', '2', '5', '32', 'd1f3', 'd1f3', '200', '0', '20')]
        self.assertIn('dry run', self.main('--dry-run'))
        self.assertEqual(self.db("SELECT to_regclass('moments') IS NULL AS gone")['rows'], [{'gone': 't'}])
        self.assertIn('2 moments written', self.main())
        self.assertEqual(self.rows(), want)
        # Only the rated over-the-board game of the issue was looked at.
        self.assertEqual({len(p['fens']) for p in self.server.posts}, {len(GAME) + 1 - pm.FIRST_PLY, 4})
        posts = len(self.server.posts)
        self.assertIn('already', self.main())
        self.assertEqual(len(self.server.posts), posts)
        self.main('--redo')
        self.assertEqual(self.rows(), want)
        self.main('--issue', '1674')
        self.assertEqual([r[:3] for r in self.rows()], [('1674', '1', '10'), ('1674', '2', '10'), ('1675', '1', '5'), ('1675', '2', '5')])

    def test_nothing_written_when_the_engine_fails(self):
        self.main()
        before = self.rows()
        self.server.script = [failed('engine_failure')]
        with self.assertRaisesRegex(SystemExit, 'nothing written'), contextlib.redirect_stderr(io.StringIO()):
            self.main('--redo')
        self.assertEqual(self.rows(), before)


if __name__ == '__main__':
    unittest.main()
