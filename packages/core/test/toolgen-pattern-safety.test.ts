import { describe, expect, it } from 'vitest';
import {
  buildTools,
  compileEnvelopeValidator,
  explainOutputSchema,
  hasNestedQuantifier,
  SYSTEM_HEADERS,
} from '../src/index.ts';
import type { EnvelopeValidator, OperationRecord } from '../src/index.ts';
import { hasAmbiguousSequence } from '../src/toolgen/pattern-ambiguity.ts';
import { ANY, readClass, readEscape } from '../src/toolgen/pattern-chars.ts';
import { compileRe2Pattern, isEnforceablePattern } from '../src/toolgen/pattern-safety.ts';

// Issue kaisers-io/openapi-mcp-archive#39: response patterns with nested
// quantifiers are never advertised to the client's backtracking Ajv.
describe('hasNestedQuantifier', () => {
  it.each([
    '^(a+)+$',
    '(a*)*',
    '^(\\w+\\s?)*$',
    '(a+){2}',
    '(a?)+',
    '(\\d{1,3})*',
    '(?:x+)+',
    '(?<word>a+)+',
    '((a+))+',
    '(a+)+?',
    '(a{2,})*',
    // Conservative: unambiguous at runtime, but star height 2 all the same.
    '^[a-z]+(-[a-z]+)*$',
    // Bounded on both sides, but with more than 64 ways to split a match
    '^([a-z0-9]{1,63}\\.?){1,8}$',
    '^(a{1,20}){1,20}$',
    '^((a{1,4}){2}){2}$',
    '^(a{1,2}|a){6}$',
    '^((?:a{1,9}){0}a{1,9}){2}$',
    // Conservative too: the dot ends every label, but 63^3 ways all the same
    '^([a-z]{1,63}\\.){3}$',
  ])('flags %s', (pattern) => {
    expect(hasNestedQuantifier(pattern)).toBe(true);
  });

  it.each([
    '^[a-z]+$',
    '^\\d{3}-\\d{4}$',
    '^(\\d{1,3}\\.){3}\\d{1,3}$',
    '^(a{1,4}){2}$',
    '^(\\d{1,2}|x){3}$',
    '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$',
    '^(abc)+$',
    '^(a|b)*$',
    '(a+)?',
    '[(a+)+]',
    '\\(a+\\)+',
    '\\p{L}+',
    '^x{2}$',
    'a{,5}+',
    '',
  ])('accepts %s', (pattern) => {
    expect(hasNestedQuantifier(pattern)).toBe(false);
  });
});

