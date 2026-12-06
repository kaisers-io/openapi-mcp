import { describe, expect, it } from 'vitest';
import { runSpecPipeline } from '../src/index.ts';
import type { SpecPipelineDeps } from '../src/index.ts';
import { memoryCacheFs } from './helpers/cache-fs.ts';
import type { MemoryCacheFs } from './helpers/cache-fs.ts';

// A spec host can put the credential it was fetched with into the spec text.
// Such a spec is never cached, listed or served (docs/security.md, "Secrets").
type SpecFetcher = SpecPipelineDeps['fetcher'];

const TOKEN = 'shop-spec-key-4f7d2a9c1e';
const BEARER = `Bearer ${TOKEN}`;
const specUrl = 'https://api.example.com/openapi.json';

const spec = (description: string): string =>
  JSON.stringify({
    openapi: '3.1.0',
    info: { title: 'Shop', version: '1.0.0' },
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

// Serves the given bodies in order; the last one repeats
const sequenceFetcher = (bodies: readonly string[]): SpecFetcher => {
  let index = 0;
  return (() => {
    const body = bodies[Math.min(index, bodies.length - 1)]!;
    index += 1;
    return Promise.resolve(new Response(body));
  }) as unknown as SpecFetcher;
};

const deps = (cacheFs: MemoryCacheFs, fetcher: SpecFetcher): SpecPipelineDeps => ({
  readFileText: () => Promise.reject(new Error('no files in this test')),
  fileSizeBytes: () => Promise.reject(new Error('no files in this test')),
  fetcher,
  lookup: () => Promise.resolve(['93.184.216.34']),
  cacheFs,
});

const opts = (overrides: { nowMs?: number; value?: string; trustSpecUpdates?: boolean } = {}) => ({
  specHeaders: [{ name: 'Authorization', value: overrides.value ?? BEARER }],
  timeoutMs: 30_000,
  cwd: '/',
  allowPrivateNetwork: false,
  allow: [],
  deny: [],
  ttlMs: 3_600_000,
  cacheKey: 'shop',
  trustSpecUpdates: overrides.trustSpecUpdates ?? false,
  cacheRoot: '/cache',
  nowMs: overrides.nowMs ?? 1000,
});

const cacheHolds = (fs: MemoryCacheFs, needle: string): boolean =>
  [...fs.files.values()].some((text) => text.includes(needle));

const rejection = async (run: Promise<unknown>): Promise<Error> => {
  try {
    await run;
  } catch (error) {
    return error as Error;
  }
  throw new Error('the run did not fail');
};

describe('a spec that holds the spec credential', () => {
  it.each([
    ['the raw header value', `Example: ${BEARER}`],
    ['the token alone', `Use the key ${TOKEN}`],
    ['the token with JSON escapes', `{"key":"shop-spec-key-4f7d2a9c1e"}`.replace('-', '\\u002d')],
  ])('is refused and never cached on first use: %s', async (_name, description) => {
    const fs = memoryCacheFs();
    const fetcher = sequenceFetcher([spec(description)]);
    const error = await rejection(runSpecPipeline(specUrl, opts(), deps(fs, fetcher)));
    expect(error).toMatchObject({ code: 'validation' });
    expect(error.message).toContain('--spec-header-env or --spec-basic-auth-env');
    expect(error.message).not.toContain(TOKEN);
    expect(cacheHolds(fs, 'listOrders')).toBe(false);
  });

  it('is refused when it holds the password of --spec-basic-auth-env', async () => {
    const password = 'correct-horse-battery';
    const basic = `Basic ${Buffer.from(`shop-user:${password}`).toString('base64')}`;
    const fs = memoryCacheFs();
    const fetcher = sequenceFetcher([spec(`Log in with ${password}`)]);
    const error = await rejection(
      runSpecPipeline(specUrl, opts({ value: basic }), deps(fs, fetcher)),
    );
    expect(error).toMatchObject({ code: 'validation' });
    expect(cacheHolds(fs, password)).toBe(false);
  });

  it('serves the accepted baseline when a refresh holds it, and stores no candidate', async () => {
    for (const trustSpecUpdates of [false, true]) {
      const fs = memoryCacheFs();
      const fetcher = sequenceFetcher([spec('Lists orders.'), spec(`Example: ${BEARER}`)]);
      const first = await runSpecPipeline(specUrl, opts({ trustSpecUpdates }), deps(fs, fetcher));
      expect(first.cacheStatus).toBe('accepted-first');
      // Past the TTL, so the source is fetched again
      const later = await runSpecPipeline(
        specUrl,
        opts({ nowMs: 10_000_000, trustSpecUpdates }),
        deps(fs, fetcher),
      );
      expect(later.cacheStatus).toBe('stale');
      expect(later.warnings.join('\n')).toContain('--spec-header-env or --spec-basic-auth-env');
      expect(JSON.stringify(later)).not.toContain(TOKEN);
      expect(cacheHolds(fs, TOKEN)).toBe(false);
    }
  });

  it('is refused from the cache when an entry already holds it', async () => {
    // An entry written without the credential check: the same document,
    // accepted by a run that had no spec credential to look for
    const fs = memoryCacheFs();
    const fetcher = sequenceFetcher([spec(`Example: ${BEARER}`)]);
    await runSpecPipeline(specUrl, { ...opts(), specHeaders: [] }, deps(fs, fetcher));
    expect(cacheHolds(fs, TOKEN)).toBe(true);
    // Inside the TTL: served from the cache without a fetch
    const fresh = await rejection(runSpecPipeline(specUrl, opts(), deps(fs, fetcher)));
    expect(fresh).toMatchObject({ code: 'validation' });
    expect(fresh.message).toContain('cache clear');
    // Past the TTL: the refresh is refused, and so is the baseline it falls back to
    const stale = await rejection(
      runSpecPipeline(specUrl, opts({ nowMs: 10_000_000 }), deps(fs, fetcher)),
    );
    expect(stale).toMatchObject({ code: 'validation' });
  });

  it('is served when it does not hold the credential', async () => {
    const fetcher = sequenceFetcher([spec('Send the Authorization header.')]);
    const result = await runSpecPipeline(specUrl, opts(), deps(memoryCacheFs(), fetcher));
    expect(result.namedOperations.map((named) => named.toolName)).toEqual(['listOrders']);
  });
});
