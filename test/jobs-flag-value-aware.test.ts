/**
 * TD-P1-1: the worker allow-list parser (`--only`) must not keep its own copy
 * of the jobs flag reader. One shared, `--flag=value`-aware reader lives in
 * src/commands/jobs/shared.ts and keeps the bounds check: a flag at the end
 * of argv, an empty value or a flag-looking value refuses, never reads past
 * the array.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFlagArgsValueAware } from '../src/commands/jobs/shared.ts';
import { parseWorkerOnlyNames } from '../src/commands/jobs.ts';

describe('TD-P1-1 parseFlagArgsValueAware', () => {
  test('reads the separate and the equals form', () => {
    expect(parseFlagArgsValueAware(['--only', 'embed'], '--only')).toBe('embed');
    expect(parseFlagArgsValueAware(['--only=embed,sync'], '--only')).toBe('embed,sync');
    expect(parseFlagArgsValueAware(['work'], '--only')).toBeUndefined();
  });

  test('keeps the bounds check: missing, empty or flag-looking values refuse', () => {
    expect(() => parseFlagArgsValueAware(['--only'], '--only')).toThrow('--only');
    expect(() => parseFlagArgsValueAware(['--only='], '--only')).toThrow('--only');
    expect(() => parseFlagArgsValueAware(['--only', '  '], '--only')).toThrow('--only');
    expect(() => parseFlagArgsValueAware(['--only', '--queue'], '--only')).toThrow('--only');
  });

  test('the worker allow-list uses the shared reader, not a private copy', () => {
    // test-reads-source-ok[structural]: pins TD-P1-1 delegation to shared parseFlagArgsValueAware
    const src = readFileSync(join(import.meta.dir, '../src/commands/jobs-worker-flags.ts'), 'utf8');
    expect(src).toContain('parseFlagArgsValueAware');
    expect(src).not.toContain('function parseWorkerFlag');
    expect(parseWorkerOnlyNames(['--only=embed'], {})).toEqual(['embed']);
    expect(() => parseWorkerOnlyNames(['--only'], {})).toThrow('--only requires a non-empty comma-separated job name list');
  });
});
