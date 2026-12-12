/**
 * Parses an optional integer query parameter. Non-numeric input falls back to the default instead
 * of propagating `NaN` (which silently turned SQLite `LIMIT` and array slicing into empty results).
 */
export function parseIntQuery(
  raw: string | undefined,
  fallback: number,
  bounds: { min?: number; max?: number } = {},
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  let value = Math.floor(parsed);
  if (bounds.min !== undefined) value = Math.max(bounds.min, value);
  if (bounds.max !== undefined) value = Math.min(bounds.max, value);
  return value;
}

/** Same as `parseIntQuery` but returns `undefined` when the parameter is absent or invalid. */
export function parseOptionalIntQuery(
  raw: string | undefined,
  bounds: { min?: number; max?: number } = {},
): number | undefined {
  const value = parseIntQuery(raw, Number.NaN, bounds);
  return Number.isNaN(value) ? undefined : value;
}
