import type { HopRefusal } from '../../http/pinned-dispatcher.ts';
import { pathReadings } from './path-readings.ts';
import { ROUTE_MATCH_BUDGET } from './route-table.ts';
import type { MatchWork, RouteTable } from './route-table.ts';

// The per-hop check the executor hands to the transport. A hop on the API
// (the base origin, within the base path) must resolve to an exposed
// operation, and hop 0 to the tool's own (`bound`). A redirect off the API is
// refused unless the operator opted in with --allow-offsite-redirects; a later
// hop back onto the API is checked again. Every reading of the path counts
// (see pathReadings), and the base is matched in each of its own readings: a
// reading that lands on the API must not reach an excluded operation, and one
// that leaves it is off the API. Only the base exactly as configured puts a
// path on the API; matching it regardless of case can only add a refusal.
// The path of a URL relative to the base, or undefined when it is off the
// API. With `fold`, the base also matches regardless of case.
const relativeToBase = (base: URL, fold: boolean): ((path: string) => string | undefined) => {
  const trimmed = base.pathname.endsWith('/') ? base.pathname.slice(0, -1) : base.pathname;
  const bases = [
    ...new Set([trimmed, ...pathReadings(trimmed).map((path) => (path === '/' ? '' : path))]),
  ];
  return (path: string): string | undefined => {
    const lower = path.toLowerCase();
    const prefix =
      bases.find((candidate) => path === candidate || path.startsWith(`${candidate}/`)) ??
      (fold
        ? bases.find((candidate) => {
            const folded = candidate.toLowerCase();
            return lower === folded || lower.startsWith(`${folded}/`);
          })
        : undefined);
    if (prefix === undefined) {
      return undefined;
    }
    const relative = path.slice(prefix.length);
    return relative === '' ? '/' : relative;
  };
};

// Whether a URL lies on the API: the base origin, and every reading of its
// path within the base path as configured. With several APIs (issue #16), an
// API's credentials go only there, so another API on the same origin never
// gets them.
export const withinApi = (base: URL): ((url: URL) => boolean) => {
  const relativeTo = relativeToBase(base, false);
  return (url) =>
    url.origin === base.origin &&
    pathReadings(url.pathname).every((path) => relativeTo(path) !== undefined);
};

export const hopAuthorizer = (
  routes: RouteTable,
  base: URL,
  bound: string,
  allowOffsiteRedirects: boolean,
): ((url: URL, method: string, hop: number) => HopRefusal | undefined) => {
  const relativeTo = relativeToBase(base, false);
  const anyCase = relativeToBase(base, true);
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
    const written = relativeTo(readings[0] ?? url.pathname);
    if (written === undefined) {
      // Off the API as written: an operator opt-in still never lets a reading
      // that lands on the API, in any case, reach anything but an exposed
      // operation
      const verdict = offsite();
      const reached = readings.some((path) => {
        const relative = anyCase(path);
        return (
          relative !== undefined &&
          routes.authorize(method, relative, undefined, work) !== undefined
        );
      });
      return verdict ?? (reached ? refused : undefined);
    }
    const own = routes.authorize(method, written, hop === 0 ? bound : undefined, work);
    if (own !== undefined) {
      return own === 'shared' ? 'route-overlap' : refused;
    }
    // A reading that leaves the API (an encoded `..` climbing out) is off the
    // API; one that stays, in any case, must not reach an excluded operation
    const verdictFor = (path: string): HopRefusal | undefined => {
      const relative = anyCase(path);
      const verdict = relativeTo(path) === undefined ? offsite() : undefined;
      return (
        verdict ??
        (relative !== undefined &&
        routes.authorize(method, relative, undefined, work) === 'not-exposed'
          ? refused
          : undefined)
      );
    };
    return readings
      .slice(1)
      .map((path) => verdictFor(path))
      .find((verdict) => verdict !== undefined);
  };
};
