import type { PinnedErrorReason, PinnedOutcome } from '../../http/pinned-dispatcher.ts';
import {
  project,
  PROJECTION_HINT_STRUCTURED,
  PROJECTION_HINT_TEXT,
  PROJECTION_TOO_LARGE,
} from '../../toolgen/projection.ts';
import type { Redactor } from '../../redact.ts';
import {
  DISPLAY_TEXT_MAX,
  sanitizeSpecText,
  TRUNCATION_MARKER,
  truncateText,
} from '../../spec/sanitize.ts';
import {
  decorateTextOutcome,
  forwardableHeaders,
  pageHinter,
  upstreamRetryAfterMs,
} from './forwarded-headers.ts';
import type { PageHint, PageInput } from './forwarded-headers.ts';
import {
  decodedForms,
  MAX_BODY_JSON_DECODES,
  someDecodedForm,
  isJsonEssence,
  isTextEssence,
  mediaEssence,
  parseSequence,
  readableErrorText,
  sequenceKind,
} from './response-media.ts';
import { markSecretScanned, structuredOutcome, textOutcome } from '../result.ts';
import type { ToolCallOutcome } from '../result.ts';
import { markRetryWarned, markSuccessClaim, withheldSuccess } from '../withheld.ts';
import type { EnvelopeValidator } from './envelope-validators.ts';
import { describeMismatch, mismatchOf, withMismatch } from './mismatch.ts';
import type { MismatchCategory, SchemaMismatch } from './mismatch.ts';

// The executor reads the reason a response was refused (issue #24)
export { mismatchOf } from './mismatch.ts';

// The executor is the SOLE enforcer of {status,contentType,data} envelope
// conformance — the low-level SDK Server performs no per-tool outputSchema
// validation at all, so a bug here that emits nonconforming structuredContent
// would reach the client unchecked. mapResponse turns a PinnedOutcome into
// the MCP envelope, validated with ajv, or a redacted isError — never
// forwarding a raw upstream body, a raw ajv error, or a secret.

export type MapResponseOptions = {
  outcome: PinnedOutcome;
  // Undefined => no outputSchema => the plain-text/JSON-as-text path.
  validator: EnvelopeValidator | undefined;
  // For reading each oneOf branch's declared status/contentType consts.
  outputSchema: Record<string, unknown> | undefined;
  redactor: Redactor;
  // Named on a 401/403 (an actionable hint, never the credential itself).
  envVarHint?: string;
  // Or the --header-file path (#125), named instead
  credentialFile?: string;
  // Text display cap for the no-outputSchema success path, in bytes.
  maxTextBytes: number;
  // The configured API base URL. When given, allowlisted upstream response
  // headers are forwarded into the result (see forwarded-headers.ts), with
  // `Location` kept only when same-origin with it.
  baseUrl?: string;
  // Clock for an HTTP-date Retry-After; Date.now by default.
  now?: () => number;
  // Set (to the CLI flag name) when this tool's outputSchema exists only
  // because the operator assumed `default` documents errors
  // (kaisers-io/openapi-mcp-archive#72): an undocumented 2xx then names that
  // assumption, so the operator can tell a spec gap from a server bug.
  undeclaredSuccessHint?: string;
  // For a paginated tool: computes the `pagination` hint for a successful
  // response from its parsed Link header and (structured path only) its
  // parsed data. The hint is secret-checked here before it is used.
  paginate?: (input: PageInput) => PageHint;
  // The call's validated `_fields` JSON Pointers (toolgen/projection.ts).
  fields?: readonly string[];
  // The tool accepts `_fields`: a truncated result then says so.
  projectable?: boolean;
  // GET, HEAD or QUERY: only then may a hint suggest calling again.
  safeMethod?: boolean;
  // `--log json`: say why a response was refused, for the call log only
  // (issue #24). Off, nothing is computed.
  diagnose?: boolean;
};

// Fixed, reason-keyed text — never the PinnedOutcome's own `detail` string,
// which can embed a hostname or an underlying network-library message never
// meant for a tool-call response.
const PINNED_ERROR_TEXT: Record<PinnedErrorReason, string> = {
  timeout: 'the upstream request timed out',
  cancelled: 'the request was cancelled',
  egress: 'the request target is not allowed by the egress policy',
  'too-large': 'the upstream response exceeded the maximum response size',
  'redirect-loop': 'the upstream request followed too many redirects',
  'redirect-write-method':
    'the upstream server redirected a request other than GET or HEAD, which is not followed',
  'redirect-invalid': 'the upstream server sent an invalid redirect',
  network: 'the request to the upstream server failed',
  // Issue #40. Nothing was sent: the arguments make the URL another operation
  'route-refused':
    "the request was not sent: with these arguments its URL is not this tool's own operation of the API",
  // Issue #41: the URL is this tool's own operation, but also matches one
  // this server does not expose; the operator sees which at startup
  'route-overlap':
    'the request was not sent: its URL also matches an operation this server does not expose; see the server startup diagnostics',
  // The upstream answered with a redirect, so the original request reached it
  'redirect-refused':
    'the upstream server redirected to a URL that is not an operation this server exposes, which is not followed; the original request reached the upstream and may have been applied, so do not retry it blindly',
  'redirect-offsite':
    'the upstream server redirected outside the API base URL (another host, another path, or the base path spelled differently from the configured base URL, for example in letter case), which is not followed unless the server runs with --allow-offsite-redirects; the original request reached the upstream and may have been applied, so do not retry it blindly',
};

