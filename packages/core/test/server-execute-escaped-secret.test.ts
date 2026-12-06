import { describe, expect, it } from 'vitest';
import { BOUNDARY_WITHHELD_SUCCESS_TEXT } from '../src/server/withheld.ts';
import { envelopeHasSecret } from '../src/server/execute/response.ts';
import { compileEnvelopeValidator, createRedactor, mapResponse } from '../src/index.ts';
import type { MapResponseOptions, Redactor, ToolCallOutcome } from '../src/index.ts';

// A secret an upstream echoes in another spelling than its own: escaped as
// JSON or as markup entities inside a JSON string or a header, or as a JSON
// number too long for a double. Every path that returns upstream data must
// withhold it, and must still return ordinary data that only looks alike.

const SECRET = 'dummy&pass<word>123';
const ENTITIES = 'dummy&amp;pass&lt;word&gt;123';
const U_ESCAPES = String.raw`dummy\u0026pass\u003cword\u003e123`;
// Long digit-only secrets: a JSON number echoing one parses to a rounded double
const PIN_20 = '98765432109876543211';
const PIN_22 = '9876543210987654321123';

const anyDataSchema = (): Record<string, unknown> => ({
  type: 'object',
  oneOf: [
    {
      type: 'object',
      properties: {
        status: { const: 200 },
        contentType: { const: 'application/json' },
        data: {},
      },
      required: ['status', 'contentType', 'data'],
    },
  ],
});

type Path = 'structured' | 'structured _fields' | 'no-schema _fields' | 'text';

const map = (
  path: Path,
  body: string,
  secrets: readonly string[],
  extra: Partial<MapResponseOptions> = {},
): ToolCallOutcome => {
  const outputSchema = anyDataSchema();
  const schema = path.startsWith('structured')
    ? { outputSchema, validator: compileEnvelopeValidator(outputSchema) }
    : { outputSchema: undefined, validator: undefined };
  return mapResponse({
    outcome: {
      kind: 'response',
      status: 200,
      contentType: 'application/json',
      bodyBytes: new TextEncoder().encode(body),
      headers: {},
      url: 'https://api.example.test/',
    },
    ...schema,
    ...(path.endsWith('_fields') ? { fields: ['/note', '/pin'] } : {}),
    redactor: createRedactor(secrets),
    maxTextBytes: 4096,
    ...extra,
  });
};

const ALL_PATHS: Path[] = ['structured', 'structured _fields', 'no-schema _fields', 'text'];

// The text of a withheld result, '' for anything else
const withheld = (outcome: ToolCallOutcome): string =>
  outcome.isError && outcome.structuredContent === undefined && outcome.content.length === 1
    ? (outcome.content[0]?.text ?? '')
    : '';

// The text a JSON string holds for `text`, escaped once more, twice
const escapeTwice = (text: string): string =>
  JSON.stringify(JSON.stringify(text).slice(1, -1)).slice(1, -1);

describe('mapResponse — a secret echoed escaped in a JSON string', () => {
  const bodies: [string, string][] = [
    ['as markup entities', JSON.stringify({ note: `<p>key ${ENTITIES}</p>` })],
    ['as JSON escapes', `{"note":"key ${U_ESCAPES}"}`],
    // JSON in a JSON string: the escapes are themselves escaped once more
    ['as JSON escapes inside a JSON string', JSON.stringify({ note: `{"key":"${U_ESCAPES}"}` })],
    ['as entities written with JSON escapes', `{"note":"${ENTITIES.replaceAll('&', '\\u0026')}"}`],
    ['in a key', JSON.stringify({ note: { [`key ${ENTITIES}`]: 1 } })],
    // Three levels of JSON escapes in the parsed string, the most a string
    // is decoded: the raw body has four, since parsing removes one
    ['as JSON escapes three levels deep', JSON.stringify({ note: escapeTwice(U_ESCAPES) })],
  ];

  it.each(ALL_PATHS.flatMap((path) => bodies.map(([label, body]) => [label, path, body])))(
    'withholds it %s on the %s path',
    (_label, path, body) => {
      expect(withheld(map(path as Path, body, [SECRET]))).toBe(BOUNDARY_WITHHELD_SUCCESS_TEXT);
    },
  );

  it('reduces an error body to its status when it holds the secret three levels deep', () => {
    const body = JSON.stringify({ note: escapeTwice(U_ESCAPES) });
    const outcome = map('text', body, [SECRET], {
      outcome: {
        kind: 'response',
        status: 500,
        contentType: 'application/json',
        bodyBytes: new TextEncoder().encode(body),
        headers: {},
        url: 'https://api.example.test/',
      },
    });
    expect(outcome.content[0]?.text).toBe('upstream request failed with status 500');
  });

  it.each(ALL_PATHS)('returns ordinary escaped data on the %s path', (path) => {
    const body = JSON.stringify({ note: String.raw`a &amp; b &lt;i&gt; {"k":"\u0026"}` });
    expect(map(path, body, [SECRET]).isError).toBe(false);
  });
});

