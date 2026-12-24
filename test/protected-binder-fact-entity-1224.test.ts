/**
 * LGV ruling 2026-11-24, facts ABOUT a protected Binder page taken from other text: the conversation extractor (both
 * publication routes) and the scoped rule writers store none, as write-single.ts and fence-write.ts already do. The
 * other facts of the same conversation are stored, and with the guard off everything is stored as before.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { checkStagedWriteGate, publishConversationFacts } from '../src/core/facts/conversation-publication.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { saveScopedCorrection } from '../src/core/facts/rule-resolution.ts';
import { captureScopedCorrection } from '../src/core/facts/scoped-correction-capture.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const GUARD = 'GBRAIN_PROTECTED_BINDER_GUARD';
const SKIP = 'protected_binder_page';
const BINDER = 'docs/binder-gbrain-conops-doc-family-2026-12-24-entity';
const TALK = 'meetings/2026-12-24-binder-talk';
const TRANSCRIPT = ['**Alice Example:** Is the Binder page still the current one?', '**Bob Example:** Yes, and I will send the plan on Thursday.',
  '**Alice Example:** Good, then the review can go ahead.', ''].join('\n');
const fact = (text: string, entity: string | null) => ({ fact: text, kind: 'fact', entity_slug: entity, source: 'test', source_session: null, confidence: 1, notability: 'high' }) as ExtractedFact;
const ABOUT = 'The Binder page is the current one', OTHER = 'Bob Example sends the plan on Thursday';
const extract = (engine: BrainEngine) => runExtractConversationFactsCore(engine, { sourceId: 'default', slugs: [TALK], sleepMs: 0, overrideDisabled: true,
  extractor: async () => [fact(ABOUT, BINDER), fact(OTHER, null)] });
const stored = async (engine: BrainEngine) => (await engine.executeRaw<{ fact: string; entity_slug: string | null }>(
  "SELECT fact, entity_slug FROM facts WHERE source='cli:extract-conversation-facts' AND expired_at IS NULL ORDER BY row_num")).map(row => [row.fact, row.entity_slug]);

describe('unmanaged brain', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); });
  beforeEach(async () => {
    await resetPgliteState(engine);
    await engine.putPage(BINDER, { type: 'note', title: 'Binder', compiled_truth: 'Hand-written.', timeline: '', frontmatter: {} });
    await engine.putPage(TALK, { type: 'meeting', title: 'Binder talk', compiled_truth: TRANSCRIPT, timeline: '', frontmatter: { date: '2026-12-24' } });
  });

  test('the conversation extractor leaves out the fact about the Binder page and keeps the other', () => withEnv({ [GUARD]: undefined }, async () => {
    const result = await extract(engine);
    expect(await stored(engine)).toEqual([[OTHER, null]]);
    expect(result).toMatchObject({ facts_inserted: 1, facts_skipped_protected: 1, pages_processed: 1 });
  }), 120_000);
  test('guard off: the extractor stores both', () => withEnv({ [GUARD]: 'off' }, async () => {
    await extract(engine);
    expect(await stored(engine)).toEqual([[ABOUT, BINDER], [OTHER, null]]);
  }), 120_000);
  test('the publication door drops such a row whoever built the batch, and does not call it a gate hold', () => withEnv({ [GUARD]: undefined }, async () => {
    const rows = [fact(ABOUT, BINDER), fact(OTHER, null)].map((row, i) => ({ ...row, visibility: 'private' as const, source: 'cli:extract-conversation-facts', row_num: i, source_markdown_slug: TALK }));
    const published = await engine.transaction(tx => publishConversationFacts(tx, 'default', TALK, rows, { scope: 'full' }));
    expect(published).toMatchObject({ facts_inserted: 1, protected_skipped: 1 });
    expect(published.gate_blocked).toBeUndefined();
    expect(await stored(engine)).toEqual([[OTHER, null]]);
  }), 120_000);
  test('a staged row about the Binder page never reaches the write gate', () => withEnv({ [GUARD]: undefined }, async () => {
    const rows = [{ ...fact(ABOUT, BINDER), visibility: 'private' as const, source: 'cli:extract-conversation-facts' }];
    expect(await engine.transaction(tx => checkStagedWriteGate(tx, 'default', TALK, rows))).toEqual({ blocked: false, keptPrivateFacts: [] });
  }), 120_000);

  const rule = { source_id: 'default', claim: 'Never edit the Binder page by machine.', disposition: 'deny' as const, provenance: 'owner DM' };
  const rules = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE kind='preference'"))[0]!.n;
  const save = (entity_slug: string | null, scopeSlug: string) => saveScopedCorrection(engine, { ...rule, entity_slug, scope: { level: 'entity', entity_slug: scopeSlug }, owner_confirmed: true });
  const capture = () => captureScopedCorrection(engine, { ...rule, entity_slug: BINDER, owner_confirmed: true, remote: false });
  test('a scoped rule about the Binder page is refused by both writers, also when only its scope names the page', () => withEnv({ [GUARD]: undefined }, async () => {
    expect(await save(BINDER, BINDER).then(() => null, error => error)).toMatchObject({ code: 'permission_denied', detail: SKIP });
    expect(await save(null, BINDER).then(() => null, error => error)).toMatchObject({ code: 'permission_denied', detail: SKIP });
    expect(await capture()).toMatchObject({ status: 'permission_denied', error_code: SKIP });
    expect(await rules()).toBe(0);
    await saveScopedCorrection(engine, { ...rule, entity_slug: 'docs/plain', scope: { level: 'entity', entity_slug: 'docs/plain' }, owner_confirmed: true });
    expect(await rules()).toBe(1);
  }), 120_000);
  test('guard off: the scoped rule is stored', () => withEnv({ [GUARD]: 'off' }, async () => {
    expect(await capture()).toMatchObject({ status: 'created' });
    expect(await rules()).toBe(1);
  }), 120_000);
});

describe('managed brain', () => {
  const run = (guard: string | undefined, expected: Array<[string, string | null]>) => withEnv({ [GUARD]: guard }, () => managedBrain(async ({ engine, ctx }) => {
    const put = (slug: string, content: string) => submitPageMutation(ctx, { operation: 'put_page', params: { slug, content, request_id: randomUUID() } });
    await put(BINDER, '---\ntype: note\ntitle: Binder\n---\n\nHand-written.\n');
    await put(TALK, `---\ntype: meeting\ntitle: Binder talk\ndate: 2026-12-24\n---\n${TRANSCRIPT}`);
    await disposePersistenceConsumer(engine);
    await extract(engine);
    expect(await stored(engine)).toEqual(expected);
  }));
  test('the published batch holds no fact about the Binder page', () => run(undefined, [[OTHER, null]]), 180_000);
  test('guard off: it holds both', () => run('off', [[ABOUT, BINDER], [OTHER, null]]), 180_000);
});
