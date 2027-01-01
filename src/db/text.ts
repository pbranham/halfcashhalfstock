// Text as Postgres will take it. Neither TEXT nor JSONB accepts the null byte
// (U+0000): one in any string fails the whole write. It is never meaningful in
// display text (copy-paste artifacts in eBay titles and descriptions), so it is
// dropped and the rest of the value kept.

export function dbText<T extends string | null | undefined>(text: T): T {
  return (typeof text === 'string' ? text.replaceAll('\0', '') : text) as T;
}

export function dbJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'string' ? dbText(v) : v));
}
