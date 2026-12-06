import { describe, expect, it } from 'vitest';
import { basename, dirname, sep } from 'node:path';
import {
  HTTP_METHODS,
  cacheLayout,
  listCacheEntries,
  parseFilterPattern,
  promoteCandidate,
  runSpecPipeline,
} from '../src/index.ts';
import type { CacheLayout, SpecPipelineDeps, SpecPipelineResult } from '../src/index.ts';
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

// Serves `body` at SPEC_URL, or redirects SPEC_URL to MOVED_URL and serves it
// there. A `hold` promise parks the fetch until the test releases it.
const serving = (body: string, moved: boolean, hold?: Promise<void>): SpecFetcher =>
  (async (url: URL | string) => {
    await hold;
    return moved && String(url) === SPEC_URL
      ? new Response(null, { status: 302, headers: { location: MOVED_URL } })
      : new Response(body);
  }) as unknown as SpecFetcher;

const runAt = (
  fs: MemoryCacheFs,
  nowMs: number,
  body: string,
  moved: boolean,
  trustSpecUpdates = false,
  hold?: Promise<void>,
  fetcher: SpecFetcher = serving(body, moved, hold),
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
      fetcher,
      lookup: () => Promise.resolve(['93.184.216.34']),
      cacheFs: fs,
    },
  );

const MOVED_WARNING =
  `the spec source now answers from ${MOVED_URL}; the server keeps the accepted document ` +
  `location ${SPEC_URL}, which a relative or missing server URL resolves against; to accept ` +
  'the move, once "openapi-mcp cache refresh --spec <spec URL>" shows "candidate: none", run ' +
  '"openapi-mcp cache refresh --spec <spec URL> --trust-spec-updates"';

const CANDIDATE_MOVED_WARNING =
  `the spec source now answers from ${MOVED_URL}; the candidate records it, and ` +
  'promoting the candidate with "openapi-mcp cache promote --spec <spec URL> --source <location>" ' +
  `and that location also moves the accepted document location ${SPEC_URL}, which ` +
  'a relative or missing server URL resolves against';

const layoutOf = (fs: MemoryCacheFs): CacheLayout => {
  const metaPath = [...fs.files.keys()].find((key) => key.endsWith(`${sep}meta.json`))!;
  return cacheLayout('/cache', basename(dirname(metaPath)));
};

const movedWarnings = (result: SpecPipelineResult): readonly string[] =>
  result.warnings.filter((warning) => warning.startsWith('the spec source now answers from'));

