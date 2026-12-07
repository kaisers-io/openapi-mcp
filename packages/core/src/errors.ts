export const EXIT = {
  OK: 0,
  UNEXPECTED: 1,
  USAGE: 2,
  VALIDATION: 3,
  NOT_FOUND: 4,
  CONFLICT: 5,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

// Stable causes a user can fix in the config (issue #79), documented in
// docs/configuration.md. Removing one or changing its meaning is a breaking
// change; `code` and the exit code stay what they were.
export type ErrorReason =
  | 'env_missing'
  | 'base_url_unresolved'
  | 'spec_http_401_403'
  | 'spec_external_ref'
  | 'filter_no_selector'
  | 'candidate_source_unconfirmed';

// One failing location of a spec, for `--json` output (issue #131)
export type ErrorLocation = { readonly path: string; readonly messages: readonly string[] };

export class OpenapiMcpError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;
  readonly reason: ErrorReason | undefined;
  readonly errors: readonly ErrorLocation[] | undefined;
  // The location `cache promote --source` must name (candidate_source_unconfirmed)
  readonly source: string | undefined;

  constructor(
    code: string,
    message: string,
    exitCode: ExitCode,
    reason?: ErrorReason,
    errors?: readonly ErrorLocation[],
    source?: string,
  ) {
    super(message);
    this.name = 'OpenapiMcpError';
    this.code = code;
    this.exitCode = exitCode;
    this.reason = reason;
    this.errors = errors;
    this.source = source;
  }
}

export const reasonOf = (err: unknown): ErrorReason | undefined =>
  err instanceof OpenapiMcpError ? err.reason : undefined;

// A spec over a budget the served tools are measured against: the tool
// count, the dereferenced nodes, the $ref depth, or the filter work budget. A validation error like
// any other; the mark lets the spec pipeline serve the cached spec when a
// trusted update is over one (docs/spec-updates.md).
const specBudgetErrors = new WeakSet<Error>();

export const specBudgetError = (message: string): OpenapiMcpError => {
  const error = validationError(message);
  specBudgetErrors.add(error);
  return error;
};

export const isSpecBudgetError = (err: unknown): boolean =>
  err instanceof Error && specBudgetErrors.has(err);

export const usageError = (message: string, reason?: ErrorReason): OpenapiMcpError =>
  new OpenapiMcpError('usage', message, EXIT.USAGE, reason);

export const validationError = (message: string, reason?: ErrorReason): OpenapiMcpError =>
  new OpenapiMcpError('validation', message, EXIT.VALIDATION, reason);

// A spec that fails OpenAPI schema validation, with every failing location
export const specValidationError = (
  message: string,
  errors: readonly ErrorLocation[],
): OpenapiMcpError =>
  new OpenapiMcpError('validation', message, EXIT.VALIDATION, undefined, errors);

// A dedicated code for "a namespace-shaped path exists but is not a real
// directory" (a planted file or symlink), distinct from `validationError`.
// It carries the SAME exit code (3) — a single-namespace `cache clear` on
// such a path must still fail exactly as it did before this type split. The
// separate code exists so a caller (the `--all` sweep) can discriminate on
// THIS specific signal by CODE rather than by matching substrings in the
// message, which an attacker-controlled path could otherwise spoof: a path
// containing the literal text "is not a directory" would make an unrelated
// validationError (e.g. an over-budget lock file read) collide with a
// message-based match.
export const cachePathTypeError = (message: string): OpenapiMcpError =>
  new OpenapiMcpError('cache_path_type', message, EXIT.VALIDATION);

// A cache path openapi-mcp will not trust: a directory or file of another user, or a link where
// it keeps a directory or file. Its own code, so a cache read never mistakes it for a damaged
// entry (exit 3 like a validation error)
export const untrustedPathError = (message: string): OpenapiMcpError =>
  new OpenapiMcpError('untrusted_path', message, EXIT.VALIDATION);

export const notFoundError = (message: string): OpenapiMcpError =>
  new OpenapiMcpError('not_found', message, EXIT.NOT_FOUND);

export const conflictError = (message: string): OpenapiMcpError =>
  new OpenapiMcpError('conflict', message, EXIT.CONFLICT);

export type RenderedError = {
  code: string;
  reason?: ErrorReason;
  exitCode: ExitCode;
  message: string;
  errors?: readonly ErrorLocation[];
  source?: string;
  stack?: string;
};

export const renderError = (err: unknown, opts: { verbose: boolean }): RenderedError => {
  if (err instanceof OpenapiMcpError) {
    return {
      code: err.code,
      ...(err.reason === undefined ? {} : { reason: err.reason }),
      exitCode: err.exitCode,
      message: err.message,
      ...(err.errors === undefined ? {} : { errors: err.errors }),
      ...(err.source === undefined ? {} : { source: err.source }),
      ...(opts.verbose && err.stack !== undefined ? { stack: err.stack } : {}),
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? err.stack : undefined;
  return {
    code: 'unexpected',
    exitCode: EXIT.UNEXPECTED,
    message,
    ...(opts.verbose && stack !== undefined ? { stack } : {}),
  };
};
