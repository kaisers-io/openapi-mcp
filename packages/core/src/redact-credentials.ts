import { Buffer } from 'node:buffer';

// The credential parts of an `Authorization`-shaped secret, which redact.ts
// registers as secrets of their own.

export const MIN_VARIANT_LENGTH = 8; // Encoding variants (except JSON escaping) only for 8+ char secrets

// RFC 9110 §5.6.2 `token` (the auth-scheme) followed by whitespace and ONE
// further whitespace-free run — the `auth-scheme 1*SP token68` shape of
// RFC 9110 §11.4 (`Bearer x`, `Token x`, `Basic x`, `ApiKey x`). A fixed,
// linear pattern (the three character classes are pairwise disjoint, so
// there is no backtracking ambiguity) over a value already capped at
// MAX_SECRET_LENGTH. Deliberately NOT a generic "last whitespace-separated
// token": the scheme must be a bare token (no `/`, `(`, `;`...), so a
// static header such as `User-Agent: client/1.2 extra-info` or
// `Accept: text/html, application/json` never has a fragment of it promoted
// to a needle. The auth-param list form (`Digest username="..", ...`) is
// intentionally out of scope: its values are per-request digests, not a
// reusable credential, and it contains several spaces.
const AUTH_CREDENTIALS_RE = /^(?<scheme>[!#$%&'*+.^_`|~0-9A-Za-z-]+)[ \t]+(?<credential>\S+)$/u;

// Strict UTF-8 decode for a Basic credential: a password that does not
// decode cleanly is not text an upstream could echo as text.
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

// RFC 7617 §2: `Basic base64(user-id ":" password)`. Returns the decoded
// `user:pass`, the password and the user-id, or nothing when the credential is not
// canonical Base64 (Buffer.from is lenient — it skips invalid characters —
// so the round-trip check rejects anything that is not exactly what an
// encoder would have produced) or carries no colon.
const basicParts = (credential: string): string[] => {
  const bytes = Buffer.from(credential, 'base64');
  if (bytes.toString('base64') !== credential) {
    return [];
  }
  let decoded: string;
  try {
    decoded = strictUtf8.decode(bytes);
  } catch {
    return [];
  }
  // RFC 7617 §2: the user-id cannot contain a colon, so the FIRST colon is
  // the separator and the password may itself contain colons.
  const colon = decoded.indexOf(':');
  return colon === -1 ? [] : [decoded, decoded.slice(colon + 1), decoded.slice(0, colon)];
};

// The secrets DERIVED from one registered value, beyond the value itself.
// A header secret is registered as its whole value (`Bearer <token>`), but
// an upstream that echoes the credential ("invalid api key <token>") echoes
// only the part after the scheme — so that part is a secret in its own
// right. For Basic, the decoded `user:pass` and the password are, too
// (login-failure messages commonly name them). The user-id ALONE is an
// identifier, unless the password is too short to be a needle (a dummy such
// as `X`): then the user-id is the credential (an API key as user name).
// Every derived part shorter than MIN_VARIANT_LENGTH is dropped, so a short
// password or token fragment cannot become a needle that redacts ordinary
// text. Except: with an EMPTY password the user-id is the whole credential
// (`--basic-auth-env API_KEY`), kept at any length like a --header-env value.
// The marker guard in createRedactor still runs over every derived needle
// (fail closed).
// Auth-scheme matching is case-insensitive (RFC 9110 §11.1).
//
// This lives HERE rather than at registration (api-options.ts) on purpose:
// createRedactor is the single choke point that every secret source feeds
// (spec-fetch headers, --header/--header-env, the HTTP bearer token — see
// serve.ts), so deriving here covers all of them uniformly and keeps the
// MAX_SECRETS / length budgets and the marker guard in one place.
export const derivedSecretsOf = (secret: string): string[] => {
  const match = AUTH_CREDENTIALS_RE.exec(secret);
  if (match === null) {
    return [];
  }
  const { scheme = '', credential = '' } = match.groups ?? {};
  const [userPass = '', password = '', user = ''] =
    scheme.toLowerCase() === 'basic' ? basicParts(credential) : [];
  const needed = password.length >= MIN_VARIANT_LENGTH ? password : user;
  const parts = [credential, userPass, needed].filter((part) => part.length >= MIN_VARIANT_LENGTH);
  return password === '' && user !== '' ? [...parts, user] : parts;
};