// Quantifiers side by side that can match the same characters backtrack in
// the client's engine too: k of them take about n^k steps on a near match.
describe('hasAmbiguousSequence', () => {
  it.each([
    '^a*a*a*a*a*a*b$',
    '\\d+\\d+\\d+\\d+\\d+x',
    '^\\s*\\S*\\s*\\S*\\s*\\S*!$',
    '^a*a*b$',
    '\\d+\\d+x',
    '^\\w+\\d+$',
    '^.*.*$',
    // A mandatory atom the first quantifier can match does not separate them
    '^a*aa*b$',
    '\\d+\\d\\d+',
    // An optional atom does not either
    '^\\d*\\.?\\d+$',
    // Through groups, alternatives and repetitions
    '(?:ab)*(?:ab)*',
    '\\d+(?:x|\\d+)',
    '\\d+(?:\\d+x)',
    '^\\d*(?:\\.?\\d+)$',
    // Bounded, but more than 64 ways
    '\\d{1,9}\\d{1,9}\\d{1,9}',
    '^(?:a|aa)(?:a|aa)(?:a|aa)(?:a|aa)(?:a|aa)(?:a|aa)(?:a|aa)$',
    // One repetition's end trades with the next one's start
    '^(?:\\d+\\.?){2}$',
    // Escapes and classes name the same characters
    '^\\u0061+a+$',
    '^[\\x41-\\x5A]+A+$',
    '^[^/]+[^*]*$',
    // Unknown characters overlap everything
    '^\\p{L}+[a-z]+$',
    // Without `^` the match can start anywhere
    '\\s+$',
    '[a-z]+@x',
    '[a-z]+_token_[0-9]+',
    '^a+|b+$',
    '(s3://|http(s*)://).+',
  ])('flags %s', (pattern) => {
    expect(hasAmbiguousSequence(pattern)).toBe(true);
  });

  it.each([
    '^\\w+@\\w+\\.\\w+$',
    '^[a-z]+-[0-9]+$',
    '^[A-Z0-9]+(?:-[A-Z0-9]+)*$',
    '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
    '^\\d{4}-\\d{2}-\\d{2}$',
    '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$',
    '(\\d{1,3}\\.){3}\\d{1,3}',
    '^((25[0-5]|2[0-4]\\d|[01]?\\d\\d?)\\.){3}(25[0-5]|2[0-4]\\d|[01]?\\d\\d?)$',
    '^\\d{5}(-\\d{4})?$',
    '^[+-]?\\d+(\\.\\d+)?$',
    // One unbounded quantifier among bounded ones
    '^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$',
    '^[a-z]+(-[a-z]+)?-[a-z]+-[0-9]$',
    '^(s3://|http(s*)://).+',
    '^\\p{Lu}\\p{L}*$',
    '^[^\\s]+$',
    '^[\\d-z]+$',
    // Without `^`, where a failed start fails at its first character
    'abc\\d+',
    'v\\d+',
    'prefix_[a-zA-Z0-9]{32}',
    '[A-Z]{2}\\d{4}',
    '^a+|^b+',
    '',
  ])('accepts %s', (pattern) => {
    expect(hasAmbiguousSequence(pattern)).toBe(false);
  });

  it('scans a long pattern in linear time', () => {
    const started = performance.now();
    expect(hasAmbiguousSequence('(?:[\\s\\w]|x)'.repeat(10_000))).toBe(false);
    expect(hasAmbiguousSequence(`${'('.repeat(5000)}a${')'.repeat(5000)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

// The characters an escape or class can match, as code point ranges; wider
// than JavaScript's only where marked.
describe('pattern character sets', () => {
  it.each([
    ['\\n', [[0x0a, 0x0a]]],
    ['\\x41', [[0x41, 0x41]]],
    ['\\u0041', [[0x41, 0x41]]],
    ['\\u{1F600}', [[0x1_f6_00, 0x1_f6_00]]],
    ['\\uD83D\\uDE00', [[0x1_f6_00, 0x1_f6_00]]],
    ['\\.', [[0x2e, 0x2e]]],
    ['\\d', [[0x30, 0x39]]],
    // Wider: no RE2 equivalent, so never advertised anyway
    ['\\p{L}', ANY],
    ['\\k<name>', ANY],
    ['\\1', ANY],
    ['\\', ANY],
  ])('reads the escape %s', (source, chars) => {
    expect(readEscape(source, 0, false)).toEqual({ chars, end: source.length });
  });

  it('reads `\\cX` as any character', () => {
    expect(readEscape('\\cA', 0, false).chars).toBe(ANY);
  });

  it('reads `\\b` as zero width outside a class only', () => {
    expect(readEscape('\\b', 0, false).chars).toBeUndefined();
    expect(readEscape('\\B', 0, false).chars).toBeUndefined();
    expect(readEscape('\\b', 0, true).chars).toBe(ANY);
  });

  it.each([
    ['[a-c]', [[0x61, 0x63]]],
    ['[c-a]', [[0x61, 0x63]]],
    [
      '[ab-]',
      [
        [0x2d, 0x2d],
        [0x61, 0x62],
      ],
    ],
    [
      '[\\d-z]',
      [
        [0x2d, 0x2d],
        [0x30, 0x39],
        [0x7a, 0x7a],
      ],
    ],
    [
      '[a-\\d]',
      [
        [0x2d, 0x2d],
        [0x30, 0x39],
        [0x61, 0x61],
      ],
    ],
    ['[\\x41-\\u005A]', [[0x41, 0x5a]]],
    ['[😀]', [[0x1_f6_00, 0x1_f6_00]]],
    ['[^\\u0000-\\u{10FFFF}]', []],
    ['[^]', ANY],
    ['[]', []],
    ['[\\b]', ANY],
  ])('reads the class %s', (source, chars) => {
    expect(readClass(source, 0)).toEqual({ chars, end: source.length });
  });

  it('widens a class with many ranges to one range', () => {
    const many = `[${'acegikmoqsuwy'.split('').join('')}ACEGIKMOQSUWY]`;
    expect(readClass(many, 0).chars).toEqual([[0x41, 0x79]]);
  });

  it('stops at the end of an unterminated class', () => {
    expect(readClass('[ab', 0)).toEqual({ chars: [[0x61, 0x62]], end: 3 });
  });
});

const op = (schema: Record<string, unknown>): OperationRecord => ({
  method: 'get',
  path: '/things',
  tags: [],
  deprecated: false,
  parameters: [],
  responses: { '200': { content: { 'application/json': { schema } } } },
});

const unsafe = {
  type: 'object',
  properties: { code: { type: 'string', pattern: '^(a+)+$' }, id: { type: 'integer' } },
  required: ['id'],
};

type Wire = { properties: Record<string, Record<string, unknown>>; required?: string[] };
const dataOf = (outputSchema: Record<string, unknown> | undefined): Wire =>
  (outputSchema as { oneOf: [{ properties: { data: Wire } }] }).oneOf[0].properties.data;
const envelope = (data: unknown) => ({ status: 200, contentType: 'application/json', data });

// Issue #104: a pattern that is unsafe for a backtracking engine, or that RE2
// cannot run, loses only the `pattern` keyword.
describe('output schema with an unsafe response pattern (issue #104)', () => {
  it('keeps the output schema and moves the pattern into the description', () => {
    const result = explainOutputSchema(op(unsafe), '3.1');
    expect(result.withheld).toBeUndefined();
    const data = dataOf(result.outputSchema);
    expect(data.required).toEqual(['id']);
    expect(data.properties['id']).toMatchObject({ type: 'integer' });
    expect(data.properties['code']).toEqual({
      type: 'string',
      description: 'Pattern (not enforced): ^(a+)+$',
    });
  });

  it('appends the pattern to a description of the node', () => {
    const result = explainOutputSchema(
      op({ type: 'string', description: 'A code.', pattern: '^(?=x)\\w+$' }),
      '3.1',
    );
    expect(dataOf(result.outputSchema)).toEqual({
      type: 'string',
      description: 'A code. — Pattern (not enforced): ^(?=x)\\w+$',
    });
  });

  it('keeps the note under the description of a single-member allOf', () => {
    const result = explainOutputSchema(
      op({
        description: 'A code.',
        allOf: [{ type: 'string', pattern: '^(?=x)x$', minLength: 1, maxLength: 5 }],
      }),
      '3.1',
    );
    expect(dataOf(result.outputSchema)).toEqual({
      type: 'string',
      minLength: 1,
      maxLength: 5,
      description: 'A code. — Pattern (not enforced): ^(?=x)x$',
    });
  });

  it('keeps the note through nested single-member allOf wrappers', () => {
    const result = explainOutputSchema(
      op({
        description: 'Outer.',
        allOf: [{ allOf: [{ type: 'string', pattern: '^(?=x)x$' }] }],
      }),
      '3.1',
    );
    expect(dataOf(result.outputSchema)).toEqual({
      type: 'string',
      description: 'Outer. — Pattern (not enforced): ^(?=x)x$',
    });
  });

  it.each([
    [{ pattern: '^(?=x)x$' }, 'A code. — Pattern (not enforced): ^(?=x)x$'],
    [{ format: 'url' }, 'A code. — Format (not enforced): url'],
  ])('keeps the member description under an unannotated allOf (%o)', (keyword, description) => {
    const result = explainOutputSchema(
      op({ allOf: [{ allOf: [{ type: 'string', description: 'A code.', ...keyword }] }] }),
      '3.1',
    );
    expect(dataOf(result.outputSchema)).toEqual({ type: 'string', description });
  });

  it('keeps the tool and its description unchanged', () => {
    const { tools, omitted } = buildTools(
      [{ toolName: 'getThings', operation: { ...op(unsafe), summary: 'List things' } }],
      { reservedHeaders: SYSTEM_HEADERS, openapiVersion: '3.1' },
    );
    expect(omitted).toEqual([]);
    const tool = tools[0]!;
    expect(tool.outputSchemaWithheld).toBeUndefined();
    expect(tool.description).toBe('List things');
    const validate = compileEnvelopeValidator(tool.outputSchema) as EnvelopeValidator;
    expect(validate(envelope({ id: 1, code: 'not a match' }))).toBe(true);
    expect(validate(envelope({ code: 'aaa' }))).toBe(false);
  });

  it.each([
    // Lookaround and backreferences: RE2 has neither
    '^(?=.*\\d)\\w+$',
    '(?<!x)y',
    '^(a)\\1$',
    '^(?<c>a)\\k<c>$',
    // Valid JavaScript that RE2 refuses
    '^\\cA$',
    '^[\\b]$',
    '^\\p{Script=Greek}+$',
    // Valid RE2 that means something else: an empty class, a POSIX class
    '^[^][a]$',
    '^[][a]$',
    '^[[:alpha:][x]$',
    // Not a JavaScript `u` pattern, so the client's Ajv cannot compile it
    '(?i)abc',
    '\\Qa.b\\E',
    // Quantifiers side by side that can match the same characters
    '^a*a*a*a*a*a*b$',
    '\\d+\\d+\\d+\\d+\\d+x',
  ])('does not advertise %s', (pattern) => {
    expect(isEnforceablePattern(pattern)).toBe(false);
  });

  it.each([
    '^[a-z]+$',
    '^(\\d{1,3}\\.){3}\\d{1,3}$',
    '^\\p{Lu}\\p{L}*$',
    '^(?<year>\\d{4})-\\d{2}$',
    '^[\\u0041-\\u005A]+$',
    '^\\u{1F600}$',
    '^\\w+@\\w+\\.\\w+$',
    '^[a-z]+-[0-9]+$',
    '',
  ])('advertises %s', (pattern) => {
    expect(isEnforceablePattern(pattern)).toBe(true);
  });

  it('moves a pattern with quantifiers side by side into the description', () => {
    const result = explainOutputSchema(op({ type: 'string', pattern: '^a*a*a*b$' }), '3.1');
    expect(dataOf(result.outputSchema)).toEqual({
      type: 'string',
      description: 'Pattern (not enforced): ^a*a*a*b$',
    });
  });

  it('keeps a pattern with a control or bidi character, so the schema is withheld', () => {
    const result = explainOutputSchema(op({ type: 'string', pattern: '^(a+)+\u202E$' }), '3.1');
    expect(result.outputSchema).toBeUndefined();
    expect(result.withheld).toMatch(/control or bidirectional/u);
  });

  it('request mode keeps advertising an unsafe pattern', () => {
    const { tools } = buildTools(
      [
        {
          toolName: 'createThing',
          operation: {
            ...op({ type: 'object' }),
            method: 'post',
            requestBody: {
              required: true,
              content: { 'application/json': { schema: unsafe } },
            },
          },
        },
      ],
      { reservedHeaders: SYSTEM_HEADERS, openapiVersion: '3.1' },
    );
    const wire = tools[0]!.wireSchema as Wire;
    expect(wire.properties['code']).toEqual({
      type: 'string',
      pattern: '^(a+)+$',
    });
  });
});

// Issue #104: the server runs response patterns with RE2.
describe('response patterns on the server (issue #104)', () => {
  const validatorFor = (properties: Record<string, unknown>): EnvelopeValidator =>
    compileEnvelopeValidator({
      type: 'object',
      properties: { data: { type: 'object', properties } },
    }) as EnvelopeValidator;

  it('enforces a pattern', () => {
    const validate = validatorFor({ zip: { type: 'string', pattern: '^\\d{5}$' } });
    expect(validate(envelope({ zip: '12345' }))).toBe(true);
    expect(validate(envelope({ zip: '1234x' }))).toBe(false);
  });

  it('enforces two patterns of one schema each with its own source', () => {
    // Ajv caches a compiled pattern by its toString()
    const validate = validatorFor({
      digits: { type: 'string', pattern: '^\\d+$' },
      letters: { type: 'string', pattern: '^[a-z]+$' },
    });
    expect(validate(envelope({ digits: '42', letters: 'abc' }))).toBe(true);
    expect(validate(envelope({ digits: '42', letters: '42' }))).toBe(false);
    expect(validate(envelope({ digits: 'abc', letters: 'abc' }))).toBe(false);
  });

  it('translates unicode escapes', () => {
    const validate = validatorFor({
      upper: { type: 'string', pattern: '^[\\u0041-\\u005A]+$' },
      emoji: { type: 'string', pattern: '^\\u{1F600}\\uD83D\\uDE00$' },
    });
    expect(validate(envelope({ upper: 'ABC', emoji: '\u{1F600}\u{1F600}' }))).toBe(true);
    expect(validate(envelope({ upper: 'abc' }))).toBe(false);
    expect(validate(envelope({ emoji: '\u{1F600}' }))).toBe(false);
  });

  // The client checks structured content against the advertised schema with
  // JavaScript's engine, so the server must accept exactly the same values.
  it.each([
    ['^.*$', ['a\rb', 'a\u2028b', 'a\u2029b', 'a\nb', 'ab']],
    ['^a.b$', ['a\rb', 'axb', 'a\u{1F600}b']],
    ['^\\S+$', ['a\u00A0b', 'a\u3000b', 'a\vb', 'ab']],
    ['^\\s$', ['\v', '\u00A0', '\uFEFF', '\u2028', ' ', 'a']],
    ['^[\\s,]+$', ['\v,', '\u00A0', 'a']],
    ['^[.]+$', ['..', 'a']],
  ])('accepts what JavaScript accepts for %s', (pattern, values) => {
    const validate = validatorFor({ code: { type: 'string', pattern } });
    for (const value of values) {
      expect([value, validate(envelope({ code: value }))]).toEqual([
        value,
        new RegExp(pattern, 'u').test(value),
      ]);
    }
  });

  it('agrees with JavaScript on every BMP code point for \\s and \\S in and outside a class', () => {
    for (const pattern of [
      '^\\s$',
      '^\\S$',
      '^[\\S]$',
      '^[^\\S]$',
      '^[\\s\\S]$',
      '^[a\\S]$',
      '^[^\\S\\n]$',
    ]) {
      const re2 = compileRe2Pattern(pattern) as NonNullable<ReturnType<typeof compileRe2Pattern>>;
      const js = new RegExp(pattern, 'u');
      const differing: number[] = [];
      for (let code = 0; code <= 0xff_ff; code += 1) {
        if (code < 0xd8_00 || code > 0xdf_ff) {
          const value = String.fromCodePoint(code);
          if (re2.test(value) !== js.test(value)) {
            differing.push(code);
          }
        }
      }
      for (const code of [0x1_00_00, 0x1_f6_00, 0x10_ff_ff]) {
        const value = String.fromCodePoint(code);
        if (re2.test(value) !== js.test(value)) {
          differing.push(code);
        }
      }
      expect([pattern, differing]).toEqual([pattern, []]);
    }
  });

  it('matches a catastrophic pattern in linear time', () => {
    const validate = validatorFor({ code: { type: 'string', pattern: '^(a+)+$' } });
    const long = envelope({ code: `${'a'.repeat(100_000)}!` });
    const started = performance.now();
    expect(validate(long)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(validate(envelope({ code: 'aaaa' }))).toBe(true);
  });

  it('refuses at compile a pattern RE2 cannot run', () => {
    expect(() => validatorFor({ code: { type: 'string', pattern: '^(?=a)a$' } })).toThrow(
      /RE2 cannot run/u,
    );
  });
});

describe('output schema with an ordinary response pattern', () => {
  it('an ordinary pattern keeps its output schema, with no note', () => {
    const { tools } = buildTools(
      [
        {
          toolName: 'getThings',
          operation: op({ type: 'string', pattern: '^(\\d{1,3}\\.){3}\\d{1,3}$' }),
        },
      ],
      { reservedHeaders: SYSTEM_HEADERS, openapiVersion: '3.1' },
    );
    const tool = tools[0]!;
    expect(tool.outputSchema).toBeDefined();
    expect(tool.outputSchemaWithheld).toBeUndefined();
    expect(tool.description).toBe('');
    // The accepted pattern is enforced by the response validator.
    const validate = compileEnvelopeValidator(tool.outputSchema) as EnvelopeValidator;
    expect(validate(envelope('10.0.0.1'))).toBe(true);
    expect(validate(envelope('nope'))).toBe(false);
  });

  it('other omissions (no JSON success) stay silent', () => {
    expect(
      explainOutputSchema({ ...op(unsafe), responses: { '204': { description: 'none' } } }, '3.1'),
    ).toEqual({});
  });
});

// The client's Ajv checks `format: url` with the ajv-formats regex, which
// backtracks quadratically on values the server accepts.
describe('response format url', () => {
  const urlSchema = {
    type: 'object',
    properties: {
      link: { type: 'string', format: 'url' },
      at: { type: 'string', format: 'date-time' },
    },
  };

  it('is not advertised and is named in the description', () => {
    const result = explainOutputSchema(op(urlSchema), '3.1');
    const data = dataOf(result.outputSchema);
    expect(data.properties['link']).toEqual({
      type: 'string',
      description: 'Format (not enforced): url',
    });
    // Other formats stay
    expect(data.properties['at']).toEqual({ type: 'string', format: 'date-time' });
    expect(JSON.stringify(result.outputSchema)).not.toContain('"url"');
  });

  it('joins a pattern note and keeps the note under a single-member allOf', () => {
    const result = explainOutputSchema(
      op({
        description: 'A link.',
        allOf: [{ type: 'string', format: 'url', pattern: '^(?=h)\\S+$' }],
      }),
      '3.1',
    );
    expect(dataOf(result.outputSchema)).toEqual({
      type: 'string',
      description: 'A link. — Pattern (not enforced): ^(?=h)\\S+$ — Format (not enforced): url',
    });
  });

  it('leaves the value unchecked on the server, the rest of the schema enforced', () => {
    const { tools } = buildTools([{ toolName: 'getThings', operation: op(urlSchema) }], {
      reservedHeaders: SYSTEM_HEADERS,
      openapiVersion: '3.1',
    });
    const validate = compileEnvelopeValidator(tools[0]!.outputSchema) as EnvelopeValidator;
    const long = `http://x.example.test/${':'.repeat(32_000)}`;
    expect(validate(envelope({ link: long }))).toBe(true);
    expect(validate(envelope({ link: 'not a url' }))).toBe(true);
    expect(validate(envelope({ link: 42 }))).toBe(false);
    expect(validate(envelope({ at: 'yesterday' }))).toBe(false);
  });

  it('request mode keeps advertising it', () => {
    const { tools } = buildTools(
      [
        {
          toolName: 'createThing',
          operation: {
            ...op({ type: 'object' }),
            method: 'post',
            requestBody: { required: true, content: { 'application/json': { schema: urlSchema } } },
          },
        },
      ],
      { reservedHeaders: SYSTEM_HEADERS, openapiVersion: '3.1' },
    );
    const wire = tools[0]!.wireSchema as Wire;
    expect(wire.properties['link']).toEqual({ type: 'string', format: 'url' });
  });
});

// Whether this Node's JavaScript engine parses inline modifier groups (24+)
const modifiersParse = ((): boolean => {
  try {
    // oxlint-disable-next-line prefer-regex-literals -- a literal with a modifier group is a syntax error on Node 22
    return new RegExp('(?s:a)', 'u') instanceof RegExp;
  } catch {
    return false;
  }
})();

// JavaScript (`u` flag) and RE2 case-fold an inline `(?i:...)` group
// differently, so no pattern that turns `i` on inline is enforced
describe('response patterns with an inline ignore-case group', () => {
  it.skipIf(!modifiersParse)('differ between the two engines', () => {
    // oxlint-disable-next-line prefer-regex-literals -- a literal with a modifier group is a syntax error on Node 22, before skipIf runs
    const js = (pattern: string, value: string): boolean => new RegExp(pattern, 'u').test(value);
    const re2 = (pattern: string, value: string): boolean | undefined =>
      compileRe2Pattern(pattern)?.matches(value);
    // Which of them differ depends on the V8 version; at least one always does
    const cases = [
      [String.raw`^(?i:ſ\b)$`, 'ſ'],
      [String.raw`^(?i:\P{Lu})$`, 'a'],
      [String.raw`^(?i:\u212a)$`, 'k'],
      ['^(?i:ẞ)$', 'ß'],
    ] as const;
    expect(cases.some(([pattern, value]) => js(pattern, value) !== re2(pattern, value))).toBe(true);
  });

  it.each([
    String.raw`^(?i:ſ\b)$`,
    String.raw`(?mi:x)\B`,
    String.raw`^(?i:\P{Lu})$`,
    String.raw`^(?i:\u212a)$`,
    '^(?i:abc)$',
    String.raw`^(?i:a)\\b$`,
  ])('does not enforce %s', (pattern) => {
    expect(isEnforceablePattern(pattern)).toBe(false);
  });

  it.each([
    [String.raw`\bword\b`, true],
    // `(?i:` inside a class and after an escaped backslash is a literal
    [String.raw`[(?i:]\b`, true],
    [String.raw`\\(?i`, false],
  ])('keeps %s: %s', (pattern, kept) => {
    expect(isEnforceablePattern(pattern)).toBe(kept);
  });
});

// RE2 treats `(?s:.)` and `(?m:$)` differently from JavaScript, and the
// quantifier checks do not model modifier groups: none is enforced.
describe('response patterns with an inline modifier group', () => {
  it.skipIf(!modifiersParse)('differ between the two engines', () => {
    // oxlint-disable-next-line prefer-regex-literals -- a literal with a modifier group is a syntax error on Node 22, before skipIf runs
    const js = (pattern: string, value: string): boolean => new RegExp(pattern, 'u').test(value);
    const re2 = (pattern: string, value: string): boolean => {
      const compiled = compileRe2Pattern(pattern);
      expect(compiled).toBeDefined();
      return (compiled as NonNullable<typeof compiled>).matches(value);
    };
    expect(js('^(?s:.)$', '\n')).not.toBe(re2('^(?s:.)$', '\n'));
    expect(js(String.raw`^a(?m:$)\r$`, 'a\r')).not.toBe(re2(String.raw`^a(?m:$)\r$`, 'a\r'));
  });

  it.each([
    '^(?s:a*)(?s:a*)(?s:a*)(?s:a*)b$',
    '^a*(?m:)a*(?m:)a*(?m:)a*b$',
    '^a*(?-m:)a*(?-m:)a*b$',
    '^(?m:a+)(?m:a+)b$',
    '^(?s:.)$',
    String.raw`^(?m:^a$)$`,
    String.raw`^(?s-i:x)\b`,
    '^(?m:[a-z]+)-[0-9]+$',
  ])('does not enforce %s', (pattern) => {
    expect(isEnforceablePattern(pattern)).toBe(false);
  });

  it('moves the pattern into the description', () => {
    const pattern = '^(?s:a*)(?s:a*)b$';
    const result = explainOutputSchema(op({ type: 'string', pattern }), '3.1');
    expect(dataOf(result.outputSchema)).toEqual({
      type: 'string',
      description: `Pattern (not enforced): ${pattern}`,
    });
  });

  it.each(['^(?:a|b)+$', '^(?<id>[a-z]+)-(?:[0-9]+)$', '[(?m:]x', String.raw`^\(?m:\)$`])(
    'still enforces %s',
    (pattern) => {
      expect(isEnforceablePattern(pattern)).toBe(true);
    },
  );
});