// These texts already warn against a blind retry (issue #25)
const WARNED_REASONS: ReadonlySet<PinnedErrorReason> = new Set([
  'redirect-refused',
  'redirect-offsite',
]);

const mapPinnedError = (reason: PinnedErrorReason): ToolCallOutcome => {
  const outcome = textOutcome(`tool execution failed: ${PINNED_ERROR_TEXT[reason]}`, true);
  return WARNED_REASONS.has(reason) ? markRetryWarned(outcome) : outcome;
};

// `JSON.parse` throws on malformed JSON; every call site below treats a
// parse failure as its own fail-closed branch rather than letting the throw
// escape, so this shares one pure attempt-wrapper (same try/catch, just
// named) instead of repeating it three times.
const tryParseJson = (text: string): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
};

const decodeUtf8 = (bytes: Uint8Array): { ok: string } | { error: true } => {
  try {
    return { ok: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { error: true };
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

type OutputBranch = {
  status: number;
  contentType: string;
  // Its position in the envelope's oneOf
  index: number;
};

// Reads the `oneOf` branches straight off the generated outputSchema shape
// (toolgen/output-schema.ts: `{type:'object', oneOf:[{properties:{status:
// {const}, contentType:{const}, data}}]}`).
const branchesOf = (outputSchema: Record<string, unknown>): readonly OutputBranch[] => {
  const { oneOf } = outputSchema;
  if (!Array.isArray(oneOf)) {
    return [];
  }
  return oneOf.flatMap((branch: unknown, index): OutputBranch[] => {
    if (!isRecord(branch) || !isRecord(branch['properties'])) {
      return [];
    }
    const { properties } = branch;
    const statusProp = properties['status'];
    const contentTypeProp = properties['contentType'];
    if (!isRecord(statusProp) || !isRecord(contentTypeProp)) {
      return [];
    }
    const statusConst = statusProp['const'];
    const contentTypeConst = contentTypeProp['const'];
    return typeof statusConst === 'number' && typeof contentTypeConst === 'string'
      ? [{ status: statusConst, contentType: contentTypeConst, index }]
      : [];
  });
};

const findBranch = (
  outputSchema: Record<string, unknown>,
  status: number,
  essence: string,
): OutputBranch | undefined =>
  branchesOf(outputSchema).find(
    (branch) => branch.status === status && branch.contentType.toLowerCase() === essence,
  );

// Byte-safe truncation for the no-outputSchema text path: `maxBytes` is a
// wire-byte budget (MapResponseOptions.maxTextBytes), so truncation is
// measured on the UTF-8 ENCODING of the (already redacted — see mapResponse
// callers below) text, never on its UTF-16 character length, and the cut
// point is walked back until it lands on a valid UTF-8 boundary so the
// result never contains a split multi-byte codepoint.
const textEncoder = new TextEncoder();
export const truncateUtf8 = (text: string, maxBytes: number): string => {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const markerBytes = textEncoder.encode(TRUNCATION_MARKER).byteLength;
  // Only the head can be kept: every character is at least one byte, so the
  // first `budget` characters hold the first `budget` bytes (#48). A
  // surrogate pair cut at the end encodes differently, but it is cut off by
  // the walk below in both forms.
  const budgetBytes = Math.max(0, maxBytes - markerBytes);
  const encoded = textEncoder.encode(text.slice(0, budgetBytes));
  // Imperative on purpose (recursion, not a mutable loop counter): walks the
  // byte budget back one byte at a time until it lands on a valid UTF-8
  // boundary. `TextDecoder`'s `fatal: true` throws when a cut splits a
  // multi-byte code point, so each retry needs its own decode attempt inside
  // a try/catch; recursion depth is inherently tiny (a UTF-8 sequence is at
  // most 4 bytes, so at most 3 retries are ever needed).
  const walkBack = (budget: number): string => {
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(encoded.slice(0, budget));
      return `${decoded}${TRUNCATION_MARKER}`;
    } catch {
      return walkBack(budget - 1);
    }
  };
  return walkBack(budgetBytes);
};

// `truncateUtf8(JSON.stringify(value), maxBytes)` without serializing all
// of a large value: writing stops once the text is longer than the budget,
// which every truncation needs (#48). Leaves and keys still go through
// JSON.stringify, so the text is the same prefix; a value with a `toJSON`
// is serialized whole.
const SKIPPED = new Set(['undefined', 'function', 'symbol']);
// Below about 16 times the budget, the native serializer is faster
export const PREVIEW_NATIVE_FACTOR = 16;
// Deeper subtrees go to the native serializer, whose recursion goes further
// than this one's: valid JSON nested thousands deep must not overflow here
const PREVIEW_MAX_DEPTH = 256;
export const jsonPreview = (value: unknown, maxBytes: number, sizeHint = Infinity): string => {
  if (sizeHint < maxBytes * PREVIEW_NATIVE_FACTOR) {
    return truncateUtf8(JSON.stringify(value), maxBytes);
  }
  const parts: string[] = [];
  let length = 0;
  // Imperative on purpose: one shared buffer, abandoned as soon as it holds
  // more than the budget
  const push = (part: string): boolean => {
    parts.push(part);
    length += part.length;
    return length <= maxBytes;
  };
  const write = (node: unknown, depth: number): boolean => {
    if (node === null || typeof node !== 'object') {
      return push(JSON.stringify(node) ?? 'null');
    }
    if (depth > PREVIEW_MAX_DEPTH || typeof (node as { toJSON?: unknown }).toJSON === 'function') {
      return push(JSON.stringify(node));
    }
    if (Array.isArray(node)) {
      return (
        push('[') &&
        node.every(
          (item: unknown, index) =>
            push(index === 0 ? '' : ',') &&
            (SKIPPED.has(typeof item) ? push('null') : write(item, depth + 1)),
        ) &&
        push(']')
      );
    }
    let first = true;
    return (
      push('{') &&
      Object.entries(node).every(([key, item]) => {
        if (SKIPPED.has(typeof item)) {
          return true;
        }
        const separator = first ? '' : ',';
        first = false;
        return push(`${separator}${JSON.stringify(key)}:`) && write(item, depth + 1);
      }) &&
      push('}')
    );
  };
  write(value, 0);
  return truncateUtf8(parts.join(''), maxBytes);
};

// Byte-capped excerpt budget for a 4xx/5xx error body. Reuses
// DISPLAY_TEXT_MAX rather than inventing a new magic
// number: it is already the codebase's shared "bound a single hostile
// human-display string" budget (spec/sanitize.ts), and an error excerpt is
// exactly that kind of string. Measured in characters (sanitizeSpecText's
// own contract), matching how DISPLAY_TEXT_MAX is consumed everywhere else.
const ERROR_EXCERPT_MAX = DISPLAY_TEXT_MAX;
// A body that is not JSON is mostly an HTML error page: its first kilobyte
// holds the message, the rest is markup the agent pays for (an HTML 500
// measured 8,235 bytes, issue #49). A JSON error body keeps the full budget.
const NON_JSON_ERROR_EXCERPT_MAX = 1024;

// Keeps mapResponse locally fail-closed: scanForSecret's contract
// (redact.ts) explicitly documents that a pathologically deep
// JSON-compatible input throws rather than looping forever. Every
// scanForSecret call site in this module treats "found a secret" as
// "reject the body", so mapping a throw to `true` reuses each call site's
// existing generic-isError branch instead of letting the throw escape
// mapResponse and rely on the dispatcher's outer catch.
const scanSafely = (redactor: Redactor, value: unknown): boolean => {
  try {
    return redactor.scanForSecret(value);
  } catch {
    return true;
  }
};

// A secret an upstream echoes in an encoder's own spelling (Go's `\u0026`,
// Python's `\uXXXX` for non-ASCII, an XML or HTML `&amp;` or `&#38;`)
// matches no needle, in a text body or in a JSON string value. Each text, or
// each string and key of a parsed value, is decoded each way and scanned; a
// text WHOLE, before any cut, so an escaped secret across the cut cannot
// leave a fragment either. A throw fails closed.
const escapedSecretIn = (redactor: Redactor, value: unknown): boolean => {
  try {
    return someDecodedForm(value, (form) => redactor.scanForSecret(form));
  } catch {
    return true;
  }
};

// The same for a whole body text, JSON or not, one JSON level deeper
// (MAX_BODY_JSON_DECODES): a string in a JSON body is then decoded as far as
// it would be once parsed
const escapedSecretInBody = (redactor: Redactor, text: string): boolean => {
  try {
    return decodedForms(text, MAX_BODY_JSON_DECODES).some((form) => redactor.scanForSecret(form));
  } catch {
    return true;
  }
};

// Both secret checks of a text: its literal needles, then their decoded
// spellings
const textHasSecret = (redactor: Redactor, text: string): boolean =>
  scanSafely(redactor, text) || escapedSecretInBody(redactor, text);

// The upstream media type as an error quotes it, or undefined to leave it
// out. The Content-Type header is upstream text: it is cleaned once, and
// scanned in the case the upstream sent, since lowercasing can hide a
// mixed-case secret, whole as shown, since cleaning can join a secret or an
// escape of it, and as returned.
const quotedMediaType = (
  redactor: Redactor,
  contentType: string | undefined,
  essence: string,
): string | undefined => {
  const sent = sanitizeSpecText(contentType?.split(';')[0] ?? '', Number.MAX_SAFE_INTEGER);
  const shown = sanitizeSpecText(essence, Number.MAX_SAFE_INTEGER);
  const quoted = truncateText(shown, 128);
  return [sent, shown, quoted].some((text) => textHasSecret(redactor, text)) ? undefined : quoted;
};

// Every secret check of a parsed value: its literal needles, then their
// decoded spellings
const parsedHasSecret = (redactor: Redactor, value: unknown): boolean =>
  scanSafely(redactor, value) || escapedSecretIn(redactor, value);

// Where to look after a 401/403: the --header-file (#125), as a JSON string
// like http/header-file.ts's displayPath, else the env var
const credentialHint = (
  envVarHint: string | undefined,
  credentialFile: string | undefined,
): string => {
  if (credentialFile !== undefined) {
    return ` (check the header file ${JSON.stringify(credentialFile)})`;
  }
  return envVarHint === undefined ? '' : ` (check the ${envVarHint} environment variable)`;
};

const mapHttpError = (
  status: number,
  contentType: string | undefined,
  bodyBytes: Uint8Array,
  redactor: Redactor,
  envVarHint: string | undefined,
  credentialFile: string | undefined,
): ToolCallOutcome => {
  if (status === 401 || status === 403) {
    const hint = credentialHint(envVarHint, credentialFile);
    return textOutcome(`upstream request failed with status ${status}${hint}`, true);
  }
  if (bodyBytes.byteLength === 0) {
    return textOutcome(`upstream request failed with status ${status}`, true);
  }
  const decoded = decodeUtf8(bodyBytes);
  if ('error' in decoded) {
    return textOutcome(`upstream request failed with status ${status}`, true);
  }
  // Mirrors mapNoSchemaSuccess's JSON-structure scan below — string-only
  // redaction on the raw body text cannot see a secret that is present in
  // the decoded JSON STRUCTURE but escaped differently in its serialized
  // form (e.g. a secret containing `/` rendered `\/`, or a `\uXXXX` escape).
  // Parse the JSON and scan the resulting STRUCTURE first; on a hit, drop
  // straight to the status-only message with NO excerpt at all (never fall
  // through to the string-redacted excerpt below, which could still echo
  // the escaped form verbatim).
  const essence = mediaEssence(contentType);
  let excerptMax = NON_JSON_ERROR_EXCERPT_MAX;
  if (essence !== undefined && isJsonEssence(essence)) {
    const attempt = tryParseJson(decoded.ok);
    if (attempt.ok && scanSafely(redactor, attempt.value)) {
      return textOutcome(`upstream request failed with status ${status}`, true);
    }
    excerptMax = attempt.ok ? ERROR_EXCERPT_MAX : NON_JSON_ERROR_EXCERPT_MAX;
  }
  // Redact BEFORE truncating: sanitizeSpecText's own truncation runs AFTER
  // this redaction, over the already-secret-free text, so a secret cannot
  // be split across the excerpt boundary and leak a surviving fragment.
  const redacted = redactor.redactString(decoded.ok);
  if (escapedSecretInBody(redactor, redacted)) {
    return textOutcome(`upstream request failed with status ${status}`, true);
  }
  // An HTML page shows its title and visible text, not its markup (issue
  // #63). Reading it decodes entities once more, and cleaning deletes
  // invisible and control characters, so either can turn the body into the
  // secret or one escape away from it. The text is cleaned once and scanned
  // literally and decoded: whole before the cut, so a secret across the
  // excerpt boundary cannot leave a fragment, and as returned.
  const readable = readableErrorText(essence, redacted);
  const shown = sanitizeSpecText(readable === '' ? redacted : readable, Number.MAX_SAFE_INTEGER);
  if ((readable !== '' && textHasSecret(redactor, readable)) || textHasSecret(redactor, shown)) {
    return textOutcome(`upstream request failed with status ${status}`, true);
  }
  const message = `upstream request failed with status ${status}: ${truncateText(shown, excerptMax)}`;
  return textOutcome(
    textHasSecret(redactor, message) ? `upstream request failed with status ${status}` : message,
    true,
  );
};

const mapNoSchemaSuccess = (
  status: number,
  contentType: string | undefined,
  bodyBytes: Uint8Array,
  redactor: Redactor,
  maxTextBytes: number,
): ToolCallOutcome => {
  if (bodyBytes.byteLength === 0) {
    return textOutcome('', false);
  }
  const essence = mediaEssence(contentType);
  const sequence = essence === undefined ? undefined : sequenceKind(essence);
  if (
    essence !== undefined &&
    !isJsonEssence(essence) &&
    !isTextEssence(essence) &&
    sequence === undefined
  ) {
    const quoted = quotedMediaType(redactor, contentType, essence);
    return textOutcome(
      `upstream response for status ${status} used an unsupported media type ${quoted === undefined ? '(withheld)' : `"${quoted}"`}`,
      true,
    );
  }
  const decoded = decodeUtf8(bodyBytes);
  if ('error' in decoded) {
    return textOutcome('upstream response body was not valid UTF-8 text', true);
  }
  // Load-bearing: string-only redaction on the raw body text cannot see a
  // secret that is present in the decoded JSON STRUCTURE but escaped
  // differently in its serialized form — e.g. a
  // secret containing `/` (base64 and HTTP Basic-auth creds commonly do),
  // where PHP's json_encode (and other encoders) render `/` as `\/`. The
  // raw body text then reads `...sk\/live\/...` while every redactor
  // needle is the unescaped `sk/live/...`, so neither redactString nor the
  // final scanForSecret below (both operating on the raw text) ever match,
  // and the escaped secret survives verbatim in the returned text. Parsing
  // the JSON and scanning the resulting STRUCTURE compares against the
  // actual decoded string values (JSON.parse un-escapes `\/` back to `/`),
  // so this catches what string-only redaction structurally cannot. A body
  // whose Content-Type claims JSON but does not parse falls through to the
  // existing text handling below, unchanged.
  if (essence !== undefined && isJsonEssence(essence)) {
    const attempt = tryParseJson(decoded.ok);
    if (attempt.ok && scanSafely(redactor, attempt.value)) {
      // Never emit a body that contains the secret in escaped form: no
      // string-redacted fallback here, a generic isError with no body.
      return withheldSuccess();
    }
  }
  // A sequence of JSON values (JSON Lines, NDJSON, JSON text sequences)
  // escapes like JSON, so its parsed items are scanned the same way, and the
  // body is then returned as text (issue #33)
  if (sequence === 'json-lines' || sequence === 'json-seq') {
    const items = parseSequence(decoded.ok, sequence);
    // Malformed fails closed, as on the structured path: never a success
    if (items === undefined) {
      return textOutcome(
        `upstream response for status ${status} was not a valid sequence of its media type`,
        true,
      );
    }
    if (scanSafely(redactor, items)) {
      return withheldSuccess();
    }
  }
  // Redact BEFORE truncating, same rationale as mapHttpError above: the
  // text/JSON success path must never return the raw body either.
  const redacted = redactor.redactString(decoded.ok);
  if (escapedSecretInBody(redactor, redacted)) {
    return withheldSuccess();
  }
  const truncated = truncateUtf8(redacted, maxTextBytes);
  if (scanSafely(redactor, truncated)) {
    return withheldSuccess();
  }
  return textOutcome(truncated, false);
};

// A digit followed by `e` in the raw text. It also matches inside a string
// (`3e4f`), which only costs the slower scan below.
const EXPONENT_RE = /\d[eE]/u;

// One secret check for a parsed JSON body. Without a backslash or an
// exponent anywhere in the decoded text, JSON has no escape sequences and a
// number's digits read as they do after parsing, so every key, string and
// number appears in the raw text exactly as it does after parsing: one substring
// scan of the raw text then finds every secret the recursive tree walk would
// find over `data` (and possibly more — a needle spanning two tokens — which
// only fails closed). With any backslash present, an escaped secret (`\/`,
// `\uXXXX`) differs from its parsed form, and with a digit followed by `e`,
// a number may (`9.87654321e8` parses to 987654321), so the tree walk runs
// over the whole envelope as well. A digit secret of 16 or more digits is
// matched by value, which no spelling check can stand in for (leading zeros,
// rounding), so while one is registered the tree walk always runs. Every
// OTHER envelope field (status, contentType, and anything a later layer
// adds, such as forwarded headers or pagination hints) is always
// tree-scanned: the raw text only stands in for `data`, so a new field can
// never silently skip the scan.
export const envelopeHasSecret = (
  redactor: Redactor,
  rawJson: string,
  envelope: Record<string, unknown>,
): boolean => {
  const { data: _data, ...rest } = envelope;
  // The raw text keeps every number as the upstream wrote it, also digits a
  // double cannot hold; a match there only fails closed. Decoding the raw
  // text's JSON escapes once yields every parsed string, so its decoded
  // forms cover those of `data`'s strings in one pass.
  if (
    scanSafely(redactor, rawJson) ||
    escapedSecretInBody(redactor, rawJson) ||
    parsedHasSecret(redactor, rest)
  ) {
    return true;
  }
  return (
    (redactor.hasLongDigitValues?.() !== false ||
      rawJson.includes('\\') ||
      EXPONENT_RE.test(rawJson)) &&
    scanSafely(redactor, envelope)
  );
};

// Validates the envelope; with `diagnose`, a refusal also says why, for the
// call log (issue #24). Reading the errors can never change the result.
const checkEnvelope = (
  envelope: Record<string, unknown>,
  validator: EnvelopeValidator,
  branch: number,
  diagnose: { redactor: Redactor } | undefined,
): { valid: true } | { valid: false; mismatch?: SchemaMismatch } => {
  let mismatch: SchemaMismatch | undefined;
  const valid = validator(
    envelope,
    diagnose === undefined
      ? undefined
      : (errors) => {
          try {
            mismatch = describeMismatch(errors, branch, envelope, diagnose.redactor);
          } catch {
            mismatch = { category: 'schema' };
          }
        },
  );
  return valid ? { valid } : { valid, ...(mismatch === undefined ? {} : { mismatch }) };
};

// The field and the rule are in the call log only (issue #24): the observed
// type is a fact about the response. The message says where to look.
const schemaMismatchText = (status: unknown): string =>
  `upstream response for status ${String(status)} did not match the tool's declared output schema; ` +
  "the server's call log (serve --log json) names the field and the rule";

// A refusal the call log can explain with a category alone
const refused = (
  outcome: ToolCallOutcome,
  diagnose: boolean | undefined,
  category: MismatchCategory,
): ToolCallOutcome => (diagnose === true ? withMismatch(outcome, { category }) : outcome);

// `_fields` on a tool with an outputSchema: the FULL envelope is still
// validated against the strict schema first (upstream data must match the
// spec whatever is selected), then the selection replaces `data` with
// `projection` — the package-authored branch the outputSchema declares — and
// only the projected envelope is secret-scanned, so a secret in a field the
// caller did not select no longer fails the call while a selected one does.
const projectEnvelope = (
  envelope: Record<string, unknown>,
  data: unknown,
  fields: readonly string[],
  bodyBytes: number,
  check: () => ReturnType<typeof checkEnvelope>,
  redactor: Redactor,
  maxTextBytes: number,
): ToolCallOutcome => {
  const { status } = envelope;
  const checked = check();
  if (!checked.valid) {
    return withMismatch(textOutcome(schemaMismatchText(status), true), checked.mismatch);
  }
  const projection = project(data, fields, bodyBytes);
  if (projection === undefined) {
    return textOutcome(PROJECTION_TOO_LARGE, true);
  }
  const { data: _full, ...rest } = envelope;
  const projected: Record<string, unknown> = { ...rest, projection };
  if (parsedHasSecret(redactor, projected)) {
    return withheldSuccess();
  }
  markSecretScanned(projected, redactor);
  return structuredOutcome(truncateUtf8(JSON.stringify(projected), maxTextBytes), projected);
};

const projectedText = (
  projection: unknown,
  redactor: Redactor,
  maxTextBytes: number,
): ToolCallOutcome => {
  if (projection === undefined) {
    return textOutcome(PROJECTION_TOO_LARGE, true);
  }
  if (parsedHasSecret(redactor, projection)) {
    return withheldSuccess();
  }
  return textOutcome(truncateUtf8(JSON.stringify(projection), maxTextBytes), false);
};

// `_fields` on a tool WITHOUT an outputSchema: a JSON body is projected
// before the text cap; anything else cannot be projected. A sequential body
// is the array of its items, as on the structured path (review of #13: an
// NDJSON body was parsed as one JSON value).
const mapNoSchemaProjection = (
  status: number,
  contentType: string | undefined,
  bodyBytes: Uint8Array,
  fields: readonly string[],
  redactor: Redactor,
  maxTextBytes: number,
): ToolCallOutcome => {
  const decoded = decodeUtf8(bodyBytes);
  const essence = mediaEssence(contentType);
  const sequence = essence === undefined ? undefined : sequenceKind(essence);
  if (sequence !== undefined && !('error' in decoded)) {
    const items = parseSequence(decoded.ok, sequence);
    // Malformed fails closed, as on the structured path
    if (items === undefined) {
      return textOutcome(
        `upstream response for status ${status} was not a valid sequence of its media type`,
        true,
      );
    }
    return projectedText(project(items, fields, bodyBytes.byteLength), redactor, maxTextBytes);
  }
  const parsed = 'error' in decoded ? { ok: false as const } : tryParseJson(decoded.ok);
  if (!parsed.ok) {
    return textOutcome('tool execution failed: projection requires a JSON response', true);
  }
  return projectedText(project(parsed.value, fields, bodyBytes.byteLength), redactor, maxTextBytes);
};

// The mapSchemaSuccess helper takes one options object (the caller's MapResponseOptions
// plus the narrowed response fields) rather than positional parameters, so
// options added later cannot be passed in the wrong slot.
type SchemaSuccessOptions = Omit<MapResponseOptions, 'outcome' | 'outputSchema' | 'validator'> & {
  status: number;
  contentType: string | undefined;
  bodyBytes: Uint8Array;
  outputSchema: Record<string, unknown>;
  validator: EnvelopeValidator;
  // Allowlisted upstream response headers, already secret-checked.
  forwarded: Readonly<Record<string, string>>;
  // The pagination hint for this response (paginated tools only).
  page: ((data?: unknown) => PageHint) | undefined;
};

const mapSchemaSuccess = (opts: SchemaSuccessOptions): ToolCallOutcome => {
  const { status, contentType, bodyBytes, outputSchema, validator, redactor } = opts;
  const { undeclaredSuccessHint, maxTextBytes, forwarded, page, fields, diagnose } = opts;
  const essence = mediaEssence(contentType);
  const branch = essence === undefined ? undefined : findBranch(outputSchema, status, essence);
  if (
    branch === undefined &&
    undeclaredSuccessHint !== undefined &&
    !branchesOf(outputSchema).some((candidate) => candidate.status === status)
  ) {
    // An undocumented success STATUS under the operator's "default = errors
    // only" assumption: still fail closed (the declared outputSchema must
    // never be violated), but say why, naming the flag. The
    // upstream REPORTED SUCCESS, so the message must not read like a plain
    // failure — an agent that retries a POST here could apply it twice. The
    // hint is operator-supplied CLI text, never upstream data.
    const reason =
      'No structured result is returned: this status is not documented ' +
      `for the operation, and its output schema assumes the spec's "default" response covers ` +
      `errors only (${undeclaredSuccessHint})`;
    return refused(
      markSuccessClaim(
        textOutcome(
          `the upstream reported success (status ${status}), so the request was likely applied; ` +
            `do not retry it blindly. ${reason}`,
          true,
        ),
        `the upstream answered with status ${status} after a redirect or a retry, so the request ` +
          `may have been applied; do not retry it blindly. ${reason}`,
      ),
      diagnose,
      'unmatched_branch',
    );
  }
  if (branch === undefined) {
    const observed =
      essence === undefined
        ? '(missing)'
        : (quotedMediaType(redactor, contentType, essence) ?? '(withheld)');
    return refused(
      textOutcome(
        `upstream response for status ${status} did not match a declared output branch (media type ${observed})`,
        true,
      ),
      diagnose,
      'unmatched_branch',
    );
  }
  const decoded = decodeUtf8(bodyBytes);
  if ('error' in decoded) {
    return refused(
      textOutcome('upstream response body was not valid UTF-8 text', true),
      diagnose,
      'invalid_utf8',
    );
  }
  // A sequential media type (OpenAPI 3.2, issue #33) is read as the array
  // of its items, which the branch's `data` schema describes
  const sequence = sequenceKind(branch.contentType.toLowerCase());
  const items = sequence === undefined ? undefined : parseSequence(decoded.ok, sequence);
  if (sequence !== undefined && items === undefined) {
    return refused(
      textOutcome(
        `upstream response for status ${status} was not a valid ${branch.contentType} sequence`,
        true,
      ),
      diagnose,
      'invalid_sequence',
    );
  }
  const parseAttempt = items === undefined ? tryParseJson(decoded.ok) : { ok: true, value: items };
  if (!parseAttempt.ok) {
    return refused(
      textOutcome(`upstream response for status ${status} was not valid JSON`, true),
      diagnose,
      'invalid_json',
    );
  }
  // Forwarded headers join the envelope (an optional `headers` property the
  // generated outputSchema declares), so the validator below covers them.
  // Each value was already sanitized and secret-checked on its own.
  const envelope: Record<string, unknown> = {
    status,
    contentType: branch.contentType,
    data: parseAttempt.value,
    ...(Object.keys(forwarded).length === 0 ? {} : { headers: { ...forwarded } }),
    ...(page === undefined ? {} : { pagination: page(parseAttempt.value) }),
  };
  const check = (): ReturnType<typeof checkEnvelope> =>
    checkEnvelope(envelope, validator, branch.index, diagnose === true ? { redactor } : undefined);
  if (fields !== undefined) {
    return projectEnvelope(
      envelope,
      parseAttempt.value,
      fields,
      bodyBytes.byteLength,
      check,
      redactor,
      maxTextBytes,
    );
  }
  // A secret anywhere in the structured data downgrades to a generic
  // isError — never a redacted-but-successful structuredContent. The
  // envelope's DATA is never itself rewritten: either it is secret-free and
  // returned verbatim, or the call is refused outright.
  if (envelopeHasSecret(redactor, decoded.ok, envelope)) {
    return withheldSuccess();
  }
  const checked = check();
  if (!checked.valid) {
    // Never forward raw ajv errors — they can embed offending instance
    // values. A status-only summary is safe to return verbatim; the reason
    // goes to the operator's call log only.
    return withMismatch(textOutcome(schemaMismatchText(status), true), checked.mismatch);
  }
  // The dispatch boundary would otherwise repeat the full tree scan above.
  markSecretScanned(envelope, redactor);
  // The text block is the backwards-compatibility serialization (the MCP
  // spec's SHOULD), not a second full copy of the payload: it is capped at
  // the same maxTextBytes as an unstructured result, with the truncation
  // marker, while structuredContent carries the complete data. A larger
  // limit (an execute_code program's call) only concerns text results.
  return structuredOutcome(
    jsonPreview(envelope, Math.min(maxTextBytes, DISPLAY_TEXT_MAX), bodyBytes.byteLength),
    envelope,
  );
};

const mapBody = (
  opts: MapResponseOptions,
  forwarded: Readonly<Record<string, string>>,
  page?: (data?: unknown) => PageHint,
): ToolCallOutcome => {
  const { outcome } = opts;
  if (outcome.kind === 'error') {
    return mapPinnedError(outcome.reason);
  }
  const { status, contentType, bodyBytes } = outcome;
  if (status >= 400) {
    return mapHttpError(
      status,
      contentType,
      bodyBytes,
      opts.redactor,
      opts.envVarHint,
      opts.credentialFile,
    );
  }
  // A 3xx reaching here is one the transport does not follow (300 Multiple
  // Choices, 304 Not Modified, 305/306, or an unknown 3xx): none of them is
  // the operation's result, so it must not map to success. 304 in
  // particular only answers a conditional request, which this client never
  // sends. The status is a number from the parsed status line, never text.
  if (status >= 300) {
    return textOutcome(
      `tool execution failed: the upstream server returned status ${status}, which is not supported`,
      true,
    );
  }
  if (opts.validator === undefined) {
    return opts.fields === undefined
      ? mapNoSchemaSuccess(status, contentType, bodyBytes, opts.redactor, opts.maxTextBytes)
      : mapNoSchemaProjection(
          status,
          contentType,
          bodyBytes,
          opts.fields,
          opts.redactor,
          opts.maxTextBytes,
        );
  }
  const essence = mediaEssence(contentType);
  if (
    bodyBytes.byteLength === 0 &&
    (essence === undefined || sequenceKind(essence) === undefined)
  ) {
    // No body means no way to form a valid {status,contentType,data}
    // envelope for a tool that declared one. An empty sequence is the empty
    // array of its items (RFC 7464 §2.2 allows zero records), which the
    // branch's `data` schema still validates.
    return refused(
      textOutcome(`upstream response for status ${status} had no body to validate`, true),
      opts.diagnose,
      'empty_body',
    );
  }
  if (opts.outputSchema === undefined) {
    // Contract violation: the caller must always pass outputSchema alongside
    // a compiled validator — fail closed rather than crash.
    return textOutcome(
      'tool execution failed: the tool has no output schema to validate against',
      true,
    );
  }
  return mapSchemaSuccess({
    ...opts,
    status,
    contentType,
    bodyBytes,
    outputSchema: opts.outputSchema,
    validator: opts.validator,
    forwarded,
    page,
  });
};

export const mapResponse = (opts: MapResponseOptions): ToolCallOutcome => {
  const { outcome } = opts;
  if (outcome.kind === 'error' || opts.baseUrl === undefined) {
    return withTruncationHint(mapBody(opts, {}), opts);
  }
  const forwarded = forwardableHeaders({
    headers: outcome.headers,
    responseUrl: outcome.url,
    baseUrl: opts.baseUrl,
    redactor: opts.redactor,
  });
  const nowMs = (opts.now ?? Date.now)();
  const page =
    opts.paginate === undefined
      ? undefined
      : pageHinter(
          opts.paginate,
          opts.redactor,
          outcome.headers,
          outcome.url,
          outcome.status,
          outcome.contentType,
        );
  const mapped = mapBody(opts, forwarded, page);
  // A text result (no outputSchema) gets the Link-derived hint as its own
  // block; a structured one already carries it in the envelope.
  const textHint =
    page !== undefined && !mapped.isError && mapped.structuredContent === undefined
      ? page()
      : undefined;
  // Decorating builds a new outcome; the reason for a refusal goes along
  const decorated = withMismatch(
    decorateTextOutcome(
      mapped,
      forwarded,
      upstreamRetryAfterMs(outcome.status, outcome.headers, nowMs),
      textHint,
    ),
    mismatchOf(mapped),
  );
  return withTruncationHint(decorated, opts);
};

// A truncated result says what was cut and, for a read that takes `_fields`,
// how to ask for less (issue #49). Only a safe method is told to call again:
// repeating a write to see the rest of its answer could apply it twice.
const TRUNCATED_HINT_TEXT = '(the response text above was truncated at the size limit)';
const TRUNCATED_HINT_STRUCTURED =
  '(only this text copy is truncated; structuredContent has the complete result)';

const truncationHint = (outcome: ToolCallOutcome, opts: MapResponseOptions): string => {
  const structured = outcome.structuredContent !== undefined;
  if (opts.projectable === true && opts.fields === undefined && opts.safeMethod === true) {
    return structured ? PROJECTION_HINT_STRUCTURED : PROJECTION_HINT_TEXT;
  }
  return structured ? TRUNCATED_HINT_STRUCTURED : TRUNCATED_HINT_TEXT;
};

const withTruncationHint = (outcome: ToolCallOutcome, opts: MapResponseOptions): ToolCallOutcome =>
  !outcome.isError && outcome.content[0]?.text?.endsWith(TRUNCATION_MARKER) === true
    ? {
        ...outcome,
        content: [...outcome.content, { type: 'text', text: truncationHint(outcome, opts) }],
      }
    : outcome;
