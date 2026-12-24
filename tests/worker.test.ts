// The Worker entry (src/worker.ts): the maintenance switch closes only the database routes, and a 500 from a
// database route (the database failing) becomes a 503 with Retry-After; other responses pass through.
// Astro's handler is replaced by a stub that answers with the status the test asks for.
import { beforeEach, describe, expect, it, vi } from 'vitest';

let next: { status: number; body: string; headers?: Record<string, string>; immutable?: boolean } = { status: 200, body: 'page' };
vi.mock('@astrojs/cloudflare/handler', () => ({
  handle: vi.fn(async () =>
    next.immutable ? Response.redirect('https://chessmoments.com/x/', 301) : new Response(next.body, { status: next.status, headers: next.headers }),
  ),
}));
const { handle } = await import('@astrojs/cloudflare/handler');
const { default: worker } = await import('../src/worker');

const call = (path: string, env: Record<string, string> = {}, method = 'GET') =>
  worker.fetch!(new Request(`https://chessmoments.com${path}`, { method }) as never, env as never, {} as never);

beforeEach(() => {
  next = { status: 200, body: 'page' };
});

describe('worker', () => {
  it('passes responses through', async () => {
    const r = await call('/games/carlsen-vs-caruana-2024/');
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('page');
  });

  it('turns a 500 from a database route into a 503 with Retry-After', async () => {
    next = { status: 500, body: '' };
    const r = await call('/players/magnus-carlsen/');
    expect(r.status).toBe(503);
    expect(r.headers.get('Retry-After')).toBe('120');
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(await r.text()).toContain('not answering');
  });

  it('answers HEAD without a body', async () => {
    next = { status: 500, body: '' };
    const r = await call('/events/tata-steel-2024/', {}, 'HEAD');
    expect(r.status).toBe(503);
    expect(await r.text()).toBe('');
  });

  it('leaves a 500 elsewhere and other statuses alone', async () => {
    next = { status: 500, body: 'oops' };
    expect((await call('/openings/')).status).toBe(500);
    next = { status: 404, body: 'nope' };
    expect((await call('/games/no-such-game/')).status).toBe(404);
    next = { status: 503, body: '{"error":"busy"}' };
    const r = await call('/games/analysis/12.json', {}, 'POST');
    expect(r.status).toBe(503);
    expect(await r.text()).toBe('{"error":"busy"}');
  });

  it('closes only the database routes in maintenance', async () => {
    const env = { MAINTENANCE: '1' };
    const db = await call('/games/', env);
    expect(db.status).toBe(503);
    expect(db.headers.get('Retry-After')).toBe('3600');
    expect(await db.text()).toContain('offline for maintenance');
    expect((await call('/puzzle/', env)).status).toBe(200);
  });

  it('closes every path and method when the site is closed, without running the app', async () => {
    const env = { SITE_CLOSED: '1' };
    vi.mocked(handle).mockClear();
    for (const [path, method] of [['/', 'GET'], ['/games/', 'GET'], ['/robots.txt', 'GET'], ['/_astro/x.css', 'GET'], ['/health/db', 'GET'], ['/upload/', 'POST']]) {
      const r = await call(path, env, method);
      expect(r.status).toBe(503);
      expect(r.headers.get('Cache-Control')).toBe('no-store');
      expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(await r.text()).toContain('<h1>Site closed</h1>');
    }
    expect(await (await call('/', env, 'HEAD')).text()).toBe('');
    expect(handle).not.toHaveBeenCalled();
    expect((await call('/', { SITE_CLOSED: '0' })).status).toBe(200);
  });

  it('adds the security headers to every response, keeping a page\'s own Referrer-Policy', async () => {
    const check = (r: Response, referrer = 'strict-origin-when-cross-origin') => {
      expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(r.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
      expect(r.headers.get('Referrer-Policy')).toBe(referrer);
      expect(r.headers.has('Strict-Transport-Security')).toBe(false);
    };
    check(await call('/openings/'));
    check(await call('/games/', { MAINTENANCE: '1' }));
    next = { status: 500, body: '' };
    check(await call('/players/x/'));
    next = { status: 200, body: 'upload', headers: { 'Referrer-Policy': 'same-origin' } };
    check(await call('/upload/abc/'), 'same-origin');
    next = { status: 301, body: '', immutable: true };
    const r = await call('/x');
    check(r);
    expect(r.status).toBe(301);
    expect(r.headers.get('Location')).toBe('https://chessmoments.com/x/');
  });
});
