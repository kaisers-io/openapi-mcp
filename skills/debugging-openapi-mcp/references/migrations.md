# Migrations

How to move a server entry from an older `openapi-mcp` version to a newer one. Details:
[CHANGELOG.md](https://github.com/kaisers-io/openapi-mcp/blob/main/CHANGELOG.md).

## Contents

- [Procedure](#procedure)
- [Changes the CLI reports](#changes-the-cli-reports)
- [Changes without an error](#changes-without-an-error)

## Procedure

1. Read every section between the configured and the target version in the CHANGELOG at the
   target tag. The tables below cover the changes that touch a server entry.
2. Run the old and the new version with the entry's spec and filter options, each with a
   throwaway home (`HOME="$(mktemp -d)"`, Windows: `USERPROFILE`). The old version needs its
   old patterns:

   ```sh
   npx -y @kaisers-io/openapi-mcp@OLD --json tools --spec <spec> <filters>
   npx -y @kaisers-io/openapi-mcp@NEW --json tools --spec <spec> <filters> --strict-filters
   ```

3. Compare the tool names of the two runs and show the user what the update adds or removes.
   "Keep what it may do" means the same tool names. If the old version cannot run, say that
   you could not compare, instead of claiming the set is unchanged.
4. Apply the changes below, run `CLI --json check` with the new version, and show the new
   entry before writing it.
5. Give your answer a section "Changes without an error" with one line for every row of that
   table between the two versions, even when the tool names did not change:

   ```
   - 0.5.0, selectors ignore letter case: no effect here, the tool names are the same
   ```

## Changes the CLI reports

The new version stops with an error that names the replacement. Apply it.

| Version | Old | New |
|---|---|---|
| Unreleased | a spec fetched with `--spec-header-env` or `--spec-basic-auth-env` whose text holds that credential, or a part of it with 16 or more characters; the start fails with `the spec contains the credential sent with --spec-header-env or --spec-basic-auth-env` | the API owner serves a spec without the credential; a header that is no secret (an API version) can be left out of the spec fetch if the host does not need it; then `cache clear --spec <url> --cache-key <name>` if a cached copy holds it |
| Unreleased | `--deny "method:*"` or `--deny "route:* /**"`; the start stops with `which is not a standard method and no operation in the spec declares` | `--deny "path:/**"` to deny every operation, or one `--deny` per method, such as `--deny "method:delete"`; `*` is never a method wildcard |
| Unreleased | `--deny "method:*"` or `--deny "route:* /**"`; the start stops with `filter pattern takes one method and no wildcard` | `--deny "path:/**"` to deny every operation, or one `--deny` per method, such as `--deny "method:delete"`; `*` is never a method wildcard |
| Unreleased | `--uploads` or `--image-responses file` with `--http-auth oauth` and no `--http-host` (or a loopback one); the server stops with `--uploads cannot be used with --http-auth oauth` or `--image-responses file cannot be used with --http-auth oauth` | drop `--uploads` (binary fields take base64) and use `--image-responses inline`; keep the folders for stdio or static-token `--http` |
| Unreleased | `--uploads` or `--image-responses file` with `--http-auth oauth` and no `--http-host` (or a loopback one); the server stops with `--uploads cannot be used with --http-auth oauth; binary fields take base64` or `--image-responses file cannot be used with --http-auth oauth; use --image-responses inline` | drop `--uploads` (binary fields take base64) and use `--image-responses inline`; keep the folders for stdio or static-token `--http` |
| Unreleased | a YAML spec with two keys in one mapping that become the same name, such as `200` and `"200"`, or a key that is a list, a mapping or an alias; the spec now stops with `Map keys must be unique` or `Map keys must be scalars` and the line and column | keep one of the two keys, or write the key as a plain string, in the spec or in a corrected copy |
| Unreleased | a YAML spec with one of the YAML 1.1 tags `!!omap`, `!!set`, `!!pairs`, `!!binary`, `!!timestamp` or `!!merge`; the spec now stops with `Unresolved tag` and the line and column | remove the tag (a plain mapping, list or string), or write out what `!!merge` merged, in the spec or in a corrected copy |
| 0.8.2 | a credential (`--header-env`, `--basic-auth-env`, `--spec-header-env`, the OAuth2 access token) over `http://` to `localhost` or `*.localhost` that resolves to an address that is not loopback; calls fail with `not allowed by the egress policy`, a spec fetch with `resolves to the non-loopback address` | make the name resolve to `127.0.0.1` or `::1`, or use `https://`; `--allow-insecure-http` only if the user agrees |
| 0.8.2 | an `http://localhost` `--upstream-oauth-token-url`, or an `http://localhost` `--oauth-issuer`, where `localhost` resolves to an address that is not loopback | make `localhost` resolve to `127.0.0.1` or `::1`, or use `https://`; no flag overrides this |
| 0.8.1 | a spec URL with `--upstream-oauth-*` and no `--base-url` (also with `--upstream-oauth-token-url`) | add `--base-url <API base URL>`; take it from the spec's `servers` and ask the user to confirm it |
| 0.7.1 | a spec URL with `--header-env` or `--basic-auth-env` and no `--base-url` | add `--base-url <API base URL>`; take it from the spec's `servers` and ask the user to confirm it |
| 0.7.1 | `--spec-header-env` with an `http://` spec URL to a host that is not loopback | an `https://` spec URL; `--allow-insecure-http` only if the spec has no other address and the user agrees |
| 0.7.0 | `--api execute=<source>` | another API name: `execute` is reserved, like `call` and `search` |
| 0.5.0 | `--deny "DELETE /**"` | `--deny "method:delete"` |
| 0.5.0 | `--allow "GET /orders/**"` | `--allow "route:GET /orders/**"` |
| 0.5.0 | `--allow "**"` | `--allow "operationId:*"` (the same operations); `path:/**` also exposes operations without an operationId |
| 0.5.0 | `--allow "read*"` | `--allow "operationId:read*"` |

## Changes without an error

These change behavior silently. Check each one that applies and tell the user.

| Version | Change | What to do |
|---|---|---|
| Unreleased | A pagination hint is `next: null` when its next link (`Link` header or JSON:API `links.next`) holds a registered secret, literally or decoded. | Nothing in the config. |
| Unreleased | A response `pattern` with any inline modifier group (`(?m:...)`, `(?s:...)`, `(?-m:...)`) is no longer in the output schema; the field description ends with `Pattern (not enforced): <pattern>`. Neither the server nor the client checks it. | Nothing in the config. |
| Unreleased | In OAuth mode without `--oauth-required-scope`, the startup warning that every token for the audience grants every tool appears on every bind address, also on loopback. | Nothing in the config. Add `--oauth-required-scope` if only some tokens should get the tools. |
| Unreleased | A redirect to a path that matches the API base path only in another letter case counts as leaving the API: it fails with `redirected outside the API base URL`, and with `--allow-offsite-redirects` it is sent without the API's credentials. | Nothing in the config, unless calls now fail this way: then spell `--base-url` (or the API's base URL) as the API redirects to. |
| Unreleased | A redirect to a path that matches the API base path only in another spelling (letter case, repeated slashes, dot segments, escapes; the case of `%XX` hex digits still counts as the same) counts as leaving the API: it fails with `redirected outside the API base URL`. With `--allow-offsite-redirects` it is followed; with several APIs it is sent without that API's credentials, with one API the same-origin hop keeps them. A path that folds to an excluded operation through upper case (`ſ` as `s`) is refused too. | Nothing in the config, unless calls now fail this way: then spell `--base-url` (or the API's `--base-url name=`) as the API redirects to. |
| Unreleased | A spec URL that later serves the same spec from another location keeps the accepted location, which a relative or missing server URL resolves against, and warns `the spec source now answers from`. | Nothing in the config. If the user confirms the new location, `openapi-mcp cache clear --spec <url>`, or one run with `--trust-spec-updates`; `--base-url` fixes the API base for good. |
| Unreleased | A spec URL that later answers from another location keeps the accepted location, which a relative or missing server URL resolves against, and warns `the spec source now answers from`. A changed spec from there waits as a candidate with its location; `cache promote` accepts both. An older version reports an entry whose candidate records a location as unusable. | Nothing in the config. For the same spec, after the user confirms the new location: `openapi-mcp cache refresh --spec <url> --trust-spec-updates` (with the entry's `--cache-key`). Before going back to an older version, `openapi-mcp cache clear --spec <url>`. `--base-url` fixes the API base for good. |
| Unreleased | A spec URL that later answers from another location keeps the accepted location, which a relative or missing server URL resolves against, and warns `the spec source now answers from`. A changed spec from there waits as a candidate with its location; `cache promote` accepts both. An older version reports an entry whose candidate records a location as unusable. | Nothing in the config. For the same spec, after the user confirms the new location and a plain `openapi-mcp cache refresh --spec <url>` shows `candidate: none`: the same command with `--trust-spec-updates` (with the entry's `--cache-key`). Before going back to an older version, `openapi-mcp cache clear --spec <url>`. `--base-url` fixes the API base for good. |
| Unreleased | A spec URL that later answers from another location keeps the accepted location, which a relative or missing server URL resolves against, and warns `the spec source now answers from`. A changed spec from there waits as a candidate with its location; `cache promote` accepts both only with `--source <location>` and otherwise stops with `the waiting candidate moves the document location`. An older version reports an entry whose candidate records a location as unusable. | Nothing in the config. For the same spec, after the user confirms the new location and a plain `openapi-mcp cache refresh --spec <url>` shows `candidate: none`: the same command with `--trust-spec-updates` (with the entry's `--cache-key`). Before going back to an older version, `openapi-mcp cache clear --spec <url>`. `--base-url` fixes the API base for good. |
| 0.12.0 | The server sends a title, the spec's `info.title` (with several APIs, their names joined by ", "). The Codex desktop app shows it under Sources instead of "openapi-mcp". | Nothing in the config. `--server-title` sets another title. |
| 0.12.0 | An XML response (`application/xml`, `application/...+xml`) comes back as text; it was a tool error. YAML stays unsupported. | Nothing in the config. An operation the user kept off the allow list for this reason can be allowed now. |
| 0.12.0 | Three messages changed: the output schema mismatch adds a hint to the call log, `tools` names `check` for a serve option, and a private `servers` address from the spec is no longer called a "redirect target". | Nothing in the config. Update scripts that match the old texts. |
| 0.12.0 | `--spec-basic-auth-env USER_ENV:PASSWORD_ENV` builds a spec fetch's Basic header. The messages about spec credentials now name both flags. | If a start script builds `Basic <base64>` for `--spec-header-env`, offer to replace it with the new flag; nothing else changes. |
| 0.12.0 | A spec validation error lists every failing location (`at N locations:`), without the `oneOf` lines, and ends with a hint to OpenAPI Overlays; `--json` adds `error.errors`. | Nothing in the config. Update scripts that match the old text. |
| 0.11.0 | Spaces around a `--header-env` or `--spec-header-env` value are dropped when the server reads it. The HTTP client dropped them when it sent the header, so requests do not change. | Nothing in the config. |
| 0.10.0 | An operation whose `multipart/form-data` body has an object part, such as the metadata next to a file, is a tool now and sends that part as JSON; it was omitted. An Encoding Object that only names a part's `contentType` no longer omits a multipart operation either. | Compare the tool names of both versions; `--deny` such an operation if the user does not want it. |
| 0.9.1 | More results that echo a registered secret are withheld: a secret three levels deep in JSON escapes inside a string of a JSON body, on a structured result, a text result and an error excerpt. | Nothing in the config. |
| 0.9.0 | An operation whose input schema has an `enum` or `const` next to a constraint that every listed value meets (such as `maxLength`) is a tool now; it was omitted. | Compare the tool names of both versions; `--deny` such an operation if the user does not want it. |
| 0.9.0 | An operation whose form-urlencoded body has an Encoding Object with `style: deepObject` and `explode: true` on an object of scalars is a tool now; it was omitted. | Compare the tool names of both versions; `--deny` such an operation if the user does not want it. |
| 0.9.0 | With `--omit-unsupported-parameters`, an operation is omitted when a kept query parameter differs from a left-out one only by the number in brackets, such as `a[1]` and `a[0]`. | Compare the tool names of both versions; `tools` names the operation under `notExposed`. |
| 0.9.0 | An operation whose request body declares OAS 3.2 `prefixEncoding` or `itemEncoding` is omitted now; the server ignored them before. | Compare the tool names of both versions; `tools` names the operation under `notExposed`. The spec needs a change. |
| 0.8.2 | With `--trust-spec-updates`, a refreshed spec over the tool, node, `$ref` depth or filter work budget keeps the last accepted spec serving, with the `spec refresh failed` warning, instead of stopping the server. | Nothing in the config. Tell the user the spec no longer updates until the filters or the spec change. |
| 0.8.2 | Descriptions and other spec prose lose zero-width spaces, word joiners, byte order marks, Unicode tag characters and the variation selector supplement. Names and values keep them; `--json` output escapes them as `\uXXXX`. | Nothing in the config. |
| 0.8.2 | IPv6 addresses that carry a link-local or metadata IPv4 address (IPv4-compatible, SIIT, 6to4, Teredo) are refused like that IPv4 address, `--allow-private-network` included. | Nothing in the config. Use another address of the API. |
| 0.8.2 | A response `pattern` that turns on `i` in an inline group (`(?i:...)`) is no longer in the output schema; the field description ends with `Pattern (not enforced): <pattern>`. | Nothing in the config. |
| 0.8.1 | A response `pattern` with quantifiers side by side that can match the same characters (`^\d*\.?\d+$`, `.*:.*`), or without `^` and with something that can fail after an unbounded quantifier (`\s+$`), is no longer in the output schema; the field description ends with `Pattern (not enforced): <pattern>`. Neither the server nor the client checks it. | Nothing in the config. |
| 0.8.1 | A response `format: url` is no longer in the output schema; the field description ends with `Format (not enforced): url`. A response value that is not a URL is no longer an error. | Nothing in the config. |
| 0.8.1 | More results that echo a registered secret are withheld: an escaped or entity-encoded secret in a structured result, a `_fields` selection or a response header (the header is dropped), JSON inside a JSON string, and a digit-only secret of more than 15 digits as a JSON number. | Nothing in the config. |
| 0.8.1 | A `_fields` selection over a response with many escaped control characters, lone surrogates or multi-byte characters can now fail with the "more than twice the size of the response" error where it was accepted before. | Nothing in the config. The agent selects fewer or narrower fields. |
| 0.8.0 | A response `pattern` that nests quantifiers or that RE2 cannot run no longer withholds the output schema. Only that keyword is left out; the field description ends with `Pattern (not enforced): <pattern>`. The server checks the other patterns with RE2. | Nothing in the config. `tools` no longer shows `outputSchemaWithheld` for such a tool. |
| 0.7.1 | An operation with a control or bidirectional-override character in a parameter or property name, `enum`, `const`, `pattern` or `format` of its input schema is no longer a tool. | Compare the tool names of both versions; `tools` names the operation under `notExposed`. The spec needs a change. |
| 0.7.1 | A tool gets no output schema and returns text when its response schema has such a character, or a `pattern` with more than 64 ways to split a match, such as `^([a-z0-9]{1,63}\.?){1,8}$`. | Nothing in the config. |
| 0.7.1 | `--allow-private-network` no longer admits link-local addresses (`169.254.0.0/16`, `fe80::/10`). Calls to them fail with `not allowed by the egress policy`. | No flag admits them. Ask the user for an address of the API outside these ranges. |
| 0.7.1 | A `_fields` selection larger than twice the response plus 64 KiB fails with an error. | Nothing in the config. The agent selects fewer fields. |
| 0.7.1 | A refreshed spec over the 64 MiB cache budget keeps the last accepted spec serving, with the `spec refresh failed` warning, instead of stopping the command. | Nothing in the config. Tell the user the spec no longer updates. |
| 0.7.1 | More results that echo a registered secret are withheld: a secret as a JSON number, in other JSON escapes (`\u0026`) or as markup entities (`&amp;`). | Nothing in the config. |
| 0.7.0 | Every tool mode lists one more tool, `execute_code`: it runs a short program the agent writes, over read-only operations only. Host permissions stored by tool name see a new tool. | Nothing in the config. `--no-execute` keeps the earlier tool list. |
| 0.7.0 | The 512-tool limit counts the tools that are built, not the operations the filters pass: an operation omitted as not supported no longer counts. | Nothing in the config. A filter set that failed with `exceeds the 512-tool budget` may start now; run `CLI --json check`. |
| 0.6.1 | A `HEAD` operation whose `GET` on the same path is not exposed is no longer a tool; its calls were always refused. | Nothing in the config; allow the `GET` too if the user needs the `HEAD`. |
| 0.6.0 | `--tool-mode auto` also picks `discover` when the tool definitions take more than 40,000 bytes. | Run `CLI --json check`; if it now reports `discover` and the user wants approval per tool, set `--tool-mode per-operation`. |
| 0.5.0 | Every selector ignores letter case. In `operationId:`, `name:` and `tag:` patterns, `*` also matches `/`. | Compare the tools of both versions; an `--allow` can expose more, a `--deny` can exclude more. |
| 0.5.0 | A redirect that leaves the API base URL, or goes to a path with no operation, is not followed. | If the API redirects to another host, for example for downloads, add `--allow-offsite-redirects` after the user agrees. |
| 0.5.0 | `describe_operation` leaves out the output schema unless the agent asks for it. | Nothing in the config. |
| 0.4.0 | Some generated tool names changed (only `A-Z a-z 0-9 _ -`; `repos.get` became `repos_get`). | Host permissions stored by tool name need approval again. |
| 0.4.0 | `--timeout` no longer covers API calls. | Move a raised `--timeout` meant for slow API calls to `--request-timeout`. |
| 0.4.0 | New limits: `--max-concurrency 16`, `--rate-limit 120/1m`. | Raise them only if calls fail with `overloaded` or `rate_limited`. |

Versions before 0.4.0 have no migration notes. Read their CHANGELOG sections.
