import { describe, expect, it } from 'vitest';
import { OpenapiMcpError, parseSpecText } from '../src/index.ts';

describe('parseSpecText — JSON', () => {
  it('parses a JSON object', () => {
    expect(parseSpecText('{"openapi":"3.1.0"}')).toEqual({ openapi: '3.1.0' });
  });

  it('parses JSON with a UTF-8 BOM', () => {
    expect(parseSpecText('\uFEFF{"a":1}')).toEqual({ a: 1 });
  });

  it('parses JSON with leading whitespace', () => {
    expect(parseSpecText('  \n {"a":1}')).toEqual({ a: 1 });
  });

  it('falls back to YAML for flow-style YAML that is invalid JSON', () => {
    expect(parseSpecText('{a: 1}')).toEqual({ a: 1 });
  });

  it('reports both messages when JSON-looking content is neither valid JSON nor YAML', () => {
    try {
      parseSpecText('{"a": 1,,}');
      expect.unreachable('expected a validation error');
    } catch (error) {
      expect((error as OpenapiMcpError).code).toBe('validation');
      expect((error as OpenapiMcpError).message).toContain('JSON');
      expect((error as OpenapiMcpError).message).toContain('YAML');
    }
  });
});

describe('parseSpecText — YAML', () => {
  it('parses a YAML document', () => {
    expect(parseSpecText('openapi: 3.1.0\ninfo:\n  title: T\n')).toEqual({
      openapi: '3.1.0',
      info: { title: 'T' },
    });
  });

  it('resolves a small number of anchors and aliases', () => {
    expect(parseSpecText('a: &x [1, 2]\nb: *x\n')).toEqual({ a: [1, 2], b: [1, 2] });
  });

  it('rejects an alias bomb via the alias budget', () => {
    const aliases = Array.from({ length: 2000 }, () => '*a').join(', ');
    const bomb = `a: &a [1, 2]\nb: [${aliases}]\n`;
    try {
      parseSpecText(bomb);
      expect.unreachable('expected a validation error');
    } catch (error) {
      expect((error as OpenapiMcpError).code).toBe('validation');
      expect((error as OpenapiMcpError).message).toContain('alias');
    }
  });

  it('rejects duplicate mapping keys', () => {
    expect(() => parseSpecText('a: 1\na: 2\n')).toThrow(/unique/iu);
  });

  it('rejects duplicate keys in flow mappings and nested mappings, with the position', () => {
    expect(() => parseSpecText('{a: 1, a: 2}')).toThrow(/neither valid JSON .*unique/su);
    expect(() => parseSpecText('paths:\n  /pets: {}\n  /pets: {}\n')).toThrow(
      /Map keys must be unique at line 3, column 3/u,
    );
  });

  it('rejects keys that become the same property, such as 200 and "200"', () => {
    expect(() => parseSpecText('responses:\n  200: a\n  "200": b\n')).toThrow(/unique/u);
    expect(() => parseSpecText('~: a\n"": b\n')).toThrow(/unique/u);
  });

  it('rejects mapping keys that are not scalars', () => {
    expect(() => parseSpecText('? [a]\n: 1\n')).toThrow(/keys must be scalars/u);
    expect(() => parseSpecText('&k a: 1\n*k : 2\n')).toThrow(/keys must be scalars/u);
  });

  it('names the key error by code and position only when the source is left out', () => {
    const noSource = { withSource: false };
    expect(() => parseSpecText('paths:\n  /pets: {}\n  /pets: {}\n', noSource)).toThrow(
      /^spec is not valid YAML: DUPLICATE_KEY at line 3, column 3$/u,
    );
    expect(() => parseSpecText('{a: 1, a: 2}', noSource)).toThrow(
      /^spec is neither valid JSON nor valid YAML \(DUPLICATE_KEY at line 1, column 8\)$/u,
    );
    expect(() => parseSpecText('? [secret-value]\n: 1\n', noSource)).toThrow(
      /^spec is not valid YAML: NON_STRING_KEY at line 1, column 3$/u,
    );
  });

  it('rejects the YAML 1.1 tags as unresolved, and keeps a plain << as a key', () => {
    for (const tag of ['!!omap []', '!!set {}', '!!pairs []', '!!binary ""', '!!timestamp ""']) {
      expect(() => parseSpecText(`x: ${tag}\n`)).toThrow(/Unresolved tag/u);
    }
    expect(() => parseSpecText('x:\n  !!merge <<: {a: 1}\n')).toThrow(/Unresolved tag/u);
    expect(parseSpecText('x:\n  <<: {a: 1}\n')).toEqual({ x: { '<<': { a: 1 } } });
  });

  it('checks a mapping with many keys in linear time', { timeout: 60_000 }, () => {
    const keys = Array.from({ length: 40_000 }, (_, index) => `  k${index}: 0\n`).join('');
    const started = performance.now();
    const parsed = parseSpecText(`openapi: 3.1.0\nx-big:\n${keys}`);
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(Object.keys(parsed['x-big'] as object)).toHaveLength(40_000);
    expect(() => parseSpecText(`x-big:\n${keys}  k0: 1\n`)).toThrow(/unique/u);
  });

  it('rejects unresolved tags fail-closed', () => {
    expect(() => parseSpecText('a: !!js/function "x"\n')).toThrow(OpenapiMcpError);
  });

  it('rejects multi-document streams', () => {
    expect(() => parseSpecText('a: 1\n---\nb: 2\n')).toThrow(OpenapiMcpError);
  });

  it('rejects invalid YAML with the parser message', () => {
    expect(() => parseSpecText('a: [unclosed\n')).toThrow(/YAML/u);
  });
});

describe('parseSpecText — structure budgets', () => {
  it('rejects nesting beyond the parse-depth budget', () => {
    const deep = `${'['.repeat(200)}1${']'.repeat(200)}`;
    // Array root would also be rejected, but depth fails first
    expect(() => parseSpecText(deep)).toThrow(/depth/u);
  });

  it('rejects extreme nesting via the iterative depth walker (V8 JSON.parse no longer recurses)', () => {
    const extreme = `${'['.repeat(100_000)}1${']'.repeat(100_000)}`;
    try {
      parseSpecText(extreme);
      expect.unreachable('expected a validation error');
    } catch (error) {
      expect((error as OpenapiMcpError).code).toBe('validation');
      expect((error as OpenapiMcpError).message).toContain('deep');
    }
  });

  it('accepts nesting inside the budget', () => {
    const nested = { a: { b: { c: { d: 1 } } } };
    expect(parseSpecText(JSON.stringify(nested))).toEqual(nested);
  });

  it.each(['[1, 2]', '"scalar"', '42', 'true'])('rejects non-object root %s', (raw) => {
    expect(() => parseSpecText(raw)).toThrow(/object/u);
  });

  it('rejects an empty document', () => {
    expect(() => parseSpecText('   \n')).toThrow(/empty/u);
  });
});
