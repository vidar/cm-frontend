import type { APIRoute } from 'astro';
import { TRAINING_AGENTS, TRAINING_ROBOTS_ONLY } from '../lib/bots';

// AI policy: search and assistant agents (which fetch pages to answer people and cite them) may
// read everything. AI training crawlers may read the tools, openings and puzzles, but not the TWIC
// games database: The Week in Chess games are shown here with Mark Crowther's permission, which
// doesn't extend to AI training. Cloudflare's "Block AI bots" is off so this file decides. The list of
// training crawlers lives in src/lib/bots.ts, which also paces them if they ignore this file.
const TRAINING_BOTS = [...TRAINING_ROBOTS_ONLY, ...TRAINING_AGENTS];
const TWIC_PATHS = ['/games/', '/players/', '/events/', '/moments/', '/sitemaps/'];

export const GET: APIRoute = ({ site }) => {
  const sitemap = new URL('sitemap-index.xml', site);
  // Database pages (games, players, events) have their own sitemap index.
  const games = new URL('sitemaps/index.xml', site);
  const training = TRAINING_BOTS.map((b) => `User-agent: ${b}`).join('\n');
  const body = [
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin/',
    'Disallow: /players/suggest.json',
    'Disallow: /games/analysis/',
    'Disallow: /games/annotation/',
    'Disallow: /upload/',
    'Disallow: /health/',
    '# Variants that only repeat what the sitemaps list (each costs a database query).',
    'Disallow: /players/*?',
    'Disallow: /games/search/?',
    '# Event name search results (noindex): q first or after other parameters.',
    'Disallow: /events/?q=',
    'Disallow: /events/?*&q=',
    '',
    '# AI training crawlers: not the TWIC games database (used with permission for display only). A crawler',
    '# obeys only its own group, so the private paths are repeated here.',
    training,
    'Disallow: /admin/',
    'Disallow: /upload/',
    'Disallow: /health/',
    ...TWIC_PATHS.map((p) => `Disallow: ${p}`),
    '',
    `Sitemap: ${sitemap.href}`,
    `Sitemap: ${games.href}`,
    '',
  ].join('\n');
  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