describe('mapResponse — a secret scan that throws on a decoded form', () => {
  // Fails closed: a decoded form that cannot be scanned counts as a secret.
  // The stub throws only on a form without a backslash, which the raw body
  // and its parsed value here never are.
  const throwing: Redactor = {
    redactString: (value) => value,
    redactJson: (value) => value,
    scanForSecret: (value) => {
      if (typeof value === 'string' && !value.includes('\\')) {
        throw new Error('the scan failed');
      }
      return false;
    },
  };
  // The note holds a backslash once parsed, so the parsed value decodes too
  const body = String.raw`{"note":"a\\nb"}`;

  it.each(['text', 'no-schema _fields'] as const)('withholds the result on the %s path', (path) => {
    expect(withheld(map(path, body, [], { redactor: throwing }))).toBe(
      BOUNDARY_WITHHELD_SUCCESS_TEXT,
    );
  });
});

describe('envelopeHasSecret — a field next to data', () => {
  it.each([ENTITIES, U_ESCAPES])('finds the secret as %s', (note) => {
    const envelope = { status: 200, contentType: 'application/json', data: {}, note };
    expect(envelopeHasSecret(createRedactor([SECRET]), '{}', envelope)).toBe(true);
  });
});

describe('mapResponse — a secret echoed escaped in a forwarded header', () => {
  const withHeaders = (path: Path, headers: Record<string, string>): ToolCallOutcome =>
    map(path, '', [SECRET], {
      baseUrl: 'https://api.example.test',
      outcome: {
        kind: 'response',
        status: 200,
        contentType: 'application/json',
        bodyBytes: new TextEncoder().encode('{"note":"ok"}'),
        headers,
        url: 'https://api.example.test/',
      },
    });

  it.each(['structured', 'text'] as const)('drops the header on the %s path', (path) => {
    const outcome = withHeaders(path, {
      'x-ratelimit-entity': ENTITIES,
      'x-ratelimit-uesc': U_ESCAPES,
      'x-ratelimit-remaining': '7',
    });
    expect(outcome.isError).toBe(false);
    const text = JSON.stringify(outcome);
    expect(text).not.toContain('dummy');
    expect(text).toContain('x-ratelimit-remaining');
  });
});

describe('mapResponse — a long numeric secret echoed as a JSON number', () => {
  const echoes = [PIN_20, PIN_22].flatMap((pin) =>
    [
      `{"pin":${pin},"note":"x\\"y"}`,
      `{"pin":${pin},"note":"xy"}`,
      `{"pin":${pin.slice(0, 1)}.${pin.slice(1)}e${pin.length - 1}}`,
    ].flatMap((body) => ALL_PATHS.map((path) => [pin, body, path])),
  );

  it.each(echoes)('withholds %s in %s on the %s path', (pin, body, path) => {
    expect(withheld(map(path as Path, body, [pin]))).toBe(BOUNDARY_WITHHELD_SUCCESS_TEXT);
  });

  it('withholds a secret inside a longer number token on the full-body path', () => {
    const outcome = map('structured', `{"pin":12${PIN_20},"note":"x\\"y"}`, [PIN_20]);
    expect(withheld(outcome)).toBe(BOUNDARY_WITHHELD_SUCCESS_TEXT);
  });

  it.each(ALL_PATHS)('returns other long numbers on the %s path', (path) => {
    // Neighbours of the secret's double, and a long number of its own
    const body = '{"pin":98765432109876560000,"note":"x\\"y","big":12345678901234567890}';
    expect(map(path, body, [PIN_20]).isError).toBe(false);
  });
});

