// Moments (/moments/): one critical position of a master game, as the page and its script
// (src/scripts/moments.ts) see it. Pure: no database, usable in the browser.
import { Chess } from 'chess.js';
import { fmtEval, winChances, type Ev } from './chess/classify';
import { formatMovesFrom } from './chess/notation';

/** A row of table `moments` (scripts/moments.pg.sql) with its game. */
export interface MomentRow {
  n: number;
  game_id: number;
  ply: number;
  fen: string;
  last: string;
  best: string;
  played: string;
  line: string;
  eval_best: string;
  eval_second: string;
  eval_played: string;
  white_name: string;
  black_name: string;
  white_elo: number | null;
  black_elo: number | null;
  event_name: string;
  date: string | null;
  /** The AI note on the move of the game, if the game has notes. */
  note: string | null;
}

/** What the page shows of a moment, and what its script gets as JSON. */
export interface Moment {
  n: number;
  fen: string;
  last: string;
  side: 'w' | 'b';
  /** "Carlsen–Caruana" */
  title: string;
  event: string;
  /** Surname of the player to move. */
  player: string;
  /** Moves as UCI and with their number ("24. Rxd5", "24… Rxd5"). */
  best: string;
  bestSan: string;
  played: string;
  playedSan: string;
  line: string;
  evalBest: string;
  evalSecond: string;
  evalPlayed: string;
  /** What the move of the game was, when it wasn't the best one. */
  missed: 'mistake' | 'blunder' | null;
  note: string | null;
  href: string;
}

const surname = (name: string) => (name.includes(',') ? name.split(',')[0] : (name.split(' ').at(-1) ?? name)).trim();
const ev = (s: string): Ev => (s.startsWith('#') ? s : Number(s));
const uciMove = (u: string) => ({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });

/** SAN of a UCI line from a position; stops at the first move that isn't legal. */
export function sanLine(fen: string, uci: string[]): string[] {
  const chess = new Chess(fen);
  const out: string[] = [];
  for (const u of uci) {
    try {
      out.push(chess.move(uciMove(u)).san);
    } catch {
      break;
    }
  }
  return out;
}

/** `href` is the game's page (gamePath() in games.ts, which this module can't import). Null: a row that doesn't replay. */
export function toMoment(r: MomentRow, href: string): Moment | null {
  const side = r.ply % 2 === 0 ? 'w' : 'b';
  const [best] = sanLine(r.fen, [r.best]);
  const [played] = sanLine(r.fen, [r.played]);
  if (!best || !played) return null;
  // The drop in winning chances that src/lib/chess/classify.ts marks "??"; a smaller miss is a mistake.
  const [a, b] = winChances([ev(r.eval_best), ev(r.eval_played)], '*');
  const drop = (a - b) * (side === 'w' ? 1 : -1);
  return {
    n: r.n,
    fen: r.fen,
    last: r.last,
    side,
    title: `${surname(r.white_name)}–${surname(r.black_name)}`,
    event: r.event_name,
    player: surname(side === 'w' ? r.white_name : r.black_name),
    best: r.best,
    bestSan: formatMovesFrom([best], r.ply),
    played: r.played,
    playedSan: formatMovesFrom([played], r.ply),
    line: formatMovesFrom(sanLine(r.fen, r.line.split(' ').filter(Boolean)), r.ply),
    evalBest: fmtEval(ev(r.eval_best)),
    evalSecond: fmtEval(ev(r.eval_second)),
    evalPlayed: fmtEval(ev(r.eval_played)),
    missed: r.best === r.played ? null : drop >= 0.3 ? 'blunder' : 'mistake',
    note: r.note,
    // The game page at the position after the move of the game.
    href: `${href}?ply=${r.ply + 1}`,
  };
}

export type Answer = 'best' | 'played' | 'other';

/** What the visitor's move was. Any mate counts as the best move, as in the daily puzzle. */
export function judge(m: Pick<Moment, 'fen' | 'best' | 'played'>, uci: string): Answer {
  if (uci === m.best) return 'best';
  const chess = new Chess(m.fen);
  chess.move(uciMove(uci));
  return chess.isCheckmate() ? 'best' : uci === m.played ? 'played' : 'other';
}

/** The verdict on the visitor's move; null: the visitor asked to see the move. */
export function verdict(m: Moment, answer: Answer | null): string {
  if (answer === 'best') return m.missed ? `You found it. ${m.player} didn’t.` : `You found it, and so did ${m.player}.`;
  if (answer === 'played') return `That’s what ${m.player} played, and it was a ${m.missed}.`;
  if (!answer) return m.missed ? `Here it is. ${m.player} missed it.` : `Here it is. ${m.player} found it.`;
  return m.missed ? `Not this one. ${m.player} missed it too.` : `Not this one. ${m.player} found it.`;
}

/** The visitor's results of a week, one character per moment: "1" found, "0" not, "-" not played yet. */
export const resultMarks = (s: string) => [...s].map((c) => (c === '1' ? '✅' : c === '0' ? '❌' : '▫️')).join('');
export const score = (s: string) => [...s].filter((c) => c === '1').length;
/** A stored result string made to fit the week's set (none yet, a damaged one, or a set that was made again). */
export const fitResults = (s: unknown, count: number) => (typeof s === 'string' && s.length === count && /^[01-]*$/.test(s) ? s : '-'.repeat(count));
