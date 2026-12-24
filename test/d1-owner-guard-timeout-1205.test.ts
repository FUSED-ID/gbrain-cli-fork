/**
 * The timeline owner guard read has its own statement timeout. It must not
 * inherit search.keyword_statement_timeout_ms, which is a search tuning knob.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KNOWN_CONFIG_KEYS } from '../src/core/config.ts';

const KEY = 'privacy.owner_guard_statement_timeout_ms';

describe('owner guard statement timeout', () => {
  test('the guard read uses its own registered key, default 8000 ms, not the keyword knob', async () => {
    expect(KNOWN_CONFIG_KEYS).toContain(KEY);
    const timeout = await import('../src/core/postgres-engine/owner-guard-statement-timeout.ts');
    expect(timeout.OWNER_GUARD_STATEMENT_TIMEOUT_KEY).toBe(KEY);
    expect(timeout.OWNER_GUARD_STATEMENT_TIMEOUT_KEY).not.toBe('search.keyword_statement_timeout_ms');
    expect(timeout.OWNER_GUARD_STATEMENT_TIMEOUT_DEFAULT_MS).toBe(8000);
    expect(timeout.resolveOwnerGuardStatementTimeoutMs(undefined, undefined)).toBe(8000);
    expect(timeout.resolveOwnerGuardStatementTimeoutMs(2500, 1000)).toBe(2500);
    expect(timeout.resolveOwnerGuardStatementTimeoutMs(undefined, '1500')).toBe(1500);
    expect(timeout.resolveOwnerGuardStatementTimeoutMs('', 'nope')).toBe(8000);
    expect(timeout.resolveOwnerGuardStatementTimeoutMs(500, undefined)).toBe(8000);

    const root = join(import.meta.dir, '..');
    const engine = readFileSync(join(root, 'src/core/postgres-engine.ts'), 'utf8');
    const routing = readFileSync(join(root, 'src/core/private-source-routing.ts'), 'utf8');
    const guardStart = engine.indexOf('async ownerGuardBoundedRead');
    expect(guardStart).toBeGreaterThan(0);
    const guardBody = engine.slice(guardStart, guardStart + 700);
    expect(guardBody).toContain('loadOwnerGuardStatementTimeout');
    expect(guardBody).not.toContain('keywordStatementTimeout');
    expect(guardBody).not.toContain('keyword_statement_timeout_ms');
    const keywordStart = engine.indexOf('async keywordBoundedRead');
    expect(engine.slice(keywordStart, keywordStart + 400)).toContain('keywordStatementTimeoutSetting');
    const readerStart = routing.indexOf('function readOwnerIdentities');
    expect(routing.slice(readerStart, readerStart + 900)).toContain('ownerGuardBoundedRead');
  });
});
