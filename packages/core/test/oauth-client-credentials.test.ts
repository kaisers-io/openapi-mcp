import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { Response, fetch as undiciFetch } from 'undici';
import { clientSecretBasic, createClientCredentialsSource, createRedactor } from '../src/index.ts';
import type {
  ClientCredentialsConfig,
  PinnedDeps,
  RuntimeRedactor,
  TokenResult,
  TokenSource,
} from '../src/index.ts';

// Token-cache unit tests with a FAKE clock and a fake undici fetch — the
// real pinnedRequest still runs, so the egress/redirect behaviour asserted
// here is the production transport's, not a reimplementation.

type Call = { url: string; headers: Record<string, string>; body: string };

const TOKEN_URL = 'https://auth.example.test/oauth/token';

const harness = (
  respond: (call: Call, index: number) => Response | Promise<Response>,
  overrides: Partial<ClientCredentialsConfig> = {},
) => {
  let clock = 1_000_000;
  const calls: Call[] = [];
  const fetch: PinnedDeps['fetch'] = async (input, init) => {
    const raw = init?.body as Uint8Array | undefined;
    const call: Call = {
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: raw === undefined ? '' : new TextDecoder().decode(raw),
    };
    calls.push(call);
    return await respond(call, calls.length - 1);
  };
  const transport: PinnedDeps = {
    fetch,
    resolve: () => Promise.reject(new Error('no DNS in this suite')),
    timeoutSignal: () => new AbortController().signal,
  };
  const redactor: RuntimeRedactor = overrides.redactor ?? createRedactor([]);
  const source = createClientCredentialsSource(
    {
      tokenUrl: new URL(TOKEN_URL),
      clientId: 'demo-client',
      clientSecret: 'example-token-not-a-secret',
      scopes: [],
      clientAuth: 'client_secret_basic',
      allowPrivateNetwork: false,
      timeoutMs: 5000,
      redactor,
      now: () => clock,
      ...overrides,
    },
    transport,
  );
  return {
    source,
    calls,
    redactor,
    advance: (ms: number) => {
      clock += ms;
    },
  };
};

const tokenResponse = (token: string, extra: Record<string, unknown> = {}): Response =>
  Response.json({ access_token: token, token_type: 'Bearer', expires_in: 3600, ...extra });

const numbered = (_call: Call, index: number): Response =>
  tokenResponse(`access-token-number-${String(index + 1)}`);

describe('client-credentials token source — request shape', () => {
  it('POSTs grant_type=client_credentials with client_secret_basic (RFC 6749 §2.3.1 encoding)', async () => {
    const { source, calls } = harness(numbered, {
      clientId: 'id with space',
      clientSecret: 'p@ss:wörd/+=',
      scopes: ['read', 'write'],
    });
    expect(await source.getToken()).toEqual({ ok: 'access-token-number-1' });
    expect(calls[0]?.url).toBe(TOKEN_URL);
    // Form-urlencoded BEFORE Base64: space -> "+", ":" -> "%3A", etc.
    const decoded = Buffer.from(
      (calls[0]?.headers['authorization'] ?? '').replace('Basic ', ''),
      'base64',
    ).toString('utf8');
    expect(decoded).toBe('id+with+space:p%40ss%3Aw%C3%B6rd%2F%2B%3D');
    expect(calls[0]?.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.body))).toEqual({
      grant_type: 'client_credentials',
      scope: 'read write',
    });
  });

  it('client_secret_post puts the credentials in the body and sends no Authorization', async () => {
    const { source, calls } = harness(numbered, { clientAuth: 'client_secret_post' });
    await source.getToken();
    expect(calls[0]?.headers['authorization']).toBeUndefined();
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.body))).toEqual({
      grant_type: 'client_credentials',
      client_id: 'demo-client',
      client_secret: 'example-token-not-a-secret',
    });
  });

  it('clientSecretBasic matches a plain Basic credential for unreserved characters', () => {
    expect(clientSecretBasic('abc', 'def')).toBe(
      `Basic ${Buffer.from('abc:def').toString('base64')}`,
    );
  });
});

