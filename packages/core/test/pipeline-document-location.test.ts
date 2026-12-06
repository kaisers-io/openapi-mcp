import { describe, expect, it } from 'vitest';
import { HTTP_METHODS, parseFilterPattern, runSpecPipeline } from '../src/index.ts';
import type { SpecPipelineDeps, SpecPipelineResult } from '../src/index.ts';
import { memoryCacheFs } from './helpers/cache-fs.ts';
import type { MemoryCacheFs } from './helpers/cache-fs.ts';

// A spec without an absolute server URL takes its API base from the document's
// location, so the location belongs to the accepted baseline: a refresh that
// finds the same bytes at another location keeps serving the accepted one until
// the operator accepts the move.
type SpecFetcher = SpecPipelineDeps['fetcher'];

const SPEC_URL = 'https://specs.example.com/shop/openapi.json';
const MOVED_URL = 'https://mirror.example.net/shop/openapi.json';

const specOf = (description: string): string =>
  JSON.stringify({
    openapi: '3.1.0',
    info: { title: 'Shop', version: '1' },
    servers: [{ url: '/api' }],
    paths: {
      '/orders': {
        get: {
          operationId: 'listOrders',
          description,
          responses: { '200': { description: 'ok' } },
        },
      },
    },
  });

const SPEC = specOf('ok');
const SPEC_CHANGED = specOf('changed');

// Serves `body` at SPEC_URL, or redirects SPEC_URL to MOVED_URL and serves it there
const serving = (body: string, moved: boolean): SpecFetcher =>
  ((url: URL | string) =>
    Promise.resolve(
      moved && String(url) === SPEC_URL
        ? new Response(null, { status: 302, headers: { location: MOVED_URL } })
        : new Response(body),
    )) as unknown as SpecFetcher;

const runAt = (
  fs: MemoryCacheFs,
  nowMs: number,
  body: string,
  moved: boolean,
  trustSpecUpdates = false,
): Promise<SpecPipelineResult> =>
  runSpecPipeline(
    SPEC_URL,
    {
      specHeaders: [],
      timeoutMs: 30_000,
      cwd: '/nonexistent',
      allowPrivateNetwork: false,
      deny: [],
      ttlMs: 1000,
      trustSpecUpdates,
      cacheRoot: '/cache',
      nowMs,
      allow: HTTP_METHODS.map((method) => parseFilterPattern(`route:${method.toUpperCase()} /**`)),
    },
    {
      readFileText: () => Promise.reject(new Error('no files')),
      fileSizeBytes: () => Promise.reject(new Error('no files')),
      fetcher: serving(body, moved),
      lookup: () => Promise.resolve(['93.184.216.34']),
      cacheFs: fs,
    },
  );

const MOVED_WARNING =
  `the spec source now answers from ${MOVED_URL}; the server keeps the accepted document ` +
  `location ${SPEC_URL}, which a relative or missing server URL resolves against, until ` +
  '"openapi-mcp cache clear" or a run with --trust-spec-updates accepts the move';

describe('a refresh keeps the accepted document location', () => {
  it('serves and keeps the accepted location when identical bytes come from another location', async () => {
    const fs = memoryCacheFs();
    const first = await runAt(fs, 10_000, SPEC, false);
    expect(first.displaySource).toBe(SPEC_URL);
    const refreshed = await runAt(fs, 20_000, SPEC, true);
    expect(refreshed.cacheStatus).toBe('revalidated');
    expect(refreshed.displaySource).toBe(SPEC_URL);
    expect(refreshed.warnings).toContain(MOVED_WARNING);
    // Inside the TTL: the cached entry still names the accepted location
    const cached = await runAt(fs, 20_500, SPEC, true);
    expect(cached.displaySource).toBe(SPEC_URL);
  });

  it('keeps it when the source returns to the accepted bytes while a candidate waits', async () => {
    const fs = memoryCacheFs();
    await runAt(fs, 10_000, SPEC, false);
    const changed = await runAt(fs, 20_000, SPEC_CHANGED, false);
    expect(changed.cacheStatus).toBe('candidate');
    // Identical to the accepted bytes again: the full write clears the candidate
    const reverted = await runAt(fs, 30_000, SPEC, true);
    expect(reverted.displaySource).toBe(SPEC_URL);
    expect(reverted.warnings).toContain(MOVED_WARNING);
    const cached = await runAt(fs, 30_500, SPEC, true);
    expect(cached.displaySource).toBe(SPEC_URL);
  });

  it('a changed spec at another location is a candidate and keeps the accepted location', async () => {
    const fs = memoryCacheFs();
    await runAt(fs, 10_000, SPEC, false);
    const result = await runAt(fs, 20_000, SPEC_CHANGED, true);
    expect(result.cacheStatus).toBe('candidate');
    expect(result.displaySource).toBe(SPEC_URL);
  });

  it('with --trust-spec-updates accepts the new location and keeps it', async () => {
    const fs = memoryCacheFs();
    await runAt(fs, 10_000, SPEC, false);
    const trusted = await runAt(fs, 20_000, SPEC, true, true);
    expect(trusted.displaySource).toBe(MOVED_URL);
    expect(trusted.warnings).not.toContain(MOVED_WARNING);
    // A later run inside the TTL, without the flag, serves the accepted move
    const cached = await runAt(fs, 20_500, SPEC, true);
    expect(cached.displaySource).toBe(MOVED_URL);
  });
});
