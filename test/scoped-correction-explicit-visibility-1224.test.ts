/**
 * On a source the floor makes private, a scoped correction may replace a rule the floor narrowed, but only when the
 * caller did not ask for a visibility. An explicit "world" is compared as given, so it never replaces a private rule.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { captureScopedCorrection } from '../src/core/facts/scoped-correction-capture.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.executeRaw(`UPDATE sources SET config='{}'::jsonb WHERE id='default'`); // not federated: the floor is private
});

const rule = { source_id: 'default', audience_scope: 'world' as const, provenance: 'owner DM', disposition: 'deny' as const, owner_confirmed: true, remote: false as const };
const active = () => engine.executeRaw<{ fact: string; visibility: string }>("SELECT fact, visibility FROM facts WHERE kind='preference' AND expired_at IS NULL ORDER BY id");

test('an explicit world is refused where the floored rule is private', async () => {
  const first = await captureScopedCorrection(engine, { ...rule, claim: 'Never post the weekly report on Friday.' });
  expect(first).toMatchObject({ status: 'created', visibility: 'private' });
  const replaced = await captureScopedCorrection(engine, { ...rule, claim: 'Never post the weekly report on Monday.', visibility: 'world', replaces: first.fact_id! });
  expect(replaced).toMatchObject({ status: 'permission_denied', error_code: 'visibility_mismatch' });
  expect(await active()).toEqual([{ fact: 'Never post the weekly report on Friday.', visibility: 'private' }]);
}, 120_000);

test('without a visibility the floored rule is still replaced', async () => {
  const first = await captureScopedCorrection(engine, { ...rule, claim: 'Never post the weekly report on Friday.' });
  const replaced = await captureScopedCorrection(engine, { ...rule, claim: 'Never post the weekly report on Monday.', replaces: first.fact_id! });
  expect(replaced).toMatchObject({ status: 'superseded', superseded_fact_id: first.fact_id, visibility: 'private' });
  expect(await active()).toEqual([{ fact: 'Never post the weekly report on Monday.', visibility: 'private' }]);
}, 120_000);
