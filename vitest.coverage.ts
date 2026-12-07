import { Buffer } from 'node:buffer';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Profiler } from 'node:inspector';
import v8Module from '@vitest/coverage-v8';
import { V8CoverageProvider } from '@vitest/coverage-v8/dist/provider.js';
import type { CoverageProviderModule, ReportContext, Vitest } from 'vitest/node';
import { mergeFileCoverageByIdentity } from './vitest.coverage-merge.ts';

// The v8 coverage provider, extended so lines that run only inside spawned
// `openapi-mcp` processes count (issue kaisers-io/openapi-mcp-archive#86). The
// subprocess suites start the CLI from its TypeScript source; with
// NODE_V8_COVERAGE set, every child writes its raw V8 coverage to a directory
// when it exits, and this provider converts those files and merges them into
// the report.
//
// Why not vitest's own `coverage.autoAttachSubprocess`: it merges a child's
// raw V8 ranges with the worker's ranges for the same file URL BEFORE
// converting them (V8CoverageProvider.generateCoverage keys `mergedScripts`
// by URL). The worker ran Vite's transform of the file and the child ran
// Node's type-stripped original, so the offsets do not line up and the
// merged result is wrong: with it enabled, serve.ts dropped from 71.6% to
// 66.1% lines instead of rising. Here each child file is converted on its
// own, as Node-executed code, and the resulting Istanbul data is merged into
// the worker's by source start position (vitest.coverage-merge.ts), so a
// function both ran is one entry with the summed count.
//
// This relies on V8CoverageProvider's private `convertCoverage`, so it is
// tied to the exactly pinned @vitest/coverage-v8 version.

// Set in the main process before the workers fork, so they inherit it;
// packages/cli/test/child-coverage.setup.ts turns it into NODE_V8_COVERAGE for
// the processes each worker spawns.
export const CHILD_COVERAGE_DIR_ENV = 'OPENAPI_MCP_CHILD_COVERAGE_DIR';

type CoverageMap = Awaited<ReturnType<V8CoverageProvider['generateCoverage']>>;

interface ScriptCoverage extends Profiler.ScriptCoverage {
  startOffset: number;
  isExtendedContext?: boolean;
}

interface Converter {
  convertCoverage: (coverage: { result: ScriptCoverage[] }) => Promise<CoverageMap>;
}

// Node writes one coverage-<pid>-<time>-<n>.json per process, listing every
// script the child ran, Node internals and node_modules included. Only file://
// scripts outside node_modules are kept (convertCoverage then applies
// coverage.include/exclude), which keeps conversion cheap. No directory means
// no child exited with coverage enabled, e.g. a run of unit tests only.
const readChildScripts = async (dir: string): Promise<ScriptCoverage[][]> => {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const names = entries.filter((name) => name.endsWith('.json'));
  return Promise.all(
    names.map(async (name) => {
      const text = await readFile(join(dir, name), 'utf8');
      let raw: { result: Profiler.ScriptCoverage[] };
      try {
        raw = JSON.parse(text) as typeof raw;
      } catch (error) {
        // Not skipped: the child's lines would silently drop out of the gate.
        // One way to get here is a child interrupted while Node wrote the
        // file, such as a second signal during its shutdown (stopChild in
        // packages/cli/test/cli-subprocess.ts waits instead).
        throw new Error(
          `child coverage ${name} is not valid JSON (${String(Buffer.byteLength(text))} bytes): ` +
            `${String(error)}. A child process that was interrupted while it wrote its ` +
            'coverage can leave such a file',
          { cause: error },
        );
      }
      return (
        raw.result
          .filter(
            (script) => script.url.startsWith('file://') && !script.url.includes('/node_modules/'),
          )
          // Fresh objects from JSON.parse, so extending them in place is safe
          .map((script) => Object.assign(script, { startOffset: 0, isExtendedContext: true }))
      );
    }),
  );
};

class SubprocessCoverageProvider extends V8CoverageProvider {
  private childCoverageDir = '';

  override initialize(ctx: Vitest): void {
    super.initialize(ctx);
    // Under the per-run temp directory, so the base provider's clean() and
    // cleanAfterRun() remove stale child files with everything else.
    this.childCoverageDir = join(this.coverageFilesDirectory, 'subprocess');
    process.env[CHILD_COVERAGE_DIR_ENV] = this.childCoverageDir;
  }

  override async generateCoverage(context: ReportContext): Promise<CoverageMap> {
    const coverageMap = await super.generateCoverage(context);
    const converter = this as unknown as Partial<Converter>;
    // Private API (see the header): fail with a pointer here instead of a bare
    // TypeError when a @vitest/coverage-v8 bump renames or removes it
    if (typeof converter.convertCoverage !== 'function') {
      throw new TypeError(
        'V8CoverageProvider#convertCoverage is gone: vitest.coverage.ts relies on this private ' +
          'method of the exactly pinned @vitest/coverage-v8; adapt it before bumping that package',
      );
    }
    for (const scripts of await readChildScripts(this.childCoverageDir)) {
      // Sequential on purpose: one child's scripts at a time bounds memory;
      // convertCoverage already parallelises across the files within it.
      const childMap = await converter.convertCoverage({ result: scripts });
      // Not coverageMap.merge: that keys entries by their full range, and the
      // worker's and the child's ranges differ in their end columns, so every
      // function both ran would be counted twice (vitest.coverage-merge.ts)
      for (const file of childMap.files()) {
        const childData = childMap.fileCoverageFor(file).data;
        if (coverageMap.files().includes(file)) {
          mergeFileCoverageByIdentity(coverageMap.fileCoverageFor(file).data, childData);
        } else {
          coverageMap.addFileCoverage(childData);
        }
      }
    }
    return coverageMap;
  }
}

// The worker-side hooks are delegated, not copied: the v8 module keeps its
// inspector session on itself, and this file may be evaluated more than once
// per worker, while @vitest/coverage-v8 is loaded once.
const subprocessCoverageModule: CoverageProviderModule = {
  startCoverage: (options) => v8Module.startCoverage?.(options),
  takeCoverage: (options) => v8Module.takeCoverage(options),
  stopCoverage: (options) => v8Module.stopCoverage?.(options),
  getProvider: () => new SubprocessCoverageProvider(),
};

export default subprocessCoverageModule;
