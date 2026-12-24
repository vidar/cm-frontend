-- Moments (/moments/, src/lib/moments.ts): the critical positions of each week's top games, picked by
-- scripts/twic/moments.py after a TWIC import. The site only reads this table. Same id caveat as
-- scripts/analysis.pg.sql: after a full --reset reload of the games, TRUNCATE it and run moments.py again.
CREATE TABLE IF NOT EXISTS moments (
  issue INTEGER NOT NULL,           -- TWIC issue the games came from
  n INTEGER NOT NULL,               -- place in the week's set, from 1, easier ones first
  game_id INTEGER NOT NULL,
  ply INTEGER NOT NULL,             -- half-moves played before the position
  fen TEXT NOT NULL,
  last TEXT NOT NULL,               -- the move that led to it (UCI)
  best TEXT NOT NULL,               -- the engine's move (UCI)
  played TEXT NOT NULL,             -- the move of the game (UCI)
  line TEXT NOT NULL,               -- the engine's line from the position (UCI moves, space-separated)
  eval_best TEXT NOT NULL,          -- evals from White's view: centipawns, or "#n" / "#-n" for mate
  eval_second TEXT NOT NULL,        -- after the engine's second choice: every other move is at most this good
  eval_played TEXT NOT NULL,        -- after the move of the game
  depth INTEGER NOT NULL,
  PRIMARY KEY (issue, n)
);
