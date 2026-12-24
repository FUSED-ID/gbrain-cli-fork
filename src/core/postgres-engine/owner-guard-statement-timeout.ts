/**
 * `privacy.owner_guard_statement_timeout_ms`: the statement_timeout on the
 * timeline owner guard read (PostgresEngine.ownerGuardBoundedRead). Integer
 * milliseconds, default 8000, range 1000..60000. A stored value outside the
 * range reads as the default. This is not `search.keyword_statement_timeout_ms`:
 * a search tuning change must not move the write-guard bound.
 *
 * Resolved once per engine connection (file value, else the DB plane, else
 * the default). PGLite sets no statement timeout.
 */
import { requestConfigValue, type BulkConfigReader } from '../config-snapshot.ts';

export const OWNER_GUARD_STATEMENT_TIMEOUT_KEY = 'privacy.owner_guard_statement_timeout_ms';
export const OWNER_GUARD_STATEMENT_TIMEOUT_DEFAULT_MS = 8000;
export const OWNER_GUARD_STATEMENT_TIMEOUT_MIN_MS = 1000;
export const OWNER_GUARD_STATEMENT_TIMEOUT_MAX_MS = 60_000;

/** The configured milliseconds when `raw` is an integer in range, else undefined. */
export function ownerGuardStatementTimeoutMs(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = typeof raw === 'string' ? Number(raw.trim()) : Number(raw);
  return Number.isInteger(n) && n >= OWNER_GUARD_STATEMENT_TIMEOUT_MIN_MS && n <= OWNER_GUARD_STATEMENT_TIMEOUT_MAX_MS ? n : undefined;
}

/** File plane, then DB plane, then the default. */
export function resolveOwnerGuardStatementTimeoutMs(fileValue: unknown, dbValue: unknown): number {
  return ownerGuardStatementTimeoutMs(fileValue) ?? ownerGuardStatementTimeoutMs(dbValue) ?? OWNER_GUARD_STATEMENT_TIMEOUT_DEFAULT_MS;
}

/** `config set` refusal text, or null when the value is valid. */
export function ownerGuardStatementTimeoutValueProblem(value: string): string | null {
  return ownerGuardStatementTimeoutMs(value) !== undefined
    ? null
    : `${OWNER_GUARD_STATEMENT_TIMEOUT_KEY} must be an integer number of milliseconds from ${OWNER_GUARD_STATEMENT_TIMEOUT_MIN_MS} to ${OWNER_GUARD_STATEMENT_TIMEOUT_MAX_MS} (got '${value}'). Nothing was written.`;
}

// engine-sql-ok: one Postgres-only config-row read with the key inlined so the driver describes no parameter (pg-types cache); PGLite sets no statement timeout
export const OWNER_GUARD_STATEMENT_TIMEOUT_CONFIG_SQL = `SELECT value FROM config WHERE key = '${OWNER_GUARD_STATEMENT_TIMEOUT_KEY}'`;

/**
 * The `statement_timeout` setting value (`<ms>ms`) for one engine connection.
 * A config table that cannot be read yet yields the default.
 */
export async function loadOwnerGuardStatementTimeout(
  reader: { executeRaw<T>(sql: string): Promise<T[]> } & BulkConfigReader,
  fileValue: unknown,
): Promise<string> {
  const fileMs = ownerGuardStatementTimeoutMs(fileValue);
  if (fileMs !== undefined) return `${fileMs}ms`;
  const snapshotValue = await requestConfigValue(reader, OWNER_GUARD_STATEMENT_TIMEOUT_KEY);
  const dbValue = snapshotValue !== undefined
    ? snapshotValue
    : (await reader.executeRaw<{ value: string }>(OWNER_GUARD_STATEMENT_TIMEOUT_CONFIG_SQL).catch(() => []))[0]?.value;
  return `${resolveOwnerGuardStatementTimeoutMs(undefined, dbValue)}ms`;
}
