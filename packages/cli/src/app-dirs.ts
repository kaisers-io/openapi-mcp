import { chmod, lstat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { untrustedPathError } from '@kaisers-io/openapi-mcp-core';
import type { CacheFs } from '@kaisers-io/openapi-mcp-core';

export type AppDirFs = {
  lstat: (path: string) => Promise<Stats>;
  chmod: (path: string, mode: number) => Promise<void>;
  // Undefined where POSIX owners and modes do not apply (Windows)
  uid: number | undefined;
};

const realAppDirFs = (): AppDirFs => ({
  lstat: (path) => lstat(path),
  chmod,
  uid: process.platform === 'win32' ? undefined : process.getuid?.(),
});

// `~/.kaisers-io`, `~/.kaisers-io/openapi-mcp` and every directory between it and `path`, from
// the top down. Empty when `path` lies outside the app root: a directory elsewhere is not one
// openapi-mcp made, and its ancestors are not ours to judge.
const managedChain = (home: string, path: string): string[] => {
  if (!isAbsolute(home)) {
    return [];
  }
  const vendor = join(home, '.kaisers-io');
  const appRoot = join(vendor, 'openapi-mcp');
  const rest = relative(appRoot, path);
  if (rest === '..' || rest.startsWith(`..${sep}`) || isAbsolute(rest)) {
    return [];
  }
  const chain = [vendor, appRoot];
  for (const segment of rest === '' ? [] : rest.split(sep)) {
    chain.push(join(chain.at(-1) ?? appRoot, segment));
  }
  return chain;
};

// Nothing in such a path can be trusted, and changing its owner would not change that: the fix
// is to find out how it got there and let openapi-mcp create it again
const refuse = (path: string, why: string): Error =>
  untrustedPathError(
    `openapi-mcp will not use ${path}: it ${why}. Find out how it got there, then remove it ` +
      'and let openapi-mcp create it again.',
  );

const isAbsent = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

// Checks the directories openapi-mcp keeps under the home directory before the spec cache
// trusts anything inside them. Each existing one must be a plain directory (no symlink is
// followed) of this user. Only a directory that passed those checks is repaired: the app root
// and everything below it to 0700, `.kaisers-io` only when others could write to it. The
// walk goes from the top down, so each directory is judged only after its parent is known to
// be closed to other users. A missing directory ends the walk: mkdirSecure creates it 0700.
export const checkAppDirs = async (
  home: string,
  path: string,
  fs: AppDirFs = realAppDirFs(),
): Promise<void> => {
  if (fs.uid === undefined) {
    // Windows: the cache is private through the ACL it inherits (docs/security.md, "Windows")
    return;
  }
  for (const [index, dir] of managedChain(home, path).entries()) {
    let info: Stats;
    try {
      info = await fs.lstat(dir);
    } catch (error) {
      if (isAbsent(error)) {
        return;
      }
      throw error;
    }
    if (!info.isDirectory()) {
      throw refuse(dir, 'is not a plain directory (a symlink or a file)');
    }
    if (info.uid !== fs.uid) {
      throw refuse(dir, 'belongs to another user');
    }
    const repair = index === 0 ? (info.mode & 0o022) !== 0 : (info.mode & 0o777) !== 0o700;
    if (repair) {
      await fs.chmod(dir, 0o700);
    }
  }
};

// A file the cache is about to read, in a directory checkAppDirs has passed: it must be a plain
// file (no symlink) of this user, or missing. A directory left open by an earlier version can
// hold a file another user put there, and closing the directory later does not remove it.
export const checkAppFile = async (
  home: string,
  path: string,
  fs: AppDirFs = realAppDirFs(),
): Promise<void> => {
  if (fs.uid === undefined || managedChain(home, path).length === 0) {
    return;
  }
  let info: Stats;
  try {
    info = await fs.lstat(path);
  } catch (error) {
    if (isAbsent(error)) {
      return;
    }
    throw error;
  }
  if (!info.isFile()) {
    throw refuse(path, 'is not a plain file (a symlink or a directory)');
  }
  if (info.uid !== fs.uid) {
    throw refuse(path, 'belongs to another user');
  }
};

// The cache filesystem with every operation preceded by the checks above: the directories down
// to the one it works in, and for a read the file itself. mkdirSecure runs checkAppDirs itself.
// Reads, listings, the lock and removal reach existing entries without creating anything, so
// they need the same check, or a warm start, `cache list`, `cache clear` and `cache unlock`
// would use what an earlier, open directory let another user put there. A missing directory
// passes, so an absent cache behaves as before.
export const guardCacheFs = (
  fs: CacheFs,
  home: () => string = homedir,
  appFs?: AppDirFs,
): CacheFs => {
  const dirs = (path: string): Promise<void> => checkAppDirs(home(), path, appFs);
  const file = async (path: string): Promise<void> => {
    await dirs(dirname(path));
    await checkAppFile(home(), path, appFs);
  };
  const { readFileBytesCapped, modifiedAtMs } = fs;
  return {
    ...fs,
    writeFileAtomic: async (path, data) => {
      await dirs(dirname(path));
      return fs.writeFileAtomic(path, data);
    },
    readFileTextCapped: async (path, maxBytes) => {
      await file(path);
      return fs.readFileTextCapped(path, maxBytes);
    },
    ...(readFileBytesCapped === undefined
      ? {}
      : {
          readFileBytesCapped: async (path: string, maxBytes: number) => {
            await file(path);
            return readFileBytesCapped(path, maxBytes);
          },
        }),
    readDirNames: async (path) => {
      await dirs(path);
      return fs.readDirNames(path);
    },
    removeDir: async (path) => {
      await dirs(path);
      return fs.removeDir(path);
    },
    pathExists: async (path) => {
      await dirs(dirname(path));
      return fs.pathExists(path);
    },
    createExclusive: async (path, data) => {
      await dirs(dirname(path));
      return fs.createExclusive(path, data);
    },
    removeFile: async (path) => {
      await dirs(dirname(path));
      return fs.removeFile(path);
    },
    ...(modifiedAtMs === undefined
      ? {}
      : {
          modifiedAtMs: async (path: string) => {
            await dirs(dirname(path));
            return modifiedAtMs(path);
          },
        }),
  };
};
