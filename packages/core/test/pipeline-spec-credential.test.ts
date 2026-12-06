import { describe, expect, it } from 'vitest';
import { runSpecPipeline } from '../src/index.ts';
import type { SpecPipelineDeps } from '../src/index.ts';
import { memoryCacheFs } from './helpers/cache-fs.ts';
import type { MemoryCacheFs } from './helpers/cache-fs.ts';

// A spec host can put the credential it was fetched with into the spec text.
// Such a spec is never cached, listed or served (docs/security.md, "Credential hygiene").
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

// The error of a first run that fetches `body`
const failure = (body: string, value?: string): Promise<Error> => {
  const fetched = deps(memoryCacheFs(), sequenceFetcher([body]));
  return rejection(runSpecPipeline(specUrl, opts(value === undefined ? {} : { value }), fetched));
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

  it.each([
    ['an empty password', ''],
    ['a password shorter than 8 characters', 'X'],
  ])('is refused when it holds a Basic user name sent with %s', async (_name, password) => {
    const user = 'shop-user-key-7c3e9b1d';
    const basic = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
    const fs = memoryCacheFs();
    const fetcher = sequenceFetcher([spec(`Log in as ${user}`)]);
    const error = await rejection(
      runSpecPipeline(specUrl, opts({ value: basic }), deps(fs, fetcher)),
    );
    expect(error).toMatchObject({ code: 'validation' });
    expect(cacheHolds(fs, user)).toBe(false);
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

  it.each([
    ['an invisible character inside it', `Example: shop-spec-\u200Bkey-4f7d2a9c1e`],
    [
      'an escaped invisible character inside it',
      String.raw`Example: shop-spec-\u200Bkey-4f7d2a9c1e`,
    ],
    [
      'a markdown link around a part of it',
      'Example: shop-[spec](https://docs.example.com)-key-4f7d2a9c1e',
    ],
  ])('is refused with %s', async (_name, description) => {
    const fs = memoryCacheFs();
    const fetcher = sequenceFetcher([spec(description)]);
    const error = await rejection(runSpecPipeline(specUrl, opts(), deps(fs, fetcher)));
    expect(error).toMatchObject({ code: 'validation' });
    expect(error.message).toContain('--spec-header-env or --spec-basic-auth-env');
    expect(cacheHolds(fs, 'listOrders')).toBe(false);
  });

  it.each([
    ['a $ref that does not resolve', { $ref: `#/components/parameters/${TOKEN}` }],
    ['an invalid openapi version', TOKEN],
  ])('is refused before %s can quote it', async (_name, value) => {
    const document =
      typeof value === 'string'
        ? { openapi: value, info: { title: 'Shop', version: '1' }, paths: {} }
        : JSON.parse(
            spec('Lists orders.').replace(
              '"description":"Lists orders."',
              `"parameters":[${JSON.stringify(value)}]`,
            ),
          );
    const error = await failure(JSON.stringify(document));
    expect(error.message).toContain('--spec-header-env or --spec-basic-auth-env');
    expect(JSON.stringify(error)).not.toContain(TOKEN);
  });

  it('is refused before a YAML parse error can quote it', async () => {
    const yaml = `openapi: 3.1.0\ninfo: {title: Shop, version: '1'}\npaths: [${TOKEN}\n`;
    const error = await failure(yaml);
    expect(error.message).toContain('--spec-header-env or --spec-basic-auth-env');
    expect(error.message).not.toContain(TOKEN);
  });

  it('is refused when a YAML escape spells it', async () => {
    const hex = (char: string): string => char.codePointAt(0)!.toString(16);
    const escaped = [...TOKEN].map((char) => `\\x${hex(char)}`).join('');
    const yaml = `openapi: 3.1.0\ninfo: {title: Shop, version: '1'}\npaths:\n  /orders:\n    get:\n      operationId: listOrders\n      summary: "${escaped}"\n      responses: {'200': {description: ok}}\n`;
    const error = await failure(yaml);
    expect(error.message).toContain('--spec-header-env or --spec-basic-auth-env');
  });
});

describe('a spec that holds a short spec credential', () => {
  it(`is served with a warning when the part is shorter than 16 characters`, async () => {
    // The token after the scheme is 15 characters
    const value = 'Bearer shop-key-4f7d2a';
    const fs = memoryCacheFs();
    const fetcher = sequenceFetcher([spec('Use shop-key-4f7d2a here.')]);
    const result = await runSpecPipeline(specUrl, opts({ value }), deps(fs, fetcher));
    expect(result.namedOperations.map((named) => named.toolName)).toEqual(['listOrders']);
    const warning = result.warnings.find((text) => text.includes('header "Authorization"'));
    expect(warning).toContain('shorter than 16 characters');
    expect(warning).not.toContain('shop-key-4f7d2a');
  });

  it('is refused at 16 characters', async () => {
    // 16 characters after the scheme
    const error = await failure(spec('Use shop-key-4f7d2a9 here.'), 'Bearer shop-key-4f7d2a9');
    expect(error.message).toContain('header "Authorization"');
  });

  it('gives no warning when the spec does not hold it', async () => {
    const fetcher = sequenceFetcher([spec('Lists orders.')]);
    const result = await runSpecPipeline(
      specUrl,
      opts({ value: 'Bearer short-key' }),
      deps(memoryCacheFs(), fetcher),
    );
    expect(result.warnings.join('\n')).not.toContain('header "Authorization"');
  });

  it('is redacted from an error that quotes it', async () => {
    // 12 characters: not refused, but a secret
    const password = 'orders-pass1';
    const basic = `Basic ${Buffer.from(`shop-user:${password}`).toString('base64')}`;
    const broken = spec('Lists orders.').replace(
      '"description":"Lists orders."',
      `"parameters":[{"$ref":"#/components/parameters/${password}"}]`,
    );
    const error = await failure(broken, basic);
    expect(error.message).toContain('[redacted]');
    expect(error.message).not.toContain(password);
  });

  it('is redacted from the warning of a failed refresh', async () => {
    const password = 'orders-pass1';
    const basic = `Basic ${Buffer.from(`shop-user:${password}`).toString('base64')}`;
    const broken = spec('Lists orders.').replace(
      '"description":"Lists orders."',
      `"parameters":[{"$ref":"#/components/parameters/${password}"}]`,
    );
    const fs = memoryCacheFs();
    const fetcher = sequenceFetcher([spec('Lists orders.'), broken]);
    await runSpecPipeline(specUrl, opts({ value: basic }), deps(fs, fetcher));
    const later = await runSpecPipeline(
      specUrl,
      opts({ value: basic, nowMs: 10_000_000 }),
      deps(fs, fetcher),
    );
    expect(later.cacheStatus).toBe('stale');
    expect(later.warnings.join('\n')).toContain('[redacted]');
    expect(later.warnings.join('\n')).not.toContain(password);
  });

  it('is redacted from the warning of a failed refresh that cannot be parsed', async () => {
    const split = TOKEN.replace('-', '-\u200B');
    const fs = memoryCacheFs();
    const fetcher = sequenceFetcher([
      spec('Lists orders.'),
      `openapi: 3.1.0\ninfo: {title: ${split}\n`,
    ]);
    await runSpecPipeline(specUrl, opts(), deps(fs, fetcher));
    const later = await runSpecPipeline(specUrl, opts({ nowMs: 10_000_000 }), deps(fs, fetcher));
    expect(later.cacheStatus).toBe('stale');
    expect(shown(later.warnings.join('\n'))).not.toContain('spec-key-4f7d2a9c1e');
  });
});

// The text as a terminal shows it: invisible characters removed, escapes read
const shown = (text: string): string =>
  text
    .replaceAll('\u200B', '')
    .replaceAll(/\\u(?<hex>[0-9a-f]{4})/giu, (_all, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replaceAll(/\\x(?<hex>[0-9a-f]{2})/giu, (_all, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    );

describe('a spec that cannot be parsed', () => {
  it.each([
    [
      'YAML with an invisible character inside it',
      `openapi: 3.1.0\ninfo: {title: ${TOKEN.replace('-', '-\u200B')}\n`,
    ],
    [
      'JSON with part of it escaped',
      String.raw`{"openapi": "3.1.0", "info": {"title": "shop\u002dspec-key-4f7d2a9c1e" ] }`,
    ],
    [
      'YAML with part of it escaped',
      `openapi: 3.1.0\ninfo: {title: "shop\\x2dspec-key-4f7d2a9c1e" ] }\n`,
    ],
  ])('never quotes the credential: %s', async (_name, body) => {
    const error = await failure(body);
    expect(error).toMatchObject({ code: 'validation' });
    expect(shown(JSON.stringify(error.message))).not.toContain('spec-key-4f7d2a9c1e');
  });

  it('still quotes the source without a spec credential', async () => {
    const fetched = deps(memoryCacheFs(), sequenceFetcher(['openapi: 3.1.0\ninfo: {title: x\n']));
    const run = runSpecPipeline(
      specUrl,
      { ...opts(), specHeaders: [], cacheKey: undefined },
      fetched,
    );
    const error = await rejection(run);
    expect(error.message).toContain('info: {title: x');
  });
});

describe('the forms tool output shows', () => {
  it('refuses a value with a space that a line break in a description spells', async () => {
    // 16 characters with the space; the part after it is too short alone
    const value = 'shop key-1234567';
    const error = await failure(spec('Use shop\nkey-1234567 here.'), value);
    expect(error.message).toContain('header "Authorization"');
  });
});

describe('a long all-digit credential', () => {
  const digits = '12345678901234567891';
  const numeric = JSON.stringify({
    openapi: '3.1.0',
    info: { title: 'Shop', version: '1.0.0' },
    paths: {
      '/orders': {
        get: {
          operationId: 'listOrders',
          parameters: [{ name: 'q', in: 'query', schema: { type: 'integer', example: 1 } }],
          responses: { '200': { description: 'ok' } },
        },
      },
    },
  }).replace('"example":1', '"example":1.2345678901234567e19');

  it('is refused as a number that rounds to it', async () => {
    const error = await failure(numeric, digits);
    expect(error.message).toContain('header "Authorization"');
  });

  it('is refused as a number in a cached document', async () => {
    const fs = memoryCacheFs();
    const fetcher = sequenceFetcher([numeric]);
    await runSpecPipeline(specUrl, { ...opts(), specHeaders: [] }, deps(fs, fetcher));
    const error = await rejection(
      runSpecPipeline(specUrl, opts({ value: digits }), deps(fs, fetcher)),
    );
    expect(error.message).toContain('header "Authorization"');
  });
});

describe('a spec fetch that fails after a redirect into a path that holds the credential', () => {
  // Serves the given responses in order; the last one repeats
  const responses = (made: readonly (() => Response)[]): SpecFetcher => {
    let index = 0;
    return (() => {
      const response = made[Math.min(index, made.length - 1)]!();
      index += 1;
      return Promise.resolve(response);
    }) as unknown as SpecFetcher;
  };
  const redirect = (): Response =>
    new Response(null, {
      status: 302,
      headers: { location: `https://api.example.com/${TOKEN}/openapi.json` },
    });
  const notFound = (): Response => new Response('missing', { status: 404 });

  it('never shows the credential in the error of a first run', async () => {
    const fetched = deps(memoryCacheFs(), responses([redirect, notFound]));
    const error = await rejection(runSpecPipeline(specUrl, opts(), fetched));
    expect(error.message).toContain('HTTP 404');
    expect(error.message).not.toContain(TOKEN);
  });

  it('never shows the credential in the warning of a failed refresh', async () => {
    const fs = memoryCacheFs();
    const ok = (): Response => new Response(spec('Lists orders.'));
    await runSpecPipeline(specUrl, opts(), deps(fs, responses([ok])));
    const later = await runSpecPipeline(
      specUrl,
      opts({ nowMs: 10_000_000 }),
      deps(fs, responses([redirect, notFound])),
    );
    expect(later.cacheStatus).toBe('stale');
    expect(later.warnings.join('\n')).toContain('HTTP 404');
    expect(JSON.stringify(later)).not.toContain(TOKEN);
  });
});
