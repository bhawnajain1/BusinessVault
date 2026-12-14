const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/** Case-insensitive ascending comparison of two names (A-Z, "Item 2" before "Item 10"). */
export function compareNames(a: string | null | undefined, b: string | null | undefined): number {
  return collator.compare((a ?? '').trim(), (b ?? '').trim());
}

/** Returns a new array of named rows (customers, suppliers, ...) sorted by name ascending. */
export function sortByName<T extends { name: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => compareNames(a.name, b.name));
}
