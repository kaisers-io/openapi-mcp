import { chmod, lstat, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkAppDirs, checkAppFile, guardCacheFs } from '../src/app-dirs.ts';
import type { CacheFs } from '@kaisers-io/openapi-mcp-core';
import type { AppDirFs } from '../src/app-dirs.ts';

const modeOf = async (path: string): Promise<number> => {
  const info = await stat(path);
  return info.mode & 0o777;
};

// The real filesystem, with an optional owner per path: a directory of another user cannot be
// made without root, so its owner is changed in what lstat reports instead
const fsWith = (owners: Record<string, number> = {}, chmods: string[] = []): AppDirFs => {
  const uid = process.getuid?.() ?? 0;
  return {
    uid,
    lstat: async (path) => {
      const info = await lstat(path);
      return Object.assign(Object.create(info) as Stats, { uid: owners[path] ?? info.uid });
    },
    chmod: async (path, mode) => {
      chmods.push(path);
      await chmod(path, mode);
    },
  };
};

describe.skipIf(process.platform === 'win32')('checkAppDirs', () => {
  const homes: string[] = [];
  const freshHome = async (): Promise<string> => {
    const home = await mkdtemp(join(tmpdir(), 'openapi-mcp-appdirs-'));
    homes.push(home);
    return home;
  };
  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('closes an existing app root that others can write to, and leaves a 0755 vendor dir', async () => {
    const home = await freshHome();
    const vendor = join(home, '.kaisers-io');
    const appRoot = join(vendor, 'openapi-mcp');
    await mkdir(join(appRoot, 'cache'), { recursive: true });
    await chmod(vendor, 0o755);
    await chmod(appRoot, 0o777);
    await chmod(join(appRoot, 'cache'), 0o775);
    await checkAppDirs(home, join(appRoot, 'cache', 'abcd', 'objects'), fsWith());
    expect(await modeOf(vendor)).toBe(0o755);
    expect(await modeOf(appRoot)).toBe(0o700);
    expect(await modeOf(join(appRoot, 'cache'))).toBe(0o700);
  });

  it('closes a vendor dir that others can write to', async () => {
    const home = await freshHome();
    const vendor = join(home, '.kaisers-io');
    await mkdir(vendor);
    await chmod(vendor, 0o777);
    await checkAppDirs(home, join(vendor, 'openapi-mcp', 'cache'), fsWith());
    expect(await modeOf(vendor)).toBe(0o700);
  });

  it('refuses an app root of another user and changes nothing', async () => {
    const home = await freshHome();
    const appRoot = join(home, '.kaisers-io', 'openapi-mcp');
    await mkdir(join(appRoot, 'cache'), { recursive: true });
    await chmod(appRoot, 0o777);
    const chmods: string[] = [];
    const other = (process.getuid?.() ?? 0) + 1;
    await expect(
      checkAppDirs(home, join(appRoot, 'cache', 'abcd'), fsWith({ [appRoot]: other }, chmods)),
    ).rejects.toMatchObject({
      code: 'untrusted_path',
      message: `openapi-mcp will not use ${appRoot}: it belongs to another user. Find out how it got there, then remove it and let openapi-mcp create it again.`,
    });
    expect(chmods).toEqual([]);
    expect(await modeOf(appRoot)).toBe(0o777);
  });

  it('refuses a vendor dir of another user before looking below it', async () => {
    const home = await freshHome();
    const vendor = join(home, '.kaisers-io');
    await mkdir(join(vendor, 'openapi-mcp'), { recursive: true });
    const other = (process.getuid?.() ?? 0) + 1;
    const fs = fsWith({ [vendor]: other });
    await expect(checkAppDirs(home, join(vendor, 'openapi-mcp'), fs)).rejects.toThrow(
      /belongs to another user/u,
    );
  });

  it('refuses a symlinked app root without following it', async () => {
    const home = await freshHome();
    const elsewhere = await freshHome();
    await mkdir(join(home, '.kaisers-io'));
    await chmod(elsewhere, 0o777);
    await symlink(elsewhere, join(home, '.kaisers-io', 'openapi-mcp'));
    await expect(
      checkAppDirs(home, join(home, '.kaisers-io', 'openapi-mcp', 'cache'), fsWith()),
    ).rejects.toMatchObject({
      code: 'untrusted_path',
      message: expect.stringMatching(/is not a plain directory \(a symlink or a file\)/u),
    });
    expect(await modeOf(elsewhere)).toBe(0o777);
  });

  it('stops at the first missing directory', async () => {
    const home = await freshHome();
    const chmods: string[] = [];
    await checkAppDirs(home, join(home, '.kaisers-io', 'openapi-mcp', 'cache'), fsWith({}, chmods));
    expect(chmods).toEqual([]);
  });

  it('leaves directories outside the app root and the Windows ACL model alone', async () => {
    const seen: string[] = [];
    const recording: AppDirFs = {
      uid: 1,
      lstat: (path) => {
        seen.push(path);
        return Promise.reject(new Error('unexpected'));
      },
      chmod: () => Promise.reject(new Error('unexpected')),
    };
    await checkAppDirs('/home/u', '/srv/cache/abcd', recording);
    await checkAppDirs('/home/u', '/home/u/.kaisers-io/openapi-mcp-other/cache', recording);
    await checkAppDirs('relative', 'relative/.kaisers-io/openapi-mcp', recording);
    await checkAppDirs('/home/u', '/home/u/.kaisers-io/openapi-mcp', {
      ...recording,
      uid: undefined,
    });
    expect(seen).toEqual([]);
  });

  it('fails on an lstat error that is not absence', async () => {
    const failing: AppDirFs = {
      uid: 1,
      lstat: () => Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })),
      chmod: () => Promise.resolve(),
    };
    await expect(
      checkAppDirs('/home/u', '/home/u/.kaisers-io/openapi-mcp', failing),
    ).rejects.toMatchObject({ code: 'EACCES' });
  });
});

