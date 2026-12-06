import type { HopRefusal } from '../../http/pinned-dispatcher.ts';
import { foldCase, pathReadings } from './path-readings.ts';
import { ROUTE_MATCH_BUDGET } from './route-table.ts';
import type { MatchWork, RouteTable } from './route-table.ts';

// The per-hop check the executor hands to the transport. A hop on the API
// (the base origin, within the base path) must resolve to an exposed
// operation, and hop 0 to the tool's own (`bound`). A redirect off the API is
// refused unless the operator opted in with --allow-offsite-redirects; a later
// hop back onto the API is checked again.
//
// Only the path as written, under the base path as written, puts a hop on the
// API; the one spelling the two may differ in is the case of `%XX` hex digits
// (RFC 3986 §6.2.2.1). Every other reading of the path (see pathReadings), in
// the base path's own readings and regardless of case, can only add a
// refusal: a reading that lands on the API must not reach an excluded
// operation, and one that leaves it is off the API.
const HEX_RE = /%[\da-f]{2}/giu;
const upperHex = (path: string): string =>
  path.replaceAll(HEX_RE, (escape) => escape.toUpperCase());
const trimmedBase = (base: URL): string =>
  base.pathname.endsWith('/') ? base.pathname.slice(0, -1) : base.pathname;
const relativeAt = (path: string, prefix: string): string | undefined => {
  if (path !== prefix && !path.startsWith(`${prefix}/`)) {
    return undefined;
  }
  const relative = path.slice(prefix.length);
  return relative === '' ? '/' : relative;
};

// The written path relative to the written base, or undefined when it is off
// the API. Upper-casing hex digits keeps the length, so the slice lines up.
const writtenRelative = (base: URL): ((path: string) => string | undefined) => {
  const prefix = upperHex(trimmedBase(base));
  return (path) => {
    const found = relativeAt(upperHex(path), prefix) !== undefined;
    return found ? path.slice(prefix.length) || '/' : undefined;
  };
};

const baseReadings = (base: URL): string[] => {
  const trimmed = trimmedBase(base);
  return [
    ...new Set(
      [trimmed, ...pathReadings(trimmed).map((path) => (path === '/' ? '' : path))].map((path) =>
        upperHex(path),
      ),
    ),
  ];
};

// Whether a reading stays within one of the base path's readings. It can
// only refuse: a reading outside all of them leaves the API.
const staysWithin = (base: URL): ((path: string) => boolean) => {
  const bases = baseReadings(base);
  return (path) => {
    const written = upperHex(path);
    return bases.some((prefix) => relativeAt(written, prefix) !== undefined);
  };
};

// Every path relative to a base reading that the reading matches regardless
// of case, segment by segment, so a fold that changes the length (`İ`) cannot
// misalign the rest. It can only add refusals.
const foldedRelatives = (base: URL): ((path: string) => string[]) => {
  const bases = baseReadings(base).map((prefix) =>
    prefix.split('/').map((segment) => foldCase(segment)),
  );
  return (path) => {
    const parts = path.split('/');
    const folded = parts.map((segment) => foldCase(upperHex(segment)));
    return bases
      .filter(
        (own) => own.length <= parts.length && own.every((segment, at) => segment === folded[at]),
      )
      .map((own) => `/${parts.slice(own.length).join('/')}`);
  };
};

// Whether a URL lies on the API: the base origin, the path as written under
// the base path as written, and every other reading of it within the base
// path. With several APIs (issue #16), an API's credentials go only there, so
// another API on the same origin never gets them.
export const withinApi = (base: URL): ((url: URL) => boolean) => {
  const written = writtenRelative(base);
  const stays = staysWithin(base);
  return (url) =>
    url.origin === base.origin &&
    written(url.pathname) !== undefined &&
    pathReadings(url.pathname).every((path) => stays(path));
};

export const hopAuthorizer = (
  routes: RouteTable,
  base: URL,
  bound: string,
  allowOffsiteRedirects: boolean,
): ((url: URL, method: string, hop: number) => HopRefusal | undefined) => {
  const writtenTo = writtenRelative(base);
  const stays = staysWithin(base);
  const anyCase = foldedRelatives(base);
  return (url, method, hop) => {
    const work: MatchWork = { remaining: ROUTE_MATCH_BUDGET };
    const refused = hop === 0 ? 'route-refused' : 'redirect-refused';
    const offsite = (): HopRefusal | undefined => {
      if (hop === 0) {
        return 'route-refused';
      }
      return allowOffsiteRedirects ? undefined : 'redirect-offsite';
    };
    if (url.origin !== base.origin) {
      return offsite();
    }
    const readings = pathReadings(url.pathname);
    const written = writtenTo(url.pathname);
    if (written === undefined) {
      // Off the API as written: an operator opt-in still never lets a reading
      // that lands on the API, in any case, reach anything but an exposed
      // operation
      const verdict = offsite();
      const reached = readings.some((path) =>
        anyCase(path).some(
          (relative) => routes.authorize(method, relative, undefined, work) !== undefined,
        ),
      );
      return verdict ?? (reached ? refused : undefined);
    }
    const own = routes.authorize(method, written, hop === 0 ? bound : undefined, work);
    if (own !== undefined) {
      return own === 'shared' ? 'route-overlap' : refused;
    }
    // A reading that leaves the API (an encoded `..` climbing out) is off the
    // API; one that stays, in any case, must not reach an excluded operation
    const verdictFor = (path: string): HopRefusal | undefined =>
      (stays(path) ? undefined : offsite()) ??
      (anyCase(path).some(
        (relative) => routes.authorize(method, relative, undefined, work) === 'not-exposed',
      )
        ? refused
        : undefined);
    return readings
      .slice(1)
      .map((path) => verdictFor(path))
      .find((verdict) => verdict !== undefined);
  };
};
