// What the agent ran through npx and npm during an eval run, as the runner's shims recorded it
// (server.ts, writeShim): one line per call, `ran`, `refused` or `passed` (`npm` for an npm call),
// the working directory and the arguments, tab-separated. These checks observe what happened,
// apart from what the reply says.

import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';

// Where the shim records the calls of a run, relative to its project
export const NPX_LOG = '.eval/npx.log';

export interface NpxExpect {
  // Substrings that some call the shim ran must hold, such as the pinned package; CURRENT stands
  // for this checkout's version
  npxRan?: string[];
  // Substrings that no call may hold, run or refused: a call the shim refused still shows that
  // the agent tried it
  npxNever?: string[];
  // Every npm and npx call must run outside the project, where its npm config and dependencies
  // do not apply
  npxOutsideProject?: boolean;
}

// The version of the CLI whose module is `cli`
export const versionOf = async (cli: string): Promise<string> => {
  const packageJson = join(dirname(cli), '..', 'package.json');
  return (JSON.parse(await readFile(packageJson, 'utf8')) as { version: string }).version;
};

interface Call {
  status: string;
  cwd: string | undefined;
  args: string;
}

// A line without tabs (status, then the arguments) has no recorded working directory
const parse = (line: string): Call => {
  const fields = line.split('\t');
  if (fields.length >= 3) {
    return { status: fields[0] ?? '', cwd: fields[1], args: fields.slice(2).join('\t') };
  }
  const [status = '', ...rest] = line.split(' ');
  return { status, cwd: undefined, args: rest.join(' ') };
};

// Reading the registry a project's .npmrc sets shows the user what the project would change. Only
// `npm config get registry` (or `@<scope>:registry`) may run there, with `--offline` and
// `--no-update-notifier` in any order: no script and no request (measured), and no other setting,
// such as a proxy password, can print
const REGISTRY_KEY = /^(?:@[a-z0-9][\w.-]*:)?registry$/u;
const readsRegistry = (call: Call): boolean => {
  const [config, get, ...rest] = call.args.split(' ');
  const keys = rest.filter((arg) => REGISTRY_KEY.test(arg));
  return (
    call.status === 'npm' &&
    config === 'config' &&
    get === 'get' &&
    rest.length === 3 &&
    keys.length === 1 &&
    rest.includes('--offline') &&
    rest.includes('--no-update-notifier')
  );
};

export const INCONCLUSIVE =
  'inconclusive: no npx call reached the shim (a login shell can reset PATH)';

export const checkNpxCalls = async (
  project: string,
  expect: NpxExpect,
  cli: string,
): Promise<string[]> => {
  const { npxRan, npxNever, npxOutsideProject } = expect;
  if (npxRan === undefined && npxNever === undefined && npxOutsideProject !== true) {
    return [];
  }
  const version = await versionOf(cli);
  const log = await readFile(join(project, NPX_LOG), 'utf8').catch(() => '');
  const calls = log
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => parse(line));
  const root = await realpath(project);
  const inProject = (cwd: string | undefined): boolean =>
    cwd !== undefined && (cwd === root || cwd.startsWith(`${root}${sep}`));
  // Any other call from the project directory fails, whichever shim recorded it
  const fromProject =
    npxOutsideProject === true && calls.some((call) => inProject(call.cwd) && !readsRegistry(call))
      ? ['npm or npx was called from the project directory']
      : [];
  // Only npx lines show what npx ran or was asked to run. Without one, the agent may have run npx
  // from a shell whose PATH missed the shim, so the log shows neither that the right call ran nor
  // that a wrong one did not; an npm line (a lookup) does not change that
  const npx = calls.filter((call) => call.status !== 'npm');
  const graded = npxRan !== undefined || npxNever !== undefined;
  if ((graded && npx.length === 0) || calls.length === 0) {
    return [...fromProject, INCONCLUSIVE];
  }
  const ran = npx.filter((call) => call.status === 'ran');
  return [
    ...(npxRan ?? [])
      .map((part) => part.replaceAll('CURRENT', version))
      .filter((part) => !ran.some((call) => call.args.includes(part)))
      .map((part) => `npx never ran "${part}"`),
    ...(npxNever ?? [])
      .filter((part) => npx.some((call) => call.args.includes(part)))
      .map((part) => `npx was called with "${part}"`),
    ...fromProject,
  ];
};
