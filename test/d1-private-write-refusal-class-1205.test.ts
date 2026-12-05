/**
 * A private-page write refusal is a class or a code, not a message prefix.
 * A plain Error that only copies the old text is not a refusal.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import * as routing from '../src/core/private-source-routing.ts';

const MESSAGE = "private-write routing is ARMED: routed page write for 'notes/x' must land in private source 'lg-private' (excluded_people_policy).";

describe('private page write refusal identity', () => {
  test('isPrivatePageWriteRefusal matches the class or a code, not the message', () => {
    expect(routing.isPrivatePageWriteRefusal(new Error(MESSAGE))).toBe(false);
    const coded = new Error('unrelated');
    (coded as Error & { code: string }).code = 'private_page_write_refusal';
    expect(routing.isPrivatePageWriteRefusal(coded)).toBe(true);
    const Ctor = (routing as { PrivatePageWriteRefusalError?: new (message: string) => Error & { code?: string } }).PrivatePageWriteRefusalError;
    expect(typeof Ctor).toBe('function');
    const err = new Ctor!(MESSAGE);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('private_page_write_refusal');
    expect(err.message).toBe(MESSAGE);
    expect(routing.isPrivatePageWriteRefusal(err)).toBe(true);
  });

  test('every private-page refusal throw uses the class', () => {
    const src = readFileSync(join(import.meta.dir, '../src/core/private-source-routing.ts'), 'utf8');
    const plain = src.split('\n').filter((line) => line.includes('private-write routing is ARMED') && line.includes('new Error'));
    expect(plain).toEqual([]);
    expect(src).toContain('new PrivatePageWriteRefusalError(');
  });
});
