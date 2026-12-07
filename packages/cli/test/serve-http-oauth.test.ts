import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CLI_ENTRY, FIXTURES_DIR, startOnFreePort, stopChild } from './cli-subprocess.ts';

// `serve --http --http-auth oauth` end to end: a real child process, a
// loopback stand-in authorization server (RFC 8414 metadata + JWKS) and a
// loopback upstream API that records the Authorization header it receives.
// A server that listens takes a fresh OS-assigned port (startServe); the
// fixed ports below belong to cases that fail at startup and never bind.

const fixturesDir = FIXTURES_DIR;
const UPSTREAM_SECRET = 'example-token-not-a-secret';
// The static-mode bearer, random per run like the signing key below, so only
// a server this run started accepts either credential
const STATIC_TOKEN = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
const MODERN_ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'e2e', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

// oxlint-disable-next-line node/no-sync -- one fixture signing key for the whole suite
const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = { ...signingKey.publicKey.export({ format: 'jwk' }), kid: 'e2e-key' };

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
const signToken = (payload: Record<string, unknown>): string => {
  const input = `${b64({ alg: 'RS256', kid: 'e2e-key', typ: 'at+jwt' })}.${b64(payload)}`;
  return `${input}.${sign('sha256', Buffer.from(input), signingKey.privateKey).toString('base64url')}`;
};

const listen = async (server: Server): Promise<number> => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as { port: number }).port;
};

const closeServer = async (server: Server): Promise<void> => {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
};

