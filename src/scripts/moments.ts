import { Chess, type Square } from 'chess.js';
import { fitResults, judge, resultMarks, sanLine, score, verdict, type Answer, type Moment } from '../lib/moments-view';
import { formatMovesFrom } from '../lib/chess/notation';
import { Board } from './board';

const STORAGE_KEY = 'cm-moments';

/** Half-moves played before a position, from its move number and side to move. */
const plyOf = (fen: string) => (Number(fen.split(' ')[5]) - 1) * 2 + (fen.split(' ')[1] === 'b' ? 1 : 0);

/** Results per TWIC issue: one character per position (see resultMarks()). */
function loadResults(): Record<string, string> {
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return all && typeof all === 'object' ? all : {};
  } catch {
    return {};
  }
}

function saveResults(issue: string, marks: string) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...loadResults(), [issue]: marks }));
  } catch {
    /* storage unavailable: results last for this page */
  }
}

export function mountMoments(root: HTMLElement) {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => root.querySelector<T>(`#m-${id}`)!;
  const moments = JSON.parse($('data').textContent ?? '[]') as Moment[];
  const issue = root.dataset.issue!;
  if (!moments.length) return;
  let marks = fitResults(loadResults()[issue], moments.length);
  let at = Math.max(0, marks.indexOf('-'));
  let chess = new Chess(moments[at].fen);
  let selected: Square | null = null;
  let answered = false;

  const own = (sq: string) => !answered && chess.get(sq as Square)?.color === chess.turn();
  const board = new Board($('board'), {
    orientation: moments[at].side,
    onSquareClick: (sq) => onClick(sq as Square),
    canDrag: own,
    onDrop: (from, to) => attempt(from as Square, to as Square),
  });
  const steps = [...root.querySelectorAll<HTMLButtonElement>('[data-step]')];

  function select(sq: Square | null) {
    selected = sq;
    board.mark('selected', sq ? [sq] : []);
    board.mark('target', sq ? chess.moves({ square: sq, verbose: true }).map((m) => m.to) : []);
  }

  function onClick(sq: Square) {
    if (answered) return;
    if (selected && sq !== selected && !own(sq)) attempt(selected, sq);
    else select(own(sq) && sq !== selected ? sq : null);
  }

  function attempt(from: Square, to: Square) {
    if (answered) return;
    const legal = chess.moves({ square: from, verbose: true }).filter((m) => m.to === to);
    if (!legal.length) return select(null);
    const { best, played } = moments[at];
    // A pawn that reaches the last rank becomes what the best move (or the game) made of it, else a queen.
    const known = [best, played].find((u) => u.slice(0, 4) === from + to);
    const uci = legal[0].promotion ? (known ?? `${from}${to}q`) : from + to;
    finish(judge(moments[at], uci), uci);
  }

  /** Shows the answer. `answer` null: the visitor asked for it, which counts as not found. */
  function finish(answer: Answer | null, uci: string | null) {
    select(null);
    // The first result stays; playing a position again doesn't change it.
    if (marks[at] === '-') {
      marks = marks.slice(0, at) + (answer === 'best' ? '1' : '0') + marks.slice(at + 1);
      saveResults(issue, marks);
    }
    reveal(answer, uci);
  }

  function reveal(answer: Answer | null, uci: string | null) {
    const m = moments[at];
    answered = true;
    const strong = document.createElement('strong');
    strong.textContent = verdict(m, answer);
    $('status').replaceChildren(strong);

    const row = (cls: string, label: string, move: string, value: string) => {
      const tr = document.createElement('tr');
      tr.className = cls;
      const th = document.createElement('th');
      th.scope = 'row';
      th.textContent = label;
      tr.appendChild(th);
      for (const t of [move, value]) tr.insertCell().textContent = t;
      return tr;
    };
    const rows = [row('best', 'Best', m.bestSan, m.evalBest)];
    if (m.missed) rows.push(row('miss', `${m.player} played`, m.playedSan, m.evalPlayed));
    // Your own move, when it is neither: it is worth the second choice's eval at best.
    const mine = answer === 'other' && uci ? sanLine(m.fen, [uci])[0] : null;
    rows.push(row('', mine ? 'You played' : 'Anything else', mine ? formatMovesFrom([mine], plyOf(m.fen)) : '', `${m.evalSecond} or worse`));
    $('evals').replaceChildren(...rows);
    $('line').textContent = `The point: ${m.line}`;
    $('note').hidden = !m.note;
    $('note').textContent = m.note ? `AI note on ${m.playedSan}: ${m.note}` : '';
    $<HTMLAnchorElement>('link-game').href = m.href;
    $<HTMLAnchorElement>('link-analysis').href = `/analysis/?fen=${m.fen.replace(/ /g, '_')}${m.side === 'b' ? '&flip=1' : ''}`;
    $('answer').hidden = false;

    const arrow = (u: string, color: string) => ({ from: u.slice(0, 2), to: u.slice(2, 4), color });
    board.setArrows([...(m.missed ? [arrow(m.played, '#b4382f')] : []), arrow(m.best, '#2f7d46')]);
    if (uci && answer !== 'best') board.mark('wrong', [uci.slice(2, 4)]);
    controls();
    // The square that had the keyboard focus is done with: go on to the next step.
    if (board.el.contains(document.activeElement)) (marks.includes('-') ? $('next') : $('share')).focus();
  }

  function controls() {
    const left = marks.includes('-');
    $('reveal').hidden = answered;
    $('next').hidden = !(answered && left);
    $('share').hidden = left;
    const n = [...marks].filter((c) => c !== '-').length;
    $('score').textContent = n ? `${score(marks)} of ${n} found${left ? '' : `: ${resultMarks(marks)}`}` : '';
    steps.forEach((b, i) => {
      if (i === at) b.setAttribute('aria-current', 'step');
      else b.removeAttribute('aria-current');
      const result = { '1': 'found', '0': 'not found' }[marks[i]];
      if (result) b.dataset.result = marks[i];
      b.setAttribute('aria-label', `Position ${i + 1}${result ? `, ${result}` : ''}`);
    });
  }

  function show(i: number) {
    at = i;
    const m = moments[at];
    chess = new Chess(m.fen);
    answered = false;
    board.setOrientation(m.side);
    board.setArrows([]);
    board.setPosition(m.fen);
    board.mark('wrong');
    board.mark('last', [m.last.slice(0, 2), m.last.slice(2, 4)]);
    select(null);
    const title = document.createElement('strong');
    title.textContent = m.title;
    const event = document.createElement('span');
    const toMove = `${m.side === 'w' ? 'White' : 'Black'} to move`;
    event.textContent = `${m.event} · ${toMove}`;
    $('game').replaceChildren(title, ' ', event);
    const lead = document.createElement('strong');
    lead.textContent = `${toMove}.`;
    const again = marks[at] === '-' ? `One move turns this position. You get one try, as ${m.player} did.` : 'You have played this one. Your first result stays.';
    $('status').replaceChildren(lead, ` ${again}`);
    $('answer').hidden = true;
    controls();
  }

  steps.forEach((b, i) => b.addEventListener('click', () => show(i)));
  $('reveal').addEventListener('click', () => finish(null, null));
  $('next').addEventListener('click', () => {
    // The next one not played yet, after this position first.
    const after = marks.indexOf('-', at + 1);
    show(after >= 0 ? after : marks.indexOf('-'));
  });
  $('share').addEventListener('click', async () => {
    const text = [`chessmoments Moments #${issue}: ${score(marks)}/${moments.length}`, resultMarks(marks), `${location.origin}/moments/${issue}/`].join('\n');
    const share = $<HTMLButtonElement>('share');
    try {
      if (navigator.share) await navigator.share({ text });
      else {
        await navigator.clipboard.writeText(text);
        share.textContent = 'Copied!';
        setTimeout(() => (share.textContent = 'Share result'), 1500);
      }
    } catch {
      /* share cancelled */
    }
  });

  $('steps').hidden = false;
  $('controls').hidden = false;
  show(at);
}
