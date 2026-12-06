import { z } from 'zod';
import type { OpenapiVersion } from '../spec/validate.ts';

// A literal, not a range: an entry written by any other version is unreadable
// by construction, which surfaces as a corrupt entry rather than a partially
// understood one.
//
// RULE: every change to how a spec is PROCESSED before it is cached (parsing,
// validation (meta-schema, checkRefs), dereferencing, normalisation —
// anything that changes the stored document, or whether it is accepted at
// all, for the same source bytes) must bump this constant. Unchanged source
// bytes are not parsed or validated again while their entry is current
// (reusableAcceptedDocument in spec/pipeline.ts,
// kaisers-io/openapi-mcp-archive#76), so a new validation rule reaches existing
// entries only through a bump. An unchanged source is never rewritten while its
// entry is current (a 304 keeps the entry, and since
// kaisers-io/openapi-mcp-archive#75 a 200 with identical bytes only refreshes
// fetchedAt/validators), so a version bump is the ONLY thing that makes
// existing entries pick up new processing: the pipeline revalidates an older
// entry without validators and rewrites it in full (the bookkeeping-only path
// is skipped for it).
//
// Version 2 (issue kaisers-io/openapi-mcp-archive#89): the persisted spec
// object is the validated SOURCE document, no longer its dereferenced form.
// Version 1 entries stay readable (LEGACY_CACHE_META_SCHEMA_VERSION): their
// dereferenced document is still a valid spec, and an unchanged source is
// rewritten in the version 2 form — the approval it records is of the source
// bytes, which are compared by hash. Anything else stays unreadable.
export const CACHE_META_SCHEMA_VERSION = 2;
export const LEGACY_CACHE_META_SCHEMA_VERSION = 1;

// Content hashes are sha256 hex digests produced by the store from the exact
// persisted bytes
const CONTENT_HASH_RE = /^[0-9a-f]{64}$/u;

// ETag and Last-Modified come back from a remote server and are replayed as
// request headers on the next revalidation: bound them to printable ASCII and
// 1–256 chars so a stored validator can never carry a header-injection
// sequence. Shared with fetch.ts's readValidator so the drop rule and the
// persisted schema can never diverge.
export const VALIDATOR_RE = /^[ -~]{1,256}$/u;

// The same charset parseCacheKey enforces; revalidated here because
// meta.json is untrusted input on the way back in
const CACHE_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/u;

const DISPLAY_SOURCE_MAX = 2048;
const VALIDATOR_MAX = 256;
const TEXT_MAX = 256;

// The optional members are declared "?: string | undefined" because the repo
// compiles with exactOptionalPropertyTypes: zod infers "string | undefined" for
// an .optional() field, and the narrower "?: string" form makes the
// z.ZodType<CacheMeta> annotation below fail with TS2375.
// ONE nested member rather than two independently optional hashes. Two
// independent optional hashes would admit a schema-valid file carrying exactly
// one of them, and promotion would have to either reject that half-present
// state or fill the gap from the accepted entry's source hash — the latter
// recording a promoted baseline whose provenance was that of the document it
// replaced. Nesting makes "a candidate
// is waiting" all-or-none by construction. Title and version live here too, so
// promotion no longer has to recover them from the document it is promoting.
export type CacheCandidate = {
  contentHash: string;
  sourceContentHash: string;
  title: string;
  specVersion: string;
  // The location the candidate was fetched from, present only when it differs
  // from the accepted displaySource; promotion adopts it with the bytes
  displaySource?: string | undefined;
};

export type CacheMeta = {
  schemaVersion: number;
  displaySource: string;
  cacheKey?: string | undefined;
  // These describe the MOST RECENTLY FETCHED representation, whichever
  // slot it landed in — so a candidate write updates them, and a later 304
  // means "that representation is still current" and must preserve both slots
  etag?: string | undefined;
  lastModified?: string | undefined;
  fetchedAt: number;
  // Sha256 of the persisted accepted bytes, which is also its object filename
  acceptedContentHash: string;
  // Sha256 of the SOURCE text those bytes were derived from
  sourceContentHash: string;
  candidate?: CacheCandidate | undefined;
  title: string;
  specVersion: string;
  // Info.version is NOT the OpenAPI version: normalizeSpec needs the 3.0/3.1/3.2
  // discriminator, and persisting it is what lets a cache hit skip revalidation
  openapiVersion: OpenapiVersion;
};

const zContentHash = z.string().regex(CONTENT_HASH_RE);
const zValidator = z.string().min(1).max(VALIDATOR_MAX).regex(VALIDATOR_RE);

// The largest value new Date(x).toISOString() renders: new
// Date(Number.MAX_SAFE_INTEGER).toISOString() throws RangeError, so bounding
// fetchedAt at MAX_SAFE_INTEGER instead would admit metadata that crashes
// "cache list" while printing it.
export const FETCHED_AT_MAX = 8_640_000_000_000_000;

const zCandidate = z.strictObject({
  contentHash: zContentHash,
  sourceContentHash: zContentHash,
  title: z.string().max(TEXT_MAX),
  specVersion: z.string().max(TEXT_MAX),
  displaySource: z.string().min(1).max(DISPLAY_SOURCE_MAX).optional(),
});

// A strict object, not a loose one: an unknown key means the file was written
// by something this build does not understand, and guessing is the failure
// mode this schema exists to prevent by failing closed instead.
export const zCacheMeta: z.ZodType<CacheMeta> = z.strictObject({
  schemaVersion: z.union([
    z.literal(CACHE_META_SCHEMA_VERSION),
    z.literal(LEGACY_CACHE_META_SCHEMA_VERSION),
  ]),
  // Always the redacted origin + path form; enforced again on write
  displaySource: z.string().min(1).max(DISPLAY_SOURCE_MAX),
  cacheKey: z.string().regex(CACHE_KEY_RE).optional(),
  etag: zValidator.optional(),
  lastModified: zValidator.optional(),
  // The Date limit, not MAX_SAFE_INTEGER — a schema-valid entry must always
  // be renderable by cache list
  fetchedAt: z.number().int().nonnegative().max(FETCHED_AT_MAX),
  acceptedContentHash: zContentHash,
  sourceContentHash: zContentHash,
  candidate: zCandidate.optional(),
  title: z.string().max(TEXT_MAX),
  specVersion: z.string().max(TEXT_MAX),
  // Exactly the OpenapiVersion union, not a free string: a cache hit does not
  // revalidate, so this value alone decides which normalize rules apply
  openapiVersion: z.enum(['3.0', '3.1', '3.2']),
});

export const CACHE_TEXT_MAX = TEXT_MAX;

// Exported so cache/store.ts's summarize() can bound the sanitized
// displaySource it copies into a CacheEntrySummary at the same length this
// schema enforces on write, rather than a magic number of its own.
export const CACHE_DISPLAY_SOURCE_MAX = DISPLAY_SOURCE_MAX;
