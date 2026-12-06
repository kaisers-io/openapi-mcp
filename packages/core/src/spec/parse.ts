import { LineCounter, isNode, isScalar, parseDocument, visit } from 'yaml';
import type { Document } from 'yaml';
import { validationError } from '../errors.ts';
import type { OpenapiMcpError } from '../errors.ts';
import { SPEC_BUDGETS } from './budgets.ts';

const stripBom = (text: string): string => (text.startsWith('\uFEFF') ? text.slice(1) : text);

// Iterative depth check: never recurses, so it cannot itself overflow
const checkDepth = (root: unknown, maxDepth: number): void => {
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 1 }];
  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) {
      break;
    }
    if (entry.depth > maxDepth) {
      // Wording covers both budget language ("depth") and the deep-nesting
      // language of the RangeError branch below ("deep") — on current V8,
      // JSON.parse no longer recurses (and cannot stack-overflow) even at
      // extreme nesting, so this iterative check is what actually fires
      throw validationError(`spec nesting is too deep: exceeds the maximum depth of ${maxDepth}`);
    }
    if (Array.isArray(entry.value)) {
      for (const item of entry.value) {
        stack.push({ value: item, depth: entry.depth + 1 });
      }
    } else if (entry.value !== null && typeof entry.value === 'object') {
      for (const value of Object.values(entry.value)) {
        stack.push({ value, depth: entry.depth + 1 });
      }
    }
  }
};

// Without the source (`withSource` false): the parsers quote the text around
// the error, and with a spec credential set that text may hold it in a form
// no check reads (a partial escape, a character the display removes). The
// YAML error code and position stay; the JSON message is mostly the excerpt.
const yamlDetail = (problem: unknown, withSource: boolean): string => {
  if (withSource) {
    return problem instanceof Error ? problem.message : String(problem);
  }
  const { code, linePos } = problem as {
    code?: unknown;
    linePos?: { line: number; col: number }[];
  };
  const at = linePos?.[0];
  const position = at === undefined ? '' : ` at line ${at.line}, column ${at.col}`;
  return `${typeof code === 'string' ? code : 'parse error'}${position}`;
};

const combinedError = (
  jsonError: unknown,
  yamlProblem: unknown,
  withSource: boolean,
): OpenapiMcpError => {
  const yamlMessage = yamlDetail(yamlProblem, withSource);
  if (jsonError === undefined) {
    return validationError(`spec is not valid YAML: ${yamlMessage}`);
  }
  if (!withSource) {
    return validationError(`spec is neither valid JSON nor valid YAML (${yamlMessage})`);
  }
  const jsonMessage = jsonError instanceof Error ? jsonError.message : String(jsonError);
  return validationError(
    `spec is neither valid JSON (${jsonMessage}) nor valid YAML (${yamlMessage})`,
  );
};

// Duplicate keys are checked here, with one Set per mapping, so the check stays linear in the
// number of keys. Keys compare as the property names toJS makes of them (null becomes ''), so
// 200 and "200" count as one key, as they do in the parsed object. A key that is not a plain
// scalar (a collection or an alias) is refused: OpenAPI keys are strings, and toJS would turn it
// into a property that could collide unseen.
const checkKeys = (
  doc: Document.Parsed,
  lines: LineCounter,
  jsonError: unknown,
  withSource: boolean,
): void => {
  visit(doc, {
    Map(_key, map) {
      const seen = new Set<string>();
      for (const { key } of map.items) {
        const name = isScalar(key) ? String(key.value ?? '') : undefined;
        if (name === undefined || seen.has(name)) {
          const { line, col } = lines.linePos(isNode(key) ? (key.range?.[0] ?? 0) : 0);
          const rule = name === undefined ? 'scalars' : 'unique';
          // Shaped like a YAMLParseError, so a parse error without the source
          // still names the code and the position (and nothing of the text).
          const problem = Object.assign(
            new Error(`Map keys must be ${rule} at line ${line}, column ${col}`),
            {
              code: name === undefined ? 'NON_STRING_KEY' : 'DUPLICATE_KEY',
              linePos: [{ line, col }],
            },
          );
          throw combinedError(jsonError, problem, withSource);
        }
        seen.add(name);
      }
    },
  });
};

const parseAsYaml = (text: string, jsonError: unknown, withSource: boolean): unknown => {
  // Fail-closed YAML: parseDocument surfaces unresolved tags as warnings and
  // multi-doc streams as errors; parse() would only warn. Duplicate keys are
  // checked by checkKeys. resolveKnownTags: false leaves the YAML 1.1 tags
  // (!!omap, !!set, !!pairs, !!binary, !!timestamp, !!merge) unresolved, so they
  // fail as unknown tags: OpenAPI limits tags to the JSON schema ruleset
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, {
    schema: 'core',
    version: '1.2',
    uniqueKeys: false,
    resolveKnownTags: false,
    lineCounter,
  });
  const firstProblem = doc.errors[0] ?? doc.warnings[0];
  if (firstProblem !== undefined) {
    throw combinedError(jsonError, firstProblem, withSource);
  }
  checkKeys(doc, lineCounter, jsonError, withSource);
  try {
    return doc.toJS({ maxAliasCount: SPEC_BUDGETS.maxYamlAliases });
  } catch (error) {
    if (error instanceof RangeError) {
      throw error;
    }
    if (error instanceof ReferenceError) {
      throw validationError(`spec exceeds the YAML alias budget of ${SPEC_BUDGETS.maxYamlAliases}`);
    }
    throw combinedError(jsonError, error, withSource);
  }
};

const parseJsonFirst = (text: string, withSource: boolean): unknown => {
  try {
    return JSON.parse(text);
  } catch (jsonError) {
    if (jsonError instanceof RangeError) {
      throw jsonError;
    }
    // Flow-style YAML also starts with "{" — try YAML before failing
    return parseAsYaml(text, jsonError, withSource);
  }
};

const parseTextOrThrow = (text: string, sniffed: string, withSource: boolean): unknown => {
  try {
    return sniffed.startsWith('{') || sniffed.startsWith('[')
      ? parseJsonFirst(text, withSource)
      : // oxlint-disable-next-line unicorn/no-useless-undefined -- parseAsYaml's jsonError is a required (non-optional) parameter; dropping the argument changes call arity and fails to type-check (TS2554)
        parseAsYaml(text, undefined, withSource);
  } catch (error) {
    if (error instanceof RangeError) {
      // V8 recursion limit hit before the depth budget below could run
      throw validationError('spec nesting is too deep to parse');
    }
    throw error;
  }
};

// `withSource: false` leaves the source text out of a parse error
export const parseSpecText = (
  raw: string,
  { withSource = true }: { withSource?: boolean } = {},
): Record<string, unknown> => {
  const text = stripBom(raw);
  const sniffed = text.trimStart();
  if (sniffed === '') {
    throw validationError('spec document is empty');
  }
  const parsed = parseTextOrThrow(text, sniffed, withSource);
  checkDepth(parsed, SPEC_BUDGETS.maxParseDepth);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw validationError('spec root must be a JSON/YAML object');
  }
  return parsed as Record<string, unknown>;
};
