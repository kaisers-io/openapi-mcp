import { chmod, lstat, mkdir, mkdtemp, rm, stat, symlink } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkAppDirs } from '../src/app-dirs.ts';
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
      code: 'validation',
      message: `openapi-mcp will not use ${appRoot}: it belongs to another user. Check who created it, then remove it or make it yours with chown.`,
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
      code: 'validation',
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
