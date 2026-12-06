import { EXIT, OpenapiMcpError, validationError } from '../errors.ts';
import type { ErrorLocation } from '../errors.ts';
import type { ResolvedHeader } from '../http/headers.ts';
import { derivedSecretsOf } from '../redact-credentials.ts';
import { createMatcher, longDigitValuesOf } from '../redact-match.ts';
import { createRedactor, variantsOf } from '../redact.ts';
import { decodeEntities } from '../server/execute/html-text.ts';
import { decodeJsonEscapes, MAX_BODY_JSON_DECODES } from '../server/execute/response-media.ts';
import { CHANGED_BY_SANITIZING_RE, sanitizeSpecText, stripEveryMarkdownLink } from './sanitize.ts';

// Tool titles, descriptions and schemas are built from spec text, and the
// accepted document is cached, so a spec whose text holds the spec credential
// is refused before either happens (docs/security.md, "Credential hygiene").
//
// A part shorter than this is not refused, only reported as a warning: it is
// too short to tell from ordinary spec text. The GitHub, Stripe and
// DigitalOcean specs hold common words and values up to 15 characters
// (`password`, `administrator`, `client_secret`, `123456789012`,
// `2024-06-20`). Every --spec-header-env value counts, as it does for the
// redactor in serve: a header that is no secret but holds a longer value the
// spec also holds (a dated API version) is refused too, and leaving it out of
// the spec fetch is the way out.
export const SPEC_CREDENTIAL_MIN_LENGTH = 16;

// Whether a text, or a number of a parsed document, holds a needle
type Find = (value: string | number) => boolean;

type Needles = {
  refuse: Find;
  warn: { header: string; find: Find }[];
};

const finder = (needles: Iterable<string>): Find => {
  // A needle that contains another needle adds nothing to a yes/no answer
  const unique = [...new Set(needles)];
  const kept = unique.filter(
    (needle) => !unique.some((other) => other !== needle && needle.includes(other)),
  );
  const find = createMatcher(kept.toSorted((first, second) => second.length - first.length));
  // Numbers as the redactor compares them: as text, and long digit runs by value
  const digits = longDigitValuesOf(unique);
  return (value) =>
    typeof value === 'number'
      ? find(String(value), true).length > 0 || digits.has(Math.abs(value))
      : find(value, true).length > 0;
};

// The header value and the parts the redactor derives from it (the token
// after the scheme; for Basic the decoded `user:password` and the password),
// each in the encoded forms the redactor matches
const needlesOf = (specHeaders: readonly ResolvedHeader[]): Needles => {
  const refuse: string[] = [];
  const warn: Needles['warn'] = [];
  for (const header of specHeaders) {
    const short: string[] = [];
    for (const part of [header.value, ...derivedSecretsOf(header.value)]) {
      (part.length >= SPEC_CREDENTIAL_MIN_LENGTH ? refuse : short).push(...variantsOf(part));
    }
    if (short.length > 0) {
      warn.push({ header: header.name, find: finder(short) });
    }
  }
  return { refuse: refuse.length === 0 ? () => false : finder(refuse), warn };
};

const visible = (text: string): string => sanitizeSpecText(text, Number.POSITIVE_INFINITY);

// Every text a reader of the spec can get from `text`: with JSON escapes and
// markup entities decoded, and as tool output shows it, with controls,
// invisible format characters and markdown link targets removed
// (sanitize.ts). Removing characters never breaks an occurrence of a needle,
// which holds none of them, so the shown form stands in for the raw one.
// Decoding and cleaning alternate, so neither can hide a credential from the
// other.
const someReadableForm = (text: string, hit: Find): boolean => {
  const shown = (form: string): boolean => hit(form) || hit(stripEveryMarkdownLink(form));
  let form: string | undefined = visible(text);
  for (let level = 0; form !== undefined; level += 1) {
    if (shown(form) || (form.includes('&') && shown(visible(decodeEntities(form))))) {
      return true;
    }
    const next: string | undefined =
      level < MAX_BODY_JSON_DECODES ? decodeJsonEscapes(form) : undefined;
    form = next === undefined ? undefined : visible(next);
  }
  return false;
};

// A string without escapes, entities, links or anything sanitizing changes
// reads the same in every form above, so one match decides
const needsForms = (text: string): boolean =>
  text.includes('\\') ||
  text.includes('&') ||
  text.includes(']') ||
  CHANGED_BY_SANITIZING_RE.test(text);

const readable =
  (hit: Find): Find =>
  (value) =>
    hit(value) || (typeof value === 'string' && needsForms(value) && someReadableForm(value, hit));

