import type { Collection } from 'dexie';
import { sortByName } from '../../lib/sort';

export interface PageResult<T> {
  rows: T[];
  total: number;
}

/**
 * Paginate a Dexie Collection using offset+limit. Dexie internally uses cursor
 * iteration and skips rows without materializing them into memory, so this
 * stays memory-safe for the 1M row targets in spec §40.
 *
 * Runs count() and the offset/limit fetch in parallel — one cursor scan for
 * the count and one for the fetch.
 */
export async function paginateCollection<T>(
  makeCollection: () => Collection<T, string>,
  offset: number,
  limit: number,
): Promise<PageResult<T>> {
  const [rows, total] = await Promise.all([
    makeCollection().offset(offset).limit(limit).toArray(),
    makeCollection().count(),
  ]);
  return { rows, total };
}

/**
 * Like paginateCollection but orders rows by name (case-insensitive, A-Z) before slicing.
 * Loads the matching rows into memory, so use it only for party-sized tables.
 */
export async function paginateByName<T extends { name: string }>(
  makeCollection: () => Collection<T, string>,
  offset: number,
  limit: number,
): Promise<PageResult<T>> {
  const all = sortByName(await makeCollection().toArray());
  return { rows: all.slice(offset, offset + limit), total: all.length };
}

export function matchesText(haystack: string | null | undefined, needle: string): boolean {
  if (!needle) return true;
  if (!haystack) return false;
  return haystack.toLowerCase().includes(needle.toLowerCase());
}
