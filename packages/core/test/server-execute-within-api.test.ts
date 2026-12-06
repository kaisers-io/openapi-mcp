import { describe, expect, it } from 'vitest';
import { withinApi } from '../src/server/execute/hop-authorizer.ts';

// Issue #16: an API's credentials go only to URLs on that API. With several
// APIs on one origin, every reading of the path must stay within the base.

describe('withinApi', () => {
  const shop = withinApi(new URL('https://api.example.test/shop/v1'));
  const at = (path: string): boolean => shop(new URL(`https://api.example.test${path}`));

  it('accepts the base and paths below it', () => {
    expect(at('/shop/v1')).toBe(true);
    expect(at('/shop/v1/orders/1')).toBe(true);
  });

  it('refuses a path that matches the base only in another letter case', () => {
    expect(at('/SHOP/V1/orders')).toBe(false);
    expect(at('/shop/V1')).toBe(false);
    expect(at('/shop/v1/..%2F..%2FSHOP/v1/orders')).toBe(false);
  });

  it('refuses another API on the same origin, a sibling prefix and another origin', () => {
    expect(at('/crm/v1/contacts')).toBe(false);
    expect(at('/shop/v10/orders')).toBe(false);
    expect(at('/shop')).toBe(false);
    expect(shop(new URL('https://other.example.test/shop/v1/orders'))).toBe(false);
  });

  it('refuses a path that leaves the base in one of its readings', () => {
    expect(at('/shop/v1/..%2F..%2Fcrm/v1')).toBe(false);
    expect(at('/shop/v1/%2e%2e/%2e%2e/crm')).toBe(false);
  });

  it('takes the base path as written, with only the case of hex digits free', () => {
    const doubled = withinApi(new URL('https://api.example.test/shop//v1'));
    expect(doubled(new URL('https://api.example.test/shop//v1/orders'))).toBe(true);
    expect(doubled(new URL('https://api.example.test/shop/v1/orders'))).toBe(false);
    const encoded = withinApi(new URL('https://api.example.test/caf%c3%a9'));
    expect(encoded(new URL('https://api.example.test/caf%C3%A9/orders'))).toBe(true);
    expect(encoded(new URL('https://api.example.test/caf%c3%a9/orders'))).toBe(true);
    expect(encoded(new URL('https://api.example.test/CAF%C3%A9/orders'))).toBe(false);
    expect(encoded(new URL('https://api.example.test/caf%C3%A9x/orders'))).toBe(false);
  });

  it('accepts every path on an API at the origin root', () => {
    const root = withinApi(new URL('https://api.example.test/'));
    expect(root(new URL('https://api.example.test/anything/at/all'))).toBe(true);
    expect(root(new URL('https://api.example.test'))).toBe(true);
  });
});