// A cache filesystem that only records which operation reached it, for guardCacheFs
const recordingFs = (calls: string[]): CacheFs => {
  const record =
    <T = void>(name: string, value?: T) =>
    (): Promise<T> => {
      calls.push(name);
      return Promise.resolve(value as T);
    };
  return {
    mkdirSecure: record('mkdirSecure'),
    writeFileAtomic: record('writeFileAtomic'),
    readFileTextCapped: record('readFileTextCapped', ''),
    readFileBytesCapped: record('readFileBytesCapped', new Uint8Array()),
    readDirNames: record('readDirNames', []),
    removeDir: record('removeDir'),
    pathExists: record('pathExists', true),
    createExclusive: record('createExclusive', true),
    removeFile: record('removeFile'),
    modifiedAtMs: record('modifiedAtMs', 0),
  };
};

// Every operation the cache runs on an existing tree, with the path it gets
const operations = (fs: CacheFs, ns: string): [string, () => Promise<unknown>][] => [
  ['writeFileAtomic', () => fs.writeFileAtomic(join(ns, 'objects', 'a.json'), '{}')],
  ['readFileTextCapped', () => fs.readFileTextCapped(join(ns, 'objects', 'a.json'), 10)],
  [
    'readFileBytesCapped',
    () => fs.readFileBytesCapped?.(join(ns, 'objects', 'a.json'), 10) ?? Promise.resolve(),
  ],
  ['readDirNames', () => fs.readDirNames(join(ns, 'objects'))],
  ['removeDir', () => fs.removeDir(join(ns, 'objects'))],
  ['pathExists', () => fs.pathExists(join(ns, 'objects', 'a.json'))],
  ['createExclusive', () => fs.createExclusive(join(ns, 'objects', 'lock'), '{}')],
  ['removeFile', () => fs.removeFile(join(ns, 'objects', 'lock'))],
  ['modifiedAtMs', () => fs.modifiedAtMs?.(join(ns, 'objects', 'lock')) ?? Promise.resolve()],
];

describe.skipIf(process.platform === 'win32')('guardCacheFs and checkAppFile', () => {
  const homes: string[] = [];
  // A home with a cache entry whose objects directory holds one file
  const cacheHome = async (): Promise<{ home: string; ns: string; file: string }> => {
    const home = await mkdtemp(join(tmpdir(), 'openapi-mcp-guard-'));
    homes.push(home);
    const ns = join(home, '.kaisers-io', 'openapi-mcp', 'cache', 'abcd');
    await mkdir(join(ns, 'objects'), { recursive: true, mode: 0o700 });
    const file = join(ns, 'objects', 'a.json');
    await writeFile(file, '{}');
    return { home, ns, file };
  };
  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await rm(home, { recursive: true, force: true });
    }
  });
  const other = (process.getuid?.() ?? 0) + 1;

  it('passes every operation through on a tree of this user', async () => {
    const { home, ns } = await cacheHome();
    const calls: string[] = [];
    const fs = guardCacheFs(recordingFs(calls), () => home, fsWith());
    for (const [, run] of operations(fs, ns)) {
      await run();
    }
    expect(calls).toEqual(operations(fs, ns).map(([name]) => name));
  });

  it.each(['objects', 'namespace'])(
    'refuses every operation below a %s directory of another user, before it runs',
    async (which) => {
      const { home, ns } = await cacheHome();
      const foreign = which === 'objects' ? join(ns, 'objects') : ns;
      const calls: string[] = [];
      const fs = guardCacheFs(recordingFs(calls), () => home, fsWith({ [foreign]: other }));
      for (const [, run] of operations(fs, ns)) {
        await expect(run()).rejects.toThrow(
          `openapi-mcp will not use ${foreign}: it belongs to another user`,
        );
      }
      expect(calls).toEqual([]);
    },
  );

  it('refuses to read a file of another user or a link', async () => {
    const { home, ns, file } = await cacheHome();
    const calls: string[] = [];
    const foreign = guardCacheFs(recordingFs(calls), () => home, fsWith({ [file]: other }));
    await expect(foreign.readFileTextCapped(file, 10)).rejects.toThrow(
      `openapi-mcp will not use ${file}: it belongs to another user`,
    );
    const link = join(ns, 'objects', 'b.json');
    await symlink(file, link);
    await expect(checkAppFile(home, link, fsWith())).rejects.toThrow(
      'is not a plain file (a symlink or a directory)',
    );
    expect(calls).toEqual([]);
  });

  it('lets a missing file and a missing cache through, and ignores files outside the app root', async () => {
    const home = await mkdtemp(join(tmpdir(), 'openapi-mcp-guard-'));
    homes.push(home);
    const calls: string[] = [];
    const fs = guardCacheFs(recordingFs(calls), () => home, fsWith());
    const missing = join(home, '.kaisers-io', 'openapi-mcp', 'cache', 'abcd', 'meta.json');
    await fs.readFileTextCapped(missing, 10);
    await fs.readDirNames(join(home, '.kaisers-io', 'openapi-mcp', 'cache'));
    await expect(
      checkAppFile(home, '/etc/hosts', fsWith({ '/etc/hosts': other })),
    ).resolves.toBeUndefined();
    expect(calls).toEqual(['readFileTextCapped', 'readDirNames']);
  });
});
