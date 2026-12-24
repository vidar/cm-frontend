// Tests for the small helpers of the game page in src/lib/chess/notation.ts: the ?ply= parameter and PGN tag lines.
import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import { pgnTag, plyParam } from '../src/lib/chess/notation';

describe('plyParam', () => {
  it('takes a whole half-move within the game', () => {
    expect(plyParam('0', 40)).toBe(0);
    expect(plyParam('17', 40)).toBe(17);
    expect(plyParam('40', 40)).toBe(40);
  });
  it('shows the last position for anything else', () => {
    for (const s of [null, '', '1.5', '-1', '41', '1e1', '0x10', ' 3', 'abc', 'NaN', '99999999']) expect(plyParam(s, 40)).toBe(40);
  });
});

describe('pgnTag', () => {
  it('writes a tag line', () => {
    expect(pgnTag('White', 'Carlsen, Magnus')).toBe('[White "Carlsen, Magnus"]');
    expect(pgnTag('WhiteElo', 2830)).toBe('[WhiteElo "2830"]');
  });
  it('writes quotes and backslashes in a way every reader takes', () => {
    const tag = pgnTag('Event', 'Memorial "Petrov" 2026 \\ A');
    expect(tag).toBe(`[Event "Memorial 'Petrov' 2026 / A"]`);
    const chess = new Chess();
    chess.loadPgn(`${tag}\n[Result "1-0"]\n\n1. e4 e5 1-0`);
    expect(chess.getHeaders().Event).toBe("Memorial 'Petrov' 2026 / A");
  });
});
