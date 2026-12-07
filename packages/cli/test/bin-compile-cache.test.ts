import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const bin = fileURLToPath(new URL('../bin/openapi-mcp.mjs', import.meta.url));
const petstore = fileURLToPath(new URL('fixtures/petstore.json', import.meta.url));

// Loaded with --import before the stub: records the mode of each directory right after
// mkdirSync returns (before any chmod), and reports another owner for OPENAPI_MCP_TEST_FOREIGN
// in lstat, the one way to show a directory of another user without root
const preload = `
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const { mkdirSync, lstatSync, appendFileSync } = fs;
const realLstat = fsp.lstat;
const log = process.env.OPENAPI_MCP_TEST_LOG;
const foreign = process.env.OPENAPI_MCP_TEST_FOREIGN;
fs.mkdirSync = (path, options) => {
  const result = mkdirSync(path, options);
  appendFileSync(log, (lstatSync(path).mode & 0o777).toString(8) + '\\n');
  return result;
};
const owned = (path, info) =>
  path === foreign ? Object.assign(Object.create(info), { uid: info.uid + 1 }) : info;
fs.lstatSync = (path, options) => owned(path, lstatSync(path, options));
fsp.lstat = async (path, options) => owned(path, await realLstat(path, options));
syncBuiltinESMExports();
`;

type Run = { status: number | null; stdout: string; stderr: string; created: string[] };

// Runs the stub with a fresh HOME, under umask 022 (the common default) unless a test says
// otherwise
const runBin = (
  home: string,
  args: readonly string[] = ['--version'],
  opts: { umask?: string; env?: NodeJS.ProcessEnv } = {},
): Run => {
  const log = `${home}.log`;
  const preloadFile = `${home}.preload.mjs`;
  writeFileSync(log, '');
  writeFileSync(preloadFile, preload);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OPENAPI_MCP_TEST_LOG: log };
  delete env['NODE_DISABLE_COMPILE_CACHE'];
  // A Node launcher, not a shell: it sets the umask the child inherits, then runs the stub
  const launcher =
    "const { spawnSync } = require('node:child_process');" +
    'process.umask(Number.parseInt(process.argv[1], 8));' +
    "const r = spawnSync(process.execPath, ['--import', ...process.argv.slice(2)], { stdio: 'inherit' });" +
    'process.exitCode = r.status ?? 1;';
  const result = spawnSync(
    process.execPath,
    ['-e', launcher, opts.umask ?? '022', preloadFile, bin, ...args],
    { env: { ...env, ...opts.env }, encoding: 'utf8', timeout: 30_000 },
  );
  const created = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  rmSync(log);
  rmSync(preloadFile);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, created };
};

const modeOf = (path: string): number => statSync(path).mode & 0o777;

