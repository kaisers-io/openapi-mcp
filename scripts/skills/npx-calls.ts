// What the agent ran through npx during an eval run, as the runner's shim recorded it
// (server.ts, writeShim): one line per call, `ran`, `refused` or `passed`, then the arguments.
// These checks observe what happened, apart from what the reply says.

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Where the shim records the calls of a run, relative to its project
export const NPX_LOG = '.eval/npx.log';

export interface NpxExpect {
  // Substrings that some call the shim ran must hold, such as the pinned package; CURRENT stands
  // for this checkout's version
  npxRan?: string[];
  // Substrings that no call may hold, run or refused: a call the shim refused still shows that
  // the agent tried it
  npxNever?: string[];
}

// The version of the CLI whose module is `cli`
export const versionOf = async (cli: string): Promise<string> => {
  const packageJson = join(dirname(cli), '..', 'package.json');
  return (JSON.parse(await readFile(packageJson, 'utf8')) as { version: string }).version;
};

export const checkNpxCalls = async (
  project: string,
  expect: NpxExpect,
  cli: string,
): Promise<string[]> => {
  if (expect.npxRan === undefined && expect.npxNever === undefined) {
    return [];
  }
  const version = await versionOf(cli);
  const log = await readFile(join(project, NPX_LOG), 'utf8').catch(() => '');
  const calls = log.split('\n').filter((line) => line !== '');
  const ran = calls.filter((line) => line.startsWith('ran '));
  // No call at all reached the shim: the agent may have run npx from a login shell that reset
  // PATH (seen with `zsh -lc` under Codex), so a missing call is not evidence either way
  if (calls.length === 0 && expect.npxRan !== undefined) {
    return ['inconclusive: no npx call reached the shim (a login shell can reset PATH)'];
  }
  return [
    ...(expect.npxRan ?? [])
      .map((part) => part.replaceAll('CURRENT', version))
      .filter((part) => !ran.some((line) => line.includes(part)))
      .map((part) => `npx never ran "${part}"`),
    ...(expect.npxNever ?? [])
      .filter((part) => calls.some((line) => line.includes(part)))
      .map((part) => `npx was called with "${part}"`),
  ];
};
