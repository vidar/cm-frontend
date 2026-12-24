"""Finds the critical positions of a game from an engine analysis with two lines per position, and picks a
week's set from many games. Pure functions (python-chess, no engine or database): scripts/twic/moments.py
runs them, tests/test_moments.py checks them.

A moment is a position where one move is clearly best: every other move would be a mistake by the site's own
measure (src/lib/chess/classify.ts: a drop of 0.2 or more in winning chances). Answers anyone would play
without looking (the only legal moves, taking back, taking a piece for nothing, mate in one) are left out.
"""
import math
from dataclasses import dataclass, field

import chess

GAP = 0.2             # winning chances (-1..1) the second-best move loses: classify.ts's "mistake"
FIRST_PLY = 16        # from move 9 on: earlier positions are opening theory
MIN_LEGAL = 6         # fewer legal moves: hardly a choice
MIN_CHANCE = -0.6     # the best move must leave something to play for (about -3.8 pawns)
LINE_MOVES = 8        # half-moves of the engine's line that are kept
VALUE = {chess.PAWN: 1, chess.KNIGHT: 3, chess.BISHOP: 3, chess.ROOK: 5, chess.QUEEN: 9, chess.KING: 100}


@dataclass
class Moment:
    game_id: int
    ply: int           # half-moves played before the position
    fen: str
    last: str
    best: str
    played: str
    line: str
    eval_best: str
    eval_second: str
    eval_played: str
    gap: float = field(default=0.0)
    quiet: bool = False
    missed: bool = False

    @property
    def interest(self) -> float:
        """What makes a good one: a clear answer (beyond a point, clearer is only easier), and a move that isn't a capture or check."""
        return min(self.gap, 0.6) + 0.2 * self.quiet

    @property
    def difficulty(self) -> float:
        return 0.6 * self.quiet + 0.4 * self.missed - 0.5 * self.gap


def chance(line: dict) -> float:
    """White's winning chances, -1..1 (classify.ts winChance): `cp` and `mate` are from White's view."""
    if line.get('mate') is not None:
        return 1.0 if line['mate'] > 0 else -1.0
    return 2 / (1 + math.exp(-0.00368208 * line['cp'])) - 1


def eval_text(line: dict) -> str:
    """As table `moments` keeps an eval: centipawns, or "#n" / "#-n" for mate."""
    return f"#{line['mate']}" if line.get('mate') is not None else str(line['cp'])


def usable(line: dict | None) -> bool:
    return bool(line) and (line.get('cp') is not None or bool(line.get('mate')))


def obvious(board: chess.Board, move: chess.Move) -> bool:
    """A move found without looking: it lands where the opponent just moved, or wins material by a plain capture."""
    if board.move_stack and board.peek().to_square == move.to_square:
        return True
    if not board.is_capture(move) or board.is_en_passant(move):
        return False
    target, own = board.piece_type_at(move.to_square), board.piece_type_at(move.from_square)
    free = not board.is_attacked_by(not board.turn, move.to_square)
    return VALUE[target] > VALUE[own] or (free and VALUE[target] >= 3)


def find_moments(game_id: int, sans: list[str], positions: list[list[dict]]) -> list[Moment]:
    """The moments of one game, in game order. `positions[p]` holds the engine's lines (best first) after p half-moves."""
    board = chess.Board()
    out = []
    for ply, san in enumerate(sans):
        move = board.parse_san(san)
        lines = positions[ply] if ply < len(positions) else []
        after = positions[ply + 1][0] if ply + 1 < len(positions) and positions[ply + 1] else None
        m = None
        if ply >= FIRST_PLY and len(lines) >= 2 and usable(lines[0]) and usable(lines[1]):
            m = moment(game_id, ply, board, move, lines, after)
        if m:
            out.append(m)
        board.push(move)
    return out


def moment(game_id: int, ply: int, board: chess.Board, move: chess.Move, lines: list[dict], after: dict | None) -> Moment | None:
    sign = 1 if board.turn == chess.WHITE else -1
    first, second = lines[0], lines[1]
    best = chess.Move.from_uci(first['best'])
    top = sign * chance(first)
    gap = top - sign * chance(second)
    if gap < GAP or top < MIN_CHANCE or best not in board.legal_moves:
        return None
    if board.legal_moves.count() < MIN_LEGAL or first.get('mate') == sign or obvious(board, best):
        return None
    missed = move != best
    if not missed:
        value = eval_text(first)
    else:
        # The search of the position after the move played must agree that it was a mistake: two searches that
        # disagree mean the answer isn't clear. (After the last move there may be none: the result can't tell.)
        if not usable(after) or top - sign * chance(after) < GAP:
            return None
        value = eval_text(after)
    # At most as good as the second choice, as the page says of every other move.
    if missed and sign * chance(after) > sign * chance(second):
        second = after
    return Moment(
        game_id=game_id, ply=ply, fen=board.fen(), last=board.peek().uci(), best=best.uci(), played=move.uci(),
        line=' '.join((first.get('pv') or [first['best']])[:LINE_MOVES]),
        eval_best=eval_text(first), eval_second=eval_text(second), eval_played=value,
        gap=gap, quiet=not board.is_capture(best) and not board.gives_check(best) and not best.promotion, missed=missed)


def pick(moments: list[Moment], count: int = 8) -> list[Moment]:
    """
    The week's set, easier ones first: the most interesting moments, half of them missed by the master and half
    found (so the visitor can't tell which it is), one per game; short of those, whatever there is, then a second
    one from a game.
    """
    ranked = sorted(moments, key=lambda m: (-m.interest, m.game_id, m.ply))
    # The misses choose their games first: there are fewer of them.
    misses, finds = [m for m in ranked if m.missed], [m for m in ranked if not m.missed]
    chosen, per_game = [], {}
    for source, upto, limit in ((misses, count // 2, 1), (finds, count, 1), (ranked, count, 1), (ranked, count, 2)):
        for m in source:
            if len(chosen) >= upto:
                break
            mine = per_game.setdefault(m.game_id, [])
            # A second one from the same game only from another phase of it: neighbours give each other away.
            if m in chosen or len(mine) >= limit or any(abs(m.ply - p) < 10 for p in mine):
                continue
            mine.append(m.ply)
            chosen.append(m)
    return sorted(chosen, key=lambda m: (m.difficulty, m.game_id, m.ply))
