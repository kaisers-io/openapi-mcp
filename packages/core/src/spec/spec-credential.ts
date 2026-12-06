import { validationError } from '../errors.ts';
import type { ResolvedHeader } from '../http/headers.ts';
import { createRedactor } from '../redact.ts';
import { someDecodedForm } from '../server/execute/response-media.ts';

// The spec host writes the spec text, and it can put the credential it was
// fetched with into it: a portal that fills examples with the caller's key,
// or a host that echoes the Authorization header. Tool titles, descriptions
// and schemas are built from that text, and the accepted document is cached,
// so a spec that holds the credential is refused before either happens
// (docs/security.md, "Secrets"). Checked raw and in every decoded form, as
// serverInfo.title is. The redactor derives what it does for the
// spec-fetch headers everywhere else: the token after the scheme, and for
// Basic the decoded `user:pass` and the password.
export const refuseSpecCredential = (
  document: unknown,
  specHeaders: readonly ResolvedHeader[],
): void => {
  if (specHeaders.length === 0) {
    return;
  }
  const redactor = createRedactor(specHeaders.map((header) => header.value));
  if (
    redactor.scanForSecret(document) ||
    someDecodedForm(document, (form) => redactor.scanForSecret(form))
  ) {
    throw validationError(
      'the spec contains the credential sent with --spec-header-env or --spec-basic-auth-env, so it is not cached, listed or served;' +
        ' ask the spec host for a document without it, and run "openapi-mcp cache clear" if a cached copy holds it',
    );
  }
};