describe('client-credentials token source — cache, refresh margin, single-flight', () => {
  it('reuses the cached token until the refresh margin (60 s for a long-lived token)', async () => {
    const { source, calls, advance } = harness(numbered);
    await source.getToken();
    advance(3_600_000 - 60_001);
    expect(await source.getToken()).toEqual({ ok: 'access-token-number-1' });
    advance(1);
    expect(await source.getToken()).toEqual({ ok: 'access-token-number-2' });
    expect(calls).toHaveLength(2);
  });

  it('uses 10 % of the lifetime as the margin when that is smaller (expires_in: 30)', async () => {
    const { source, calls, advance } = harness((_call, index) =>
      tokenResponse(`short-lived-token-${String(index)}`, { expires_in: 30 }),
    );
    await source.getToken();
    advance(26_999);
    await source.getToken();
    expect(calls).toHaveLength(1);
    advance(1);
    await source.getToken();
    expect(calls).toHaveLength(2);
  });

  it('accepts a numeric-string expires_in; without one, reuses for at most an hour', async () => {
    const stringy = harness(() => tokenResponse('string-lifetime-token', { expires_in: '120' }));
    await stringy.source.getToken();
    stringy.advance(107_999);
    await stringy.source.getToken();
    expect(stringy.calls).toHaveLength(1);
    const unknown = harness((_call, index) =>
      Response.json({ access_token: `no-expiry-token-${String(index)}`, token_type: 'bearer' }),
    );
    await unknown.source.getToken();
    unknown.advance(3_599_999);
    await unknown.source.getToken();
    expect(unknown.calls).toHaveLength(1);
    unknown.advance(1);
    await unknown.source.getToken();
    expect(unknown.calls).toHaveLength(2);
  });

  it('N concurrent callers share ONE in-flight token request', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { source, calls } = harness(async (call, index) => {
      await gate;
      return numbered(call, index);
    });
    const pending = Array.from({ length: 10 }, async () => await source.getToken());
    release?.();
    const results = await Promise.all(pending);
    expect(new Set(results.map((result) => JSON.stringify(result)))).toEqual(
      new Set([JSON.stringify({ ok: 'access-token-number-1' })]),
    );
    expect(calls).toHaveLength(1);
  });

  it('invalidate drops the cached token; a stale token is ignored', async () => {
    const { source, calls, advance } = harness(numbered);
    await source.getToken();
    advance(30_000);
    expect(source.invalidate('access-token-number-1')).toBe(true);
    expect(await source.getToken()).toEqual({ ok: 'access-token-number-2' });
    // A late 401 for the OLD token must not discard the fresh one (and the
    // caller should replay with the fresh one).
    expect(source.invalidate('access-token-number-1')).toBe(true);
    expect(await source.getToken()).toEqual({ ok: 'access-token-number-2' });
    expect(calls).toHaveLength(2);
  });

  it('answers a failure from memory for 5 s, then tries again', async () => {
    const { source, calls, advance } = harness((call, index) =>
      index === 0 ? new Response('down', { status: 503 }) : numbered(call, index),
    );
    const down = {
      error: 'could not obtain an OAuth2 access token: the token endpoint answered HTTP 503',
    };
    expect(await source.getToken()).toEqual(down);
    advance(4999);
    expect(await source.getToken()).toEqual(down);
    expect(calls).toHaveLength(1);
    advance(1);
    expect(await source.getToken()).toEqual({ ok: 'access-token-number-2' });
    expect(calls).toHaveLength(2);
  });

  it('after an invalidation, keeps the replacement for 30 s and says not to replay', async () => {
    const { source, calls, advance } = harness(numbered);
    await source.getToken();
    // The first 401 always gets a fresh token, even for a just-minted one.
    expect(source.invalidate('access-token-number-1')).toBe(true);
    expect(await source.getToken()).toEqual({ ok: 'access-token-number-2' });
    advance(29_999);
    expect(source.invalidate('access-token-number-2')).toBe(false);
    expect(await source.getToken()).toEqual({ ok: 'access-token-number-2' });
    advance(1);
    expect(source.invalidate('access-token-number-2')).toBe(true);
    expect(await source.getToken()).toEqual({ ok: 'access-token-number-3' });
    expect(calls).toHaveLength(3);
  });
});