describe('mapResponse — a long numeric secret echoed as a plain number spelled otherwise', () => {
  // Numbers without an exponent or escape that parse to the secret's value:
  // the double a serializer writes, another spelling of it, the value
  // without the secret's leading zeros, and a decimal that rounds to it.
  // The text and `_fields` paths compare by value anyway; they are controls.
  it.each(
    [
      [PIN_20, '98765432109876540000'],
      [PIN_20, '98765432109876543212'],
      ['0123456789012345', '123456789012345'],
      ['1000000000000000', '999999999999999.99'],
    ].flatMap(([pin, echo]) => ALL_PATHS.map((path) => [pin, echo, path])),
  )('withholds %s echoed as %s on the %s path', (pin, echo, path) => {
    expect(withheld(map(path as Path, `{"pin":${echo},"note":"xy"}`, [pin as string]))).toBe(
      BOUNDARY_WITHHELD_SUCCESS_TEXT,
    );
  });
});

// One response with its own status, media type and body
const respond = (
  status: number,
  contentType: string,
  body: string,
): Partial<MapResponseOptions> => ({
  outcome: {
    kind: 'response',
    status,
    contentType,
    bodyBytes: new TextEncoder().encode(body),
    headers: {},
    url: 'https://api.example.test/',
  },
});

describe('mapResponse — an error excerpt that cleaning or reading the HTML turns into an escape', () => {
  const KEY = 'sk_live_ABCDEF123456';
  const TAIL = KEY.slice(1);
  // Each body is one escape step away from the secret only once the excerpt
  // is built: sanitizing deletes the invisible or control character, and
  // reading an HTML page decodes its entities once more
  it.each([
    ['text/plain', `bad key &#115;\u200B${TAIL}`],
    ['application/json', `bad key \\u0073\u0007${TAIL}`],
    ['text/html', `<p>bad key &amp;#115;${TAIL}</p>`],
    ['text/html', `<p>bad key &#92;u0073${TAIL}</p>`],
  ])('reduces a %s error to its status: %j', (type, body) => {
    const outcome = map('text', '', [KEY], respond(500, type, body));
    expect(outcome.content[0]?.text).toBe('upstream request failed with status 500');
  });

  it('keeps an ordinary excerpt with an escape in it', () => {
    const outcome = map('text', '', [KEY], respond(500, 'text/html', '<p>a &amp;#38; b</p>'));
    expect(outcome.content[0]?.text).toBe('upstream request failed with status 500: a &#38; b');
  });
});

describe('mapResponse — a secret in the media type an error quotes', () => {
  const KEY = 'sk_live_ABCDEF123456';
  const types = [
    String.raw`application/\u0073k_live_\u0041\u0042\u0043\u0044\u0045\u0046123456`,
    // Lowercasing would hide the literal echo of a mixed-case secret
    `application/${KEY}`,
    // A C1 control the cleaning deletes, inside the secret
    `application/sk_\u0085live_ABCDEF123456`,
  ];

  it('leaves out a lowercase secret the upstream sent in upper case', () => {
    const lower = 'sk_live_abcdef123456';
    const type = `application/${lower.toUpperCase()}`;
    const text = map('text', '', [lower], respond(200, type, 'x')).content[0]?.text ?? '';
    expect(text).toBe('upstream response for status 200 used an unsupported media type (withheld)');
  });

  it.each(types)('leaves out %j on the no-schema path', (type) => {
    const text = map('text', '', [KEY], respond(200, type, 'x')).content[0]?.text ?? '';
    expect(text).toBe('upstream response for status 200 used an unsupported media type (withheld)');
  });

  it.each(types)('leaves out %j on the unmatched-branch path', (type) => {
    const text = map('structured', '', [KEY], respond(200, type, 'x')).content[0]?.text ?? '';
    expect(text).toBe(
      'upstream response for status 200 did not match a declared output branch (media type (withheld))',
    );
  });

  it('still quotes an ordinary media type', () => {
    const text = map('text', '', [KEY], respond(200, 'Application/PDF', 'x')).content[0]?.text;
    expect(text).toBe(
      'upstream response for status 200 used an unsupported media type "application/pdf"',
    );
  });
});
