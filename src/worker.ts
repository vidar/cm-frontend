// Worker entry (wrangler.jsonc "main"): the Astro app, behind a maintenance switch for the games
// database. With the var MAINTENANCE = "1" the database routes (games, players, events, moments, sitemaps,
// uploads) answer 503 with the page below and nothing reaches the database; the rest of the site
// (puzzles, openings, tools, the homepage, robots.txt) keeps working, which is what search engines
// want to see during an outage (a 503 on robots.txt stops crawling; a 503 on a URL for more than
// two days drops it). Set it to "0" to reopen the database.
// When the database fails (an outage: Hyperdrive gives up after 15 s and Astro answers an empty 500), the
// database routes answer 503 with Retry-After and a short page instead, which search engines retry.
// With the var SITE_CLOSED = "1" the whole site is closed: every request, whatever its path or method, gets the
// site-closed page (503) and nothing else runs. Static assets skip the Worker by default, so this also needs
// `assets.run_worker_first: true` in wrangler.jsonc; to reopen, set SITE_CLOSED to "0" and remove that line.
// Every Worker response gets the security headers below (static assets get them from public/_headers).
import { handle } from '@astrojs/cloudflare/handler';
import { isDbRoute, maintenance, siteClosed } from './lib/maintenance';

const page = (title: string, content: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>chessmoments · ${title}</title>
<style>
  :root { --bg: #faf8f4; --fg: #1f1a14; --muted: #6f6556; --accent: #b45309; --surface: #fff; --border: #e7e0d4; }
  @media (prefers-color-scheme: dark) { :root { --bg: #181512; --fg: #ece6dc; --muted: #a59a8a; --accent: #f59e0b; --surface: #211d19; --border: #3a332b; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1.5rem; background: var(--bg); color: var(--fg);
    font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 32rem; text-align: center; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 2rem 1.75rem; }
  .logo { font: 700 1.5rem Georgia, "Times New Roman", serif; margin: 0 0 1.25rem; }
  .logo span, a { color: var(--accent); }
  .board { width: 4rem; height: 4rem; margin: 0 auto 1.25rem; border-radius: 6px; overflow: hidden;
    background: conic-gradient(#b58863 0 25%, #f0d9b5 0 50%, #b58863 0 75%, #f0d9b5 0) 0 0 / 50% 50%; }
  h1 { font: 600 1.6rem Georgia, "Times New Roman", serif; margin: 0 0 0.5rem; }
  p { margin: 0.4rem 0; color: var(--muted); }
</style>
</head>
<body>
<main>
  <p class="logo"><a href="/"><span>c</span>hessmoments</a></p>
  <div class="board" aria-hidden="true"></div>
  ${content}
</main>
</body>
</html>`;

const databasePage = (text: string) =>
  page(
    'games database back soon',
    `<h1>Games database back soon</h1>
  <p>${text}</p>
  <p>The <a href="/puzzle/">daily puzzle</a>, the <a href="/openings/">openings</a> and the <a href="/analysis/">analysis board</a> are working.</p>`,
  );

const CLOSED_PAGE = page('site closed', '<h1>Site closed</h1>\n  <p>chessmoments is currently closed.</p>');
const MAINTENANCE_PAGE = databasePage('The games, players and events pages are offline for maintenance.');
const DOWN_PAGE = databasePage('The games database is not answering right now. Please try again in a few minutes.');

const unavailable = (request: Request, body: string, retryAfter: number) =>
  new Response(request.method === 'HEAD' ? null : body, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': String(retryAfter) },
  });

// Keep in step with public/_headers. HSTS is set in the Cloudflare zone, not here; no CSP (inline scripts).
const SECURITY_HEADERS: [string, string][] = [
  ['X-Content-Type-Options', 'nosniff'],
  ['X-Frame-Options', 'SAMEORIGIN'],
  ['Referrer-Policy', 'strict-origin-when-cross-origin'],
];

/** The response with the security headers; a header the page set itself (the upload pages' Referrer-Policy) is kept. */
export function withSecurityHeaders(response: Response): Response {
  let res = response;
  for (const [name, value] of SECURITY_HEADERS) {
    if (res.headers.has(name)) continue;
    try {
      res.headers.set(name, value);
    } catch {
      // Immutable headers (a fetched response, Response.redirect): copy it once, then set.
      res = new Response(res.body, res);
      res.headers.set(name, value);
    }
  }
  return res;
}

export default {
  async fetch(request, env, ctx) {
    if (siteClosed(env)) return withSecurityHeaders(unavailable(request, CLOSED_PAGE, 86400));
    const db = isDbRoute(request.url);
    if (db && maintenance(env)) return withSecurityHeaders(unavailable(request, MAINTENANCE_PAGE, 3600));
    const response = await handle(request, env, ctx);
    // Only 500: the JSON endpoints answer their own 503s (engine busy, budget used up).
    if (db && response.status === 500) return withSecurityHeaders(unavailable(request, DOWN_PAGE, 120));
    return withSecurityHeaders(response);
  },
} satisfies ExportedHandler<Env>;