describe('client-credentials token source — an upstream that always answers 401', () => {
  // The executor's 401 path: invalidate, and replay with a new token only
  // when invalidate says so.
  const callAgainst401 = async (source: TokenSource): Promise<TokenResult> => {
    const first = await source.getToken();
    if ('error' in first || !source.invalidate(first.ok)) {
      return first;
    }
    return await source.getToken();
  };

  it('mints at most one token per 30 s however many calls fail (300 calls, 1 s apart)', async () => {
    const { source, calls, advance } = harness(numbered);
    for (let index = 0; index < 300; index += 1) {
      // Sequential on purpose: one tool call after the other.
      expect('ok' in (await callAgainst401(source))).toBe(true);
      advance(1000);
    }
    expect(calls.length).toBeLessThanOrEqual(11);
  });

  it('never exhausts the redaction budget, even when every call mints (300 calls, 31 s apart)', async () => {
    const { source, calls, advance, redactor } = harness(numbered);
    let last: TokenResult = { error: 'none yet' };
    for (let index = 0; index < 300; index += 1) {
      last = await callAgainst401(source);
      expect(last).not.toHaveProperty('error');
      advance(31_000);
    }
    expect(calls.length).toBeGreaterThan(256);
    // The token in use is still redacted; the oldest replaced ones made room.
    const current = 'ok' in last ? last.ok : '';
    expect(redactor.redactString(current)).toBe('[redacted]');
    expect(redactor.redactString('access-token-number-1')).toBe('access-token-number-1');
  });
});

describe('client-credentials token source — redaction', () => {
  it('registers every issued token with the redactor before returning it', async () => {
    const { source, redactor } = harness(numbered);
    const result = await source.getToken();
    expect(result).toEqual({ ok: 'access-token-number-1' });
    expect(redactor.redactString('echo access-token-number-1 back')).toBe('echo [redacted] back');
    expect(redactor.scanForSecret({ nested: ['access-token-number-1'] })).toBe(true);
  });

  it('fails closed (never returns the token) when it cannot be registered', async () => {
    // "da" is a substring of the "[redacted]" marker: unredactable.
    const { source } = harness(() => tokenResponse('da'));
    expect(await source.getToken()).toEqual({
      error:
        'could not obtain an OAuth2 access token: the access token could not be registered for redaction',
    });
  });
});