describe.skipIf(process.platform === 'win32')(
  'bin stub — V8 compile cache directory (issue kaisers-io/openapi-mcp-archive#76)',
  () => {
    const homes: string[] = [];
    const freshHome = (): string => {
      const home = mkdtempSync(join(tmpdir(), 'openapi-mcp-home-'));
      homes.push(home);
      return home;
    };
    afterEach(() => {
      for (const home of homes.splice(0)) {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it('creates every app directory 0700 on the very first run, even for --version', () => {
      const home = freshHome();
      expect(runBin(home).status).toBe(0);
      const appDir = join(home, '.kaisers-io');
      expect(modeOf(appDir)).toBe(0o700);
      expect(modeOf(join(appDir, 'openapi-mcp'))).toBe(0o700);
      expect(modeOf(join(appDir, 'openapi-mcp', 'compile-cache'))).toBe(0o700);
    }, 60_000);

    it('creates each directory 0700 from the start under umask 000', () => {
      const home = freshHome();
      const run = runBin(home, ['--version'], { umask: '000' });
      expect(run.status).toBe(0);
      expect(run.created).toEqual(['700', '700', '700']);
    }, 60_000);

    it('leaves a searchable cache directory under a restrictive umask', () => {
      const home = freshHome();
      expect(runBin(home, ['--version'], { umask: '177' }).status).toBe(0);
      expect(modeOf(join(home, '.kaisers-io', 'openapi-mcp', 'compile-cache'))).toBe(0o700);
    }, 60_000);

    it('leaves a 0755 vendor directory alone and closes its own directories', () => {
      const home = freshHome();
      const appRoot = join(home, '.kaisers-io', 'openapi-mcp');
      mkdirSync(join(appRoot, 'compile-cache'), { recursive: true });
      chmodSync(join(home, '.kaisers-io'), 0o755);
      chmodSync(appRoot, 0o777);
      chmodSync(join(appRoot, 'compile-cache'), 0o755);
      expect(runBin(home).status).toBe(0);
      expect(modeOf(join(home, '.kaisers-io'))).toBe(0o755);
      expect(modeOf(appRoot)).toBe(0o700);
      expect(modeOf(join(appRoot, 'compile-cache'))).toBe(0o700);
    }, 60_000);

    it('closes a vendor directory others can write to', () => {
      const home = freshHome();
      mkdirSync(join(home, '.kaisers-io'));
      chmodSync(join(home, '.kaisers-io'), 0o775);
      expect(runBin(home).status).toBe(0);
      expect(modeOf(join(home, '.kaisers-io'))).toBe(0o700);
    }, 60_000);

    it('starts without a cache and changes nothing when the app root has another owner', () => {
      const home = freshHome();
      const appRoot = join(home, '.kaisers-io', 'openapi-mcp');
      mkdirSync(appRoot, { recursive: true });
      chmodSync(appRoot, 0o777);
      const run = runBin(home, ['--version'], { env: { OPENAPI_MCP_TEST_FOREIGN: appRoot } });
      expect(run.status).toBe(0);
      expect(existsSync(join(appRoot, 'compile-cache'))).toBe(false);
      expect(modeOf(appRoot)).toBe(0o777);
    }, 60_000);

    it('starts without a cache instead of following a planted symlink', () => {
      const home = freshHome();
      const elsewhere = freshHome();
      symlinkSync(elsewhere, join(home, '.kaisers-io'));
      expect(runBin(home).status).toBe(0);
      expect(readdirSync(elsewhere)).toEqual([]);
    }, 60_000);

    it('closes an open app root for the spec cache with the compile cache off', () => {
      const home = freshHome();
      const appRoot = join(home, '.kaisers-io', 'openapi-mcp');
      mkdirSync(appRoot, { recursive: true });
      chmodSync(appRoot, 0o775);
      const run = runBin(home, ['--json', 'tools', '--spec', petstore], {
        env: { NODE_DISABLE_COMPILE_CACHE: '1' },
      });
      expect(run.status).toBe(0);
      expect(existsSync(join(appRoot, 'compile-cache'))).toBe(false);
      expect(modeOf(appRoot)).toBe(0o700);
      expect(readdirSync(join(appRoot, 'cache'))).toHaveLength(1);
    }, 60_000);

    it('refuses a spec cache in an app root of another user', () => {
      const home = freshHome();
      const appRoot = join(home, '.kaisers-io', 'openapi-mcp');
      mkdirSync(appRoot, { recursive: true });
      chmodSync(appRoot, 0o777);
      const run = runBin(home, ['tools', '--spec', petstore], {
        env: { NODE_DISABLE_COMPILE_CACHE: '1', OPENAPI_MCP_TEST_FOREIGN: appRoot },
      });
      expect(run.status).toBe(3);
      expect(run.stderr).toContain(
        `openapi-mcp will not use ${appRoot}: it belongs to another user. Find out how it got there, then remove it and let openapi-mcp create it again.`,
      );
      expect(existsSync(join(appRoot, 'cache'))).toBe(false);
      expect(modeOf(appRoot)).toBe(0o777);
    }, 60_000);
  },
);

// The spec cache reads, lists, clears and unlocks entries it finds without creating anything;
// each of those must check the directories and files first, as creating them does
describe.skipIf(process.platform === 'win32')('spec cache — existing entries', () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) {
      rmSync(home, { recursive: true, force: true });
    }
  });
  const off = { NODE_DISABLE_COMPILE_CACHE: '1' };
  // A home with one cache entry for the petstore fixture, and that entry's directory
  const warmHome = (): { home: string; ns: string } => {
    const home = mkdtempSync(join(tmpdir(), 'openapi-mcp-home-'));
    homes.push(home);
    expect(runBin(home, ['tools', '--spec', petstore], { env: off }).status).toBe(0);
    const cache = join(home, '.kaisers-io', 'openapi-mcp', 'cache');
    const [id = ''] = readdirSync(cache);
    return { home, ns: join(cache, id) };
  };
  const refusal = (path: string): string =>
    `openapi-mcp will not use ${path}: it belongs to another user. Find out how it got there, then remove it and let openapi-mcp create it again.`;

  it('refuses a warm read from an objects directory of another user', () => {
    const { home, ns } = warmHome();
    const objects = join(ns, 'objects');
    const run = runBin(home, ['tools', '--spec', petstore], {
      env: { ...off, OPENAPI_MCP_TEST_FOREIGN: objects },
    });
    expect(run.status).toBe(3);
    expect(run.stderr).toContain(refusal(objects));
  }, 60_000);

  it('refuses a warm read of a cache file of another user', () => {
    const { home, ns } = warmHome();
    const meta = join(ns, 'meta.json');
    const run = runBin(home, ['tools', '--spec', petstore], {
      env: { ...off, OPENAPI_MCP_TEST_FOREIGN: meta },
    });
    expect(run.status).toBe(3);
    expect(run.stderr).toContain(refusal(meta));
  }, 60_000);

  it('refuses a warm read through a linked objects directory', () => {
    const { home, ns } = warmHome();
    const objects = join(ns, 'objects');
    renameSync(objects, join(home, 'elsewhere'));
    symlinkSync(join(home, 'elsewhere'), objects);
    const run = runBin(home, ['tools', '--spec', petstore], { env: off });
    expect(run.status).toBe(3);
    expect(run.stderr).toContain(
      `openapi-mcp will not use ${objects}: it is not a plain directory (a symlink or a file).`,
    );
  }, 60_000);

  // The refusal keeps its own code and message: a cache command must not report it as a failure
  // to read the cache. `cache` is the cache root, `entry` the namespace, `objects` its objects
  it.each([
    ['cache list', 'cache'],
    ['cache list', 'entry'],
    ['cache clear --all', 'cache'],
    ['cache clear --all', 'entry'],
    ['cache clear --all', 'objects'],
    ['cache unlock --spec PETSTORE --force', 'entry'],
  ])(
    'refuses %s with a %s directory of another user and changes nothing',
    (command, which) => {
      const { home, ns } = warmHome();
      const foreign = { cache: dirname(ns), entry: ns, objects: join(ns, 'objects') }[which] ?? ns;
      const args = command.split(' ').map((arg) => (arg === 'PETSTORE' ? petstore : arg));
      const run = runBin(home, ['--json', ...args], {
        env: { ...off, OPENAPI_MCP_TEST_FOREIGN: foreign },
      });
      expect(run.status).toBe(3);
      expect(JSON.parse(run.stdout)).toStrictEqual({
        ok: false,
        error: { code: 'untrusted_path', message: refusal(foreign) },
      });
      expect(readdirSync(ns).toSorted()).toEqual(['meta.json', 'objects']);
    },
    60_000,
  );

  it('lists, clears and unlocks entries of this user as before, and an absent cache too', () => {
    const { home, ns } = warmHome();
    expect(runBin(home, ['cache', 'list'], { env: off }).status).toBe(0);
    expect(runBin(home, ['cache', 'unlock', '--spec', petstore], { env: off }).status).not.toBe(3);
    expect(runBin(home, ['cache', 'clear', '--all'], { env: off }).status).toBe(0);
    expect(existsSync(join(ns, 'meta.json'))).toBe(false);
    const empty = mkdtempSync(join(tmpdir(), 'openapi-mcp-home-'));
    homes.push(empty);
    expect(runBin(empty, ['cache', 'list'], { env: off }).status).toBe(0);
  }, 60_000);
});
