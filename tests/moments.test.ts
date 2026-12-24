// Tests for the Moments page: turning a stored row into what the page shows (toMoment), judging the visitor's
// move (judge, verdict), the stored results and the issue parameter. Positions are from hand-checked games.
import { describe, expect, it } from 'vitest';
import { issueParam } from '../src/lib/moments';
import { fitResults, judge, resultMarks, sanLine, score, toMoment, verdict, type MomentRow } from '../src/lib/moments-view';

/** Légal's trap: after 1. e4 e5 2. Nf3 d6 3. Bc4 Bg4 4. Nc3 g6, White to move plays 5. Nxe5! */
const LEGAL: MomentRow = {
  n: 1,
  game_id: 42,
  ply: 8,
  fen: 'rn1qkbnr/ppp2p1p/3p2p1/4p3/2B1P1b1/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 0 5',
  last: 'g7g6',
  best: 'f3e5',
  played: 'f3e5',
  line: 'f3e5 d6e5 d1g4',
  eval_best: '210',
  eval_second: '40',
  eval_played: '210',
  white_name: 'Legal, Kermeur',
  black_name: 'Saint Brie',
  white_elo: null,
  black_elo: null,
  event_name: 'Paris',
  date: '1750',
  note: null,
};
/** The same position with a miss: White castled instead. */
const MISSED: MomentRow = { ...LEGAL, played: 'e1g1', eval_played: '30' };
/** Black to move (after 1. f3 e5 2. g4) mates with 2… Qh4#. */
const MATE: MomentRow = { ...LEGAL, ply: 3, fen: 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2', last: 'g2g4', best: 'd8h4', played: 'd7d5', line: 'd8h4', eval_best: '#-1', eval_second: '-60', eval_played: '-60' };

describe('toMoment', () => {
  it('gives the moves with numbers, the evals and a link into the game', () => {
    expect(toMoment(LEGAL, '/games/42-x/')).toMatchObject({
      side: 'w', title: 'Legal–Brie', player: 'Legal', bestSan: '5. Nxe5', line: '5. Nxe5 dxe5 6. Qxg4', evalBest: '+2.10', evalSecond: '+0.40', missed: null, href: '/games/42-x/?ply=9',
    });
  });
  it('names a miss by the drop in winning chances, for either side', () => {
    expect(toMoment(MISSED, '/g/')).toMatchObject({ missed: 'blunder', playedSan: '5. O-O', evalPlayed: '+0.30' });
    expect(toMoment({ ...MISSED, eval_best: '150', eval_played: '30' }, '/g/')?.missed).toBe('mistake');
    expect(toMoment(MATE, '/g/')).toMatchObject({ side: 'b', player: 'Brie', bestSan: '2… Qh4#', playedSan: '2… d5', evalBest: '#-1', missed: 'blunder' });
  });
  it('leaves out a row whose moves are not legal in its position', () => {
    expect(toMoment({ ...LEGAL, best: 'a1a8' }, '/g/')).toBeNull();
    expect(toMoment({ ...LEGAL, played: 'e2e4' }, '/g/')).toBeNull();
    expect(sanLine(LEGAL.fen, ['f3e5', 'a1a8', 'd6e5'])).toEqual(['Nxe5']);
  });
});

describe('judge and verdict', () => {
  const found = toMoment(LEGAL, '/g/')!;
  const missed = toMoment(MISSED, '/g/')!;
  it('knows the best move, the move of the game and any other', () => {
    expect(judge(missed, 'f3e5')).toBe('best');
    expect(judge(missed, 'e1g1')).toBe('played');
    expect(judge(missed, 'd2d4')).toBe('other');
    expect(judge(found, 'f3e5')).toBe('best');
  });
  it('accepts any mate', () => {
    // Two mates in one: Qg7# and Qf8#... only the first is stored.
    const fen = '6k1/5ppp/8/8/8/8/5PPP/R2R2K1 w - - 0 1';
    expect(judge({ fen, best: 'a1a8', played: 'g2g3' }, 'd1d8')).toBe('best');
  });
  it('says what the master did', () => {
    expect(verdict(found, 'best')).toBe('You found it, and so did Legal.');
    expect(verdict(missed, 'best')).toBe('You found it. Legal didn’t.');
    expect(verdict(missed, 'played')).toBe('That’s what Legal played, and it was a blunder.');
    expect(verdict(missed, 'other')).toBe('Not this one. Legal missed it too.');
    expect(verdict(found, null)).toBe('Here it is. Legal found it.');
    expect(verdict(missed, null)).toBe('Here it is. Legal missed it.');
  });
});

describe('results and parameters', () => {
  it('counts and draws the results', () => {
    expect(score('110-1')).toBe(3);
    expect(resultMarks('10-')).toBe('✅❌▫️');
  });
  it('starts afresh when the stored results do not fit the set', () => {
    expect(fitResults('10-', 3)).toBe('10-');
    for (const s of [undefined, null, 5, '10', '1x0', {}]) expect(fitResults(s, 3)).toBe('---');
  });
  it('takes a TWIC issue number', () => {
    expect(issueParam('1675')).toBe(1675);
    for (const s of [undefined, '', '0', '01675', '1675a', '-1', '99', '999999', '1.5']) expect(issueParam(s)).toBeNull();
  });
});
