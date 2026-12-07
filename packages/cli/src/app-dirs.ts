import { chmod, lstat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { validationError } from '@kaisers-io/openapi-mcp-core';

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

const refuse = (dir: string, why: string, fix: string): Error =>
  validationError(`openapi-mcp will not use ${dir}: it ${why}. ${fix}`);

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
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return;
      }
      throw error;
    }
    if (!info.isDirectory()) {
      throw refuse(
        dir,
        'is not a plain directory (a symlink or a file)',
        'Replace it with a directory of your own.',
      );
    }
    if (info.uid !== fs.uid) {
      throw refuse(
        dir,
        'belongs to another user',
        'Check who created it, then remove it or make it yours with chown.',
      );
    }
    const repair = index === 0 ? (info.mode & 0o022) !== 0 : (info.mode & 0o777) !== 0o700;
    if (repair) {
      await fs.chmod(dir, 0o700);
    }
  }
};