// The same origin, another path: conditional requests follow it with their
// validators, and it answers 304 to them
const NEXT_URL = 'https://specs.example.com/shop/v2/openapi.json';
const revalidating = (moved: boolean): SpecFetcher =>
  ((url: URL | string, init: { headers: Record<string, string> }) => {
    if (moved && String(url) === SPEC_URL) {
      return Promise.resolve(new Response(null, { status: 302, headers: { location: NEXT_URL } }));
    }
    return Promise.resolve(
      init.headers['if-none-match'] === '"v1"'
        ? new Response(null, { status: 304, headers: { etag: '"v1"' } })
        : new Response(SPEC, { headers: { etag: '"v1"' } }),
    );
  }) as unknown as SpecFetcher;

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
    expect(movedWarnings(result)).toStrictEqual([CANDIDATE_MOVED_WARNING]);
    const [entry] = await listCacheEntries('/cache', fs);
    expect(entry?.displaySource).toBe(SPEC_URL);
    expect(entry?.candidateDisplaySource).toBe(MOVED_URL);
  });

  it('cache promote adopts the location the candidate was fetched from', async () => {
    const fs = memoryCacheFs();
    await runAt(fs, 10_000, SPEC, false);
    const candidate = await runAt(fs, 20_000, SPEC_CHANGED, true);
    const promoted = await promoteCandidate(layoutOf(fs), fs, 21_000, {
      expectedHash: candidate.candidateContentHash,
      expectedSource: MOVED_URL,
    });
    expect(promoted.displaySource).toBe(MOVED_URL);
    // The next refresh from the new location has nothing to report
    const next = await runAt(fs, 30_000, SPEC_CHANGED, true);
    expect(next.cacheStatus).toBe('revalidated');
    expect(next.displaySource).toBe(MOVED_URL);
    expect(movedWarnings(next)).toStrictEqual([]);
  });

  it('a candidate from the accepted location records no location of its own', async () => {
    const fs = memoryCacheFs();
    await runAt(fs, 10_000, SPEC, false);
    await runAt(fs, 20_000, SPEC_CHANGED, false);
    const [entry] = await listCacheEntries('/cache', fs);
    expect(entry?.candidateDisplaySource).toBeUndefined();
    const promoted = await promoteCandidate(layoutOf(fs), fs, 21_000, {});
    expect(promoted.displaySource).toBe(SPEC_URL);
  });

  it('reports the move once when the cache write is retried against a newer entry', async () => {
    const fs = memoryCacheFs();
    await runAt(fs, 10_000, SPEC, false);
    let release = (): void => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Parked after its lock-free read; another run records a candidate meanwhile
    const parked = runAt(fs, 20_000, SPEC_CHANGED, true, false, hold);
    await runAt(fs, 20_001, specOf('other'), false);
    release();
    const result = await parked;
    expect(result.cacheStatus).toBe('candidate');
    expect(movedWarnings(result)).toStrictEqual([CANDIDATE_MOVED_WARNING]);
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

  it('a 304 from another location keeps the accepted location and warns', async () => {
    const fs = memoryCacheFs();
    await runAt(fs, 10_000, SPEC, false, false, undefined, revalidating(false));
    const result = await runAt(fs, 20_000, SPEC, true, false, undefined, revalidating(true));
    expect(result.displaySource).toBe(SPEC_URL);
    expect(movedWarnings(result)).toHaveLength(1);
    expect(movedWarnings(result)[0]).toContain(`now answers from ${NEXT_URL};`);
  });

  it('a trusted refresh answered 304 from another location accepts the move', async () => {
    const fs = memoryCacheFs();
    await runAt(fs, 10_000, SPEC, false, false, undefined, revalidating(false));
    const trusted = await runAt(fs, 20_000, SPEC, true, true, undefined, revalidating(true));
    expect(trusted.displaySource).toBe(NEXT_URL);
    const cached = await runAt(fs, 20_500, SPEC, true, false, undefined, revalidating(true));
    expect(cached.displaySource).toBe(NEXT_URL);
  });

  // `cache promote --hash` adopts the location that was listed with the hash
  it('the same candidate bytes keep the location they were first recorded with', async () => {
    const fs = memoryCacheFs();
    await runAt(fs, 10_000, SPEC, false);
    const reviewed = await runAt(fs, 20_000, SPEC_CHANGED, false);
    const again = await runAt(fs, 30_000, SPEC_CHANGED, true);
    expect(again.candidateContentHash).toBe(reviewed.candidateContentHash);
    expect(movedWarnings(again)).toStrictEqual([
      `the spec source now answers from ${MOVED_URL}; the waiting candidate keeps the location ` +
        `it was first fetched from, ${SPEC_URL}`,
    ]);
    const [entry] = await listCacheEntries('/cache', fs);
    expect(entry?.candidateDisplaySource).toBeUndefined();
    const promoted = await promoteCandidate(layoutOf(fs), fs, 31_000, {
      expectedHash: reviewed.candidateContentHash,
    });
    expect(promoted.displaySource).toBe(SPEC_URL);
  });

  it('a recorded candidate location is not dropped by the same bytes from the accepted one', async () => {
    const fs = memoryCacheFs();
    await runAt(fs, 10_000, SPEC, false);
    await runAt(fs, 20_000, SPEC_CHANGED, true);
    await runAt(fs, 30_000, SPEC_CHANGED, false);
    const [entry] = await listCacheEntries('/cache', fs);
    expect(entry?.candidateDisplaySource).toBe(MOVED_URL);
  });

  it('a first use that loses the race to the same bytes from another location serves the winner', async () => {
    const fs = memoryCacheFs();
    let release = (): void => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const parked = runAt(fs, 10_000, SPEC, true, false, hold);
    const winner = await runAt(fs, 10_001, SPEC, false);
    expect(winner.displaySource).toBe(SPEC_URL);
    release();
    const loser = await parked;
    expect(loser.displaySource).toBe(SPEC_URL);
    expect(movedWarnings(loser)).toStrictEqual([MOVED_WARNING]);
    const [entry] = await listCacheEntries('/cache', fs);
    expect(entry?.displaySource).toBe(SPEC_URL);
  });

  describe('cache promote --source', () => {
    const SOURCE_REQUIRED =
      'the waiting candidate moves the document location, which a relative or missing server ' +
      `URL resolves against; confirm its location with --source\n  source: ${MOVED_URL}`;

    const movedCandidate = async (): Promise<MemoryCacheFs> => {
      const fs = memoryCacheFs();
      await runAt(fs, 10_000, SPEC, false);
      await runAt(fs, 20_000, SPEC_CHANGED, true);
      return fs;
    };

    it('refuses a moved candidate without --source and changes nothing', async () => {
      const fs = await movedCandidate();
      const before = new Map(fs.files);
      await expect(promoteCandidate(layoutOf(fs), fs, 21_000, {})).rejects.toMatchObject({
        code: 'conflict',
        exitCode: 5,
        reason: 'candidate_source_unconfirmed',
        source: MOVED_URL,
        message: SOURCE_REQUIRED,
      });
      expect(new Map(fs.files)).toStrictEqual(before);
    });

    it('refuses a --source that names another location', async () => {
      const fs = await movedCandidate();
      await expect(
        promoteCandidate(layoutOf(fs), fs, 21_000, { expectedSource: SPEC_URL }),
      ).rejects.toMatchObject({
        reason: 'candidate_source_unconfirmed',
        source: MOVED_URL,
        message: `--source does not match the location of the waiting candidate\n  source: ${MOVED_URL}`,
      });
    });

    it('promotes with the matching --source', async () => {
      const fs = await movedCandidate();
      const promoted = await promoteCandidate(layoutOf(fs), fs, 21_000, {
        expectedSource: MOVED_URL,
      });
      expect(promoted.displaySource).toBe(MOVED_URL);
    });

    it('an unmoved candidate needs no --source, and a wrong one is refused', async () => {
      const fs = memoryCacheFs();
      await runAt(fs, 10_000, SPEC, false);
      await runAt(fs, 20_000, SPEC_CHANGED, false);
      await expect(
        promoteCandidate(layoutOf(fs), fs, 21_000, { expectedSource: MOVED_URL }),
      ).rejects.toMatchObject({ reason: 'candidate_source_unconfirmed', source: SPEC_URL });
      const promoted = await promoteCandidate(layoutOf(fs), fs, 21_000, {});
      expect(promoted.displaySource).toBe(SPEC_URL);
    });

    // H reviewed from the accepted location, replaced by H2, then H again from
    // another location: the hash alone would adopt a location never listed with it
    it('a hash that returns from another location needs --source again', async () => {
      const fs = memoryCacheFs();
      await runAt(fs, 10_000, SPEC, false);
      const reviewed = await runAt(fs, 20_000, SPEC_CHANGED, false);
      await runAt(fs, 30_000, specOf('other'), false);
      const back = await runAt(fs, 40_000, SPEC_CHANGED, true);
      expect(back.candidateContentHash).toBe(reviewed.candidateContentHash);
      await expect(
        promoteCandidate(layoutOf(fs), fs, 41_000, {
          expectedHash: reviewed.candidateContentHash,
        }),
      ).rejects.toMatchObject({ reason: 'candidate_source_unconfirmed', source: MOVED_URL });
    });
  });

  // A trusted move of the accepted location, then another run records the same
  // candidate bytes: a run that decided against the old location re-reads
  it('a candidate write decided against a moved accepted location re-reads it', async () => {
    const fs = memoryCacheFs();
    await runAt(fs, 10_000, SPEC, false);
    let release = (): void => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const parked = runAt(fs, 20_000, SPEC_CHANGED, false, false, hold);
    const trusted = await runAt(fs, 20_001, SPEC, true, true);
    expect(trusted.displaySource).toBe(MOVED_URL);
    const recorded = await runAt(fs, 30_000, SPEC_CHANGED, true);
    expect(recorded.cacheStatus).toBe('candidate');
    release();
    const result = await parked;
    expect(result.cacheStatus).toBe('candidate');
    expect(result.candidateContentHash).toBe(recorded.candidateContentHash);
    expect(result.displaySource).toBe(MOVED_URL);
  });
});
