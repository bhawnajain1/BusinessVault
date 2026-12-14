import { describe, expect, it } from 'vitest';
import { compareNames, sortByName } from './sort';

describe('sortByName', () => {
  it('sorts ascending, ignoring case and leading spaces, with numbers in natural order', () => {
    const rows = [{ name: 'zeta' }, { name: 'Beta' }, { name: ' alpha' }, { name: 'Shop 10' }, { name: 'shop 2' }];
    expect(sortByName(rows).map((r) => r.name)).toEqual([' alpha', 'Beta', 'shop 2', 'Shop 10', 'zeta']);
  });
  it('does not mutate its input and tolerates missing names', () => {
    const rows = [{ name: 'b' }, { name: 'a' }];
    sortByName(rows);
    expect(rows[0].name).toBe('b');
    expect(compareNames(undefined, 'a')).toBeLessThan(0);
  });
});