describe('serve --http --http-auth oauth', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  const startIssuer = async (): Promise<string> => {
    let issuer = '';
    const server = createServer((req, res) => {
      if (req.url === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }));
        return;
      }
      if (req.url === '/jwks') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [publicJwk] }));
        return;
      }
      res.writeHead(404).end();
    });
    issuer = `http://127.0.0.1:${String(await listen(server))}`;
    cleanups.push(() => closeServer(server));
    return issuer;
  };

  const startUpstream = async () => {
    const seen: (string | undefined)[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ id: 1, name: 'Rex' }]));
    });
    const port = await listen(server);
    cleanups.push(() => closeServer(server));
    return { port, seen };
  };

  const spawnServe = async (args: readonly string[]) => {
    const home = await mkdtemp(join(tmpdir(), 'openapi-mcp-serve-oauth-'));
    const child = spawn(
      process.execPath,
      [CLI_ENTRY, 'serve', '--spec', 'petstore.json', ...args],
      {
        cwd: fixturesDir,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          UPSTREAM_TOKEN: `Bearer ${UPSTREAM_SECRET}`,
          MCP_TOKEN: STATIC_TOKEN,
        },
      },
    );
    const stderr: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => {
      stderr.push(chunk);
    });
    const exited = once(child, 'exit');
    cleanups.push(async () => {
      // Graceful, so the child writes its coverage (cli-subprocess.ts)
      await stopChild(child);
      await exited;
      await rm(home, { recursive: true, force: true });
    });
    return { child, exited, stderr: () => Buffer.concat(stderr).toString('utf8') };
  };

  // A raw request so the Host header can name the public audience host
  // while the socket goes to the loopback listener.
  const post = async (
    port: number,
    host: string,
    body: unknown,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ status: number | undefined; headers: Record<string, unknown>; body: string }> => {
    const req = request({
      ...(signal === undefined ? {} : { signal }),
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        host,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        ...headers,
      },
    });
    req.end(JSON.stringify(body));
    const [res] = (await once(req, 'response')) as [IncomingMessage];
    const chunks: Buffer[] = [];
    for await (const chunk of res) {
      chunks.push(chunk as Buffer);
    }
    return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() };
  };

  // Starts serve on a fresh port and waits until a tools/list with this run's
  // credential gets 200 (startOnFreePort), so an answer from another listener
  // that took the port first does not count. `bindHost` is the --http-host.
  const startServe = async (
    argsFor: (port: number) => readonly string[],
    proof: (port: number) => { host: string; authorization: string },
    bindHost = '127.0.0.1',
  ) => {
    let serve: Awaited<ReturnType<typeof spawnServe>> | undefined;
    const { child, port } = await startOnFreePort(
      async (candidate) => {
        serve = await spawnServe(argsFor(candidate));
        return serve.child;
      },
      async (candidate, signal) => {
        const { host, authorization } = proof(candidate);
        const listed = await post(
          candidate,
          host,
          { jsonrpc: '2.0', id: 0, method: 'tools/list', params: { _meta: MODERN_ENVELOPE } },
          { 'mcp-method': 'tools/list', authorization },
          signal,
        );
        return listed.status === 200 && listed.body.includes('openapi_mcp_status');
      },
      bindHost,
    );
    return { child, port, stderr: () => serve?.stderr() ?? '' };
  };

  const oauthProof = (issuer: string, audience: string) => () => ({
    host: new URL(audience).host,
    authorization: `Bearer ${signToken({
      iss: issuer,
      aud: audience,
      sub: 'readiness',
      scope: 'mcp:tools',
      exp: Math.floor(Date.now() / 1000) + 300,
    })}`,
  });

  it.each<[string, readonly string[], RegExp]>([
    ['--http-host without --http', ['--http-host', '0.0.0.0'], /require --http/u],
    ['--oauth-issuer without --http', ['--oauth-issuer', 'https://a.example'], /require --http/u],
    [
      '--http-host in static-token mode',
      ['--http', '--http-token-env', 'MCP_TOKEN', '--http-host', '0.0.0.0'],
      /require --http-auth oauth/u,
    ],
    ['an unknown --http-auth mode', ['--http', '--http-auth', 'basic'], /--http-auth must be/u],
    [
      'oauth mode without issuer and audience',
      ['--http', '--http-auth', 'oauth'],
      /requires --oauth-issuer/u,
    ],
    [
      'oauth mode combined with --http-token-env',
      ['--http', '--http-auth', 'oauth', '--http-token-env', 'MCP_TOKEN'],
      /cannot be combined/u,
    ],
    [
      'a non-IP --http-host',
      [
        '--http',
        '--http-auth',
        'oauth',
        '--oauth-issuer',
        'https://a.example',
        '--oauth-audience',
        'https://m.example',
        '--http-host',
        'example.test',
      ],
      /must be an IP address/u,
    ],
    [
      'a network bind with a cleartext audience',
      [
        '--http',
        '--http-auth',
        'oauth',
        '--oauth-issuer',
        'https://a.example',
        '--oauth-audience',
        'http://127.0.0.1:4381/mcp',
        '--http-host',
        '0.0.0.0',
      ],
      /requires an https --oauth-audience/u,
    ],
    [
      'a malformed scope',
      [
        '--http',
        '--http-auth',
        'oauth',
        '--oauth-issuer',
        'https://a.example',
        '--oauth-audience',
        'https://m.example',
        '--oauth-required-scope',
        'two words',
      ],
      /scope tokens/u,
    ],
  ])('rejects %s at startup (usage error, before any spec work)', async (_label, args, message) => {
    const serve = await spawnServe(args);
    const [code] = await serve.exited;
    expect(code).toBe(2);
    expect(serve.stderr()).toMatch(message);
  });

  // OAuth mode serves remote clients even on the default loopback bind (a
  // reverse proxy on the same host), so neither folder may be offered there
  it.each<[string, readonly string[], string]>([
    [
      '--uploads',
      ['--uploads'],
      '--uploads cannot be used with --http-auth oauth; binary fields take base64',
    ],
    [
      '--image-responses file',
      ['--image-responses', 'file'],
      '--image-responses file cannot be used with --http-auth oauth; use --image-responses inline',
    ],
  ])('refuses %s in oauth mode on a loopback bind', async (_label, args, message) => {
    const serve = await spawnServe([
      '--base-url',
      'http://127.0.0.1:1',
      '--http',
      '--port',
      '4384',
      '--http-auth',
      'oauth',
      '--oauth-issuer',
      'https://a.example',
      '--oauth-audience',
      'https://mcp.example.test/mcp',
      ...args,
    ]);
    const [code] = await serve.exited;
    expect(code).toBe(2);
    expect(serve.stderr()).toContain(message);
  });

  // Static-token mode binds loopback only, for clients on this machine
  it.each<[string, readonly string[]]>([
    ['--uploads', ['--uploads']],
    ['--image-responses file', ['--image-responses', 'file']],
  ])(
    'keeps %s in static-token mode',
    async (_label, args) => {
      const serve = await startServe(
        (port) => [
          '--base-url',
          'http://127.0.0.1:1',
          '--http',
          '--port',
          String(port),
          '--http-token-env',
          'MCP_TOKEN',
          ...args,
        ],
        (port) => ({ host: `127.0.0.1:${String(port)}`, authorization: `Bearer ${STATIC_TOKEN}` }),
      );
      expect(serve.child.exitCode).toBeNull();
      expect(serve.stderr()).not.toContain('cannot be used');
    },
    20_000,
  );

  it('fails startup when the authorization server cannot be discovered', async () => {
    const serve = await spawnServe([
      '--base-url',
      'http://127.0.0.1:1',
      '--http',
      '--port',
      '4381',
      '--http-auth',
      'oauth',
      '--oauth-issuer',
      'http://127.0.0.1:1',
      '--oauth-audience',
      'http://127.0.0.1:4381/mcp',
    ]);
    const [code] = await serve.exited;
    expect(code).not.toBe(0);
    expect(serve.stderr()).toMatch(/cannot discover the authorization server metadata/u);
  });

  it('binds a network interface, challenges unauthenticated clients, and never forwards the client token upstream', async () => {
    const issuer = await startIssuer();
    const upstream = await startUpstream();
    const audience = 'https://mcp.example.test/mcp';
    const serve = await startServe(
      (candidate) => [
        '--base-url',
        `http://127.0.0.1:${String(upstream.port)}`,
        '--header-env',
        'Authorization=UPSTREAM_TOKEN',
        '--trust-spec-updates',
        '--http',
        '--port',
        String(candidate),
        '--http-host',
        '0.0.0.0',
        '--http-auth',
        'oauth',
        '--oauth-issuer',
        issuer,
        '--oauth-audience',
        audience,
        '--oauth-required-scope',
        'mcp:tools',
      ],
      oauthProof(issuer, audience),
      '0.0.0.0',
    );
    const { port } = serve;

    const listBody = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: { _meta: MODERN_ENVELOPE },
    };
    const unauthenticated = await post(port, 'mcp.example.test', listBody, {
      'mcp-method': 'tools/list',
    });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers['www-authenticate']).toBe(
      'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"',
    );

    const token = signToken({
      iss: issuer,
      aud: audience,
      sub: 'user-1',
      scope: 'mcp:tools',
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const callBody = {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'listPets', arguments: {}, _meta: MODERN_ENVELOPE },
    };
    const called = await post(port, 'mcp.example.test', callBody, {
      'mcp-method': 'tools/call',
      'mcp-name': 'listPets',
      authorization: `Bearer ${token}`,
    });
    expect(called.status).toBe(200);
    expect(called.body).toContain('Rex');
    // The upstream saw the operator's credential — never the client's token.
    expect(upstream.seen).toStrictEqual([`Bearer ${UPSTREAM_SECRET}`]);
    expect(called.body).not.toContain(token);
    expect(serve.stderr()).not.toContain(token);

    // A Host other than the audience's is refused before authentication.
    const wrongHost = await post(port, `127.0.0.1:${String(port)}`, callBody, {
      'mcp-method': 'tools/call',
      'mcp-name': 'listPets',
      authorization: `Bearer ${token}`,
    });
    expect(wrongHost.status).toBe(403);
    expect(upstream.seen).toHaveLength(1);
    expect(serve.stderr()).not.toMatch(/no --oauth-required-scope/u);
  }, 20_000);

  it.each<[string, readonly string[]]>([
    ['a network bind', ['--http-host', '0.0.0.0']],
    ['the loopback bind', []],
  ])(
    'warns at startup when %s requires no scope',
    async (_label, bind) => {
      const issuer = await startIssuer();
      const upstream = await startUpstream();
      const audience = 'https://mcp.example.test/mcp';
      const serve = await startServe(
        (port) => [
          '--base-url',
          `http://127.0.0.1:${String(upstream.port)}`,
          '--trust-spec-updates',
          '--http',
          '--port',
          String(port),
          ...bind,
          '--http-auth',
          'oauth',
          '--oauth-issuer',
          issuer,
          '--oauth-audience',
          audience,
        ],
        oauthProof(issuer, audience),
        bind.length > 0 ? '0.0.0.0' : '127.0.0.1',
      );
      expect(serve.stderr()).toMatch(
        /no --oauth-required-scope is set, so every access token .* grants full access to all tools/u,
      );
    },
    20_000,
  );
});