// Whether a key, string or number anywhere in `value` passes `hit`. One walk,
// iterative, so a deep document cannot overflow the stack.
const someText = (value: unknown, hit: Find): boolean => {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === 'string' || typeof item === 'number') {
      if (hit(item)) {
        return true;
      }
    } else if (Array.isArray(item)) {
      for (const child of item) {
        stack.push(child);
      }
    } else if (item !== null && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) {
        if (hit(key)) {
          return true;
        }
        stack.push(child);
      }
    }
  }
  return false;
};

const refusal = (header: string): OpenapiMcpError =>
  validationError(
    `the spec contains the credential sent with --spec-header-env or --spec-basic-auth-env (header "${header}"), so it is not cached, listed or served;` +
      ' ask the spec host for a document without it, or leave the header out of the spec fetch if the host does not need it,' +
      ' and run "openapi-mcp cache clear" if a cached copy holds it',
  );

const shortWarning = (header: string): string =>
  `the spec text holds the --spec-header-env or --spec-basic-auth-env value for header "${header}", or a part of it, shorter than ${SPEC_CREDENTIAL_MIN_LENGTH} characters: too short to tell from ordinary spec text, so the spec is served and its tools can show that text`;

const refuseWith = (
  specHeaders: readonly ResolvedHeader[],
  found: (find: Find) => boolean,
): void => {
  if (found(needlesOf(specHeaders).refuse)) {
    // Only the error path pays for finding which header it was
    const header = specHeaders.find((entry) => found(needlesOf([entry]).refuse));
    throw refusal(header?.name ?? '');
  }
};

// The fetched text, before anything parses it: a parse or validation error
// quotes it, so a credential written into it as it is must stop here
export const checkSpecCredentialText = (
  text: string,
  specHeaders: readonly ResolvedHeader[],
): void => {
  refuseWith(specHeaders, (find) => find(text));
};

// Throws when the parsed or cached document holds a spec credential part of
// SPEC_CREDENTIAL_MIN_LENGTH or more characters, in any readable form; adds a
// warning when it holds a shorter part
export const checkSpecCredential = (
  document: unknown,
  specHeaders: readonly ResolvedHeader[],
  warnings: string[],
): void => {
  if (specHeaders.length === 0) {
    return;
  }
  refuseWith(specHeaders, (find) => someText(document, readable(find)));
  for (const { header, find } of needlesOf(specHeaders).warn) {
    const warning = shortWarning(header);
    if (!warnings.includes(warning) && someText(document, readable(find))) {
      warnings.push(warning);
    }
  }
};

const withheld = (error: OpenapiMcpError | undefined): OpenapiMcpError =>
  new OpenapiMcpError(
    error?.code ?? 'validation',
    'the spec failed to load, and its error message would show the credential sent with --spec-header-env or --spec-basic-auth-env, so the message is withheld',
    error?.exitCode ?? EXIT.VALIDATION,
    error?.reason,
  );

// The message and the structured issues of an error, as output shows them
const texts = (message: string, errors: readonly ErrorLocation[] | undefined): string[] => {
  const all = [message];
  for (const location of errors ?? []) {
    all.push(location.path, ...location.messages);
  }
  return all;
};

// A last line for the messages of a spec that failed to load (a parse,
// validation or $ref error quotes spec text): the spec credential is redacted
// from them, and a message that still holds it in a form the redactor does
// not match, as output shows it or with escapes decoded, is withheld whole.
// Parts shorter than 8 characters are left out, as for a static --header: the
// redactor cannot register some of them.
export const redactSpecCredential = (
  error: unknown,
  specHeaders: readonly ResolvedHeader[],
): unknown => {
  const values = specHeaders.map((header) => header.value).filter((value) => value.length >= 8);
  if (values.length === 0 || !(error instanceof Error)) {
    return error;
  }
  const typed = error instanceof OpenapiMcpError ? error : undefined;
  const parts = values.flatMap((value) => [value, ...derivedSecretsOf(value)]);
  const shows = readable(finder(parts.flatMap((part) => variantsOf(part))));
  if (!texts(error.message, typed?.errors).some((text) => shows(text))) {
    return error;
  }
  const redactor = createRedactor(values);
  const errors = typed?.errors?.map((location) => ({
    path: redactor.redactString(location.path),
    messages: location.messages.map((text) => redactor.redactString(text)),
  }));
  const message = redactor.redactString(error.message);
  if (texts(message, errors).some((text) => shows(text))) {
    return withheld(typed);
  }
  return new OpenapiMcpError(
    typed?.code ?? 'validation',
    message,
    typed?.exitCode ?? EXIT.VALIDATION,
    typed?.reason,
    errors,
  );
};