describe('client-credentials token source — response validation', () => {
  const errorOf = async (response: () => Response): Promise<string> => {
    const { source } = harness(response);
    const result = await source.getToken();
    return 'error' in result ? result.error : 'unexpectedly ok';
  };

  it('names a registered RFC 6749 §5.2 error code, never the description', async () => {
    const message = await errorOf(() =>
      Response.json(
        { error: 'invalid_client', error_description: 'secret example-token-not-a-secret' },
        { status: 401 },
      ),
    );
    expect(message).toBe(
      'could not obtain an OAuth2 access token: the token endpoint answered HTTP 401 (invalid_client)',
    );
  });

  it('drops an unregistered (attacker-chosen) error code', async () => {
    const message = await errorOf(() =>
      Response.json({ error: 'click http://evil.example' }, { status: 400 }),
    );
    expect(message).toBe(
      'could not obtain an OAuth2 access token: the token endpoint answered HTTP 400',
    );
  });

  it('rejects a non-Bearer token type, a missing/invalid token and a non-JSON body', async () => {
    expect(await errorOf(() => tokenResponse('mac-token-value', { token_type: 'mac' }))).toContain(
      'not a Bearer token',
    );
    expect(await errorOf(() => Response.json({ token_type: 'bearer' }))).toContain(
      'no valid access_token',
    );
    expect(await errorOf(() => tokenResponse('line\r\nbreak-injection'))).toContain(
      'no valid access_token',
    );
    expect(await errorOf(() => new Response('<html>', { status: 200 }))).toContain(
      'not a JSON object',
    );
  });

  it('never follows a redirect from the token endpoint', async () => {
    const { source, calls } = harness(
      () => new Response(null, { status: 307, headers: { location: 'https://evil.example/t' } }),
    );
    expect(await source.getToken()).toEqual({
      error:
        'could not obtain an OAuth2 access token: the token endpoint redirected, which is never followed',
    });
    expect(calls).toHaveLength(1);
  });

  // 303 too: pinnedRequest follows a 303 after a write as a GET, which must
  // not apply to the token request (same origin or not).
  it.each([301, 302, 303, 307, 308])(
    'never follows a %i from the token endpoint, nor accepts a token from its target',
    async (status) => {
      for (const location of ['/oauth/elsewhere', 'https://other.example.test/t']) {
        const { source, calls } = harness((_call, index) =>
          index === 0
            ? new Response(null, { status, headers: { location } })
            : tokenResponse('access-token-from-redirect-target'),
        );
        expect(await source.getToken()).toEqual({
          error:
            'could not obtain an OAuth2 access token: the token endpoint redirected, which is never followed',
        });
        expect(calls.map((call) => call.url)).toEqual([TOKEN_URL]);
      }
    },
  );

  it('refuses a 303 to an address the egress policy refuses, without requesting it', async () => {
    const { source, calls } = harness(
      () =>
        new Response(null, { status: 303, headers: { location: 'http://169.254.169.254/token' } }),
    );
    expect(await source.getToken()).toEqual({
      error:
        'could not obtain an OAuth2 access token: the token endpoint address is not allowed by the egress policy',
    });
    expect(calls.map((call) => call.url)).toEqual([TOKEN_URL]);
  });
});

describe('client-credentials token source — egress policy', () => {
  it('refuses a cloud-metadata token URL even with allowPrivateNetwork', async () => {
    const { source, calls } = harness(numbered, {
      tokenUrl: new URL('http://169.254.169.254/latest/token'),
      allowPrivateNetwork: true,
    });
    expect(await source.getToken()).toEqual({
      error:
        'could not obtain an OAuth2 access token: the token endpoint address is not allowed by the egress policy',
    });
    expect(calls).toHaveLength(0);
  });

  it('refuses a private token URL unless allowPrivateNetwork', async () => {
    const denied = harness(numbered, { tokenUrl: new URL('https://10.0.0.5/token') });
    expect(await denied.source.getToken()).toHaveProperty('error');
    expect(denied.calls).toHaveLength(0);
    const allowed = harness(numbered, {
      tokenUrl: new URL('https://10.0.0.5/token'),
      allowPrivateNetwork: true,
    });
    expect(await allowed.source.getToken()).toEqual({ ok: 'access-token-number-1' });
  });
});

// The token URL may use http for `localhost`; the client secret then goes out
// only when the name resolves to loopback
describe('client-credentials token source — http localhost token URL', () => {
  it.each([
    ['127.0.0.1', true],
    ['10.0.0.5', false],
  ])('answer %s gets a token: %s', async (answer, served) => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'access-token-local', token_type: 'Bearer' }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const { port } = server.address() as AddressInfo;
      const source = createClientCredentialsSource(
        {
          tokenUrl: new URL(`http://localhost:${port}/token`),
          clientId: 'demo-client',
          clientSecret: 'example-token-not-a-secret',
          scopes: [],
          clientAuth: 'client_secret_basic',
          allowPrivateNetwork: true,
          timeoutMs: 5000,
          redactor: createRedactor([]),
          now: () => 1_000_000,
        },
        {
          fetch: undiciFetch,
          resolve: () => Promise.resolve([answer]),
          timeoutSignal: (ms) => AbortSignal.timeout(ms),
        },
      );
      const result = await source.getToken();
      expect(result).toEqual(
        served
          ? { ok: 'access-token-local' }
          : expect.objectContaining({
              error: expect.stringContaining('not allowed by the egress policy') as string,
            }),
      );
    } finally {
      server.close();
    }
  });
});
