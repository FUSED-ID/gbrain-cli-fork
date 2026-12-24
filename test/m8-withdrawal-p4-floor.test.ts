import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';
import { preserveWithdrawnFenceRows } from '../src/core/facts/withdrawal.ts';
import { withdrawalFenceBlocks } from '../src/core/facts/withdrawal-overlay.ts';

// M8 (Fable M10 F2, condition M10-2): the P4 floor in withdrawal.ts (flooredClaimSql, hunks.tsv rows 59 and 60).
// A world fence cell on a derivation-private page, or in a source that is not federated, is matched against the
// withdrawal ledger at its floored visibility (private). Without the floor the private withdrawal never matches
// the world cell and the row stays live. These cases call the overlay directly, so no other path can strike it.

const federated = 'm8-p4-floor-federated';
const unfederated = 'm8-p4-floor-unfederated';
let engine: BrainEngine;

beforeAll(async () => {
  const lite = new PGLiteEngine();
  await lite.connect({}); await lite.initSchema(); engine = lite;
  await engine.executeRaw('INSERT INTO sources(id,name,config) VALUES ($1,$1,$2::text::jsonb)',
    [federated, JSON.stringify({ federated: true, facts_visibility: 'world' })]);
  await engine.executeRaw('INSERT INTO sources(id,name,config) VALUES ($1,$1,$2::text::jsonb)',
    [unfederated, JSON.stringify({ federated: false })]);
}, 120_000);
afterAll(async () => { await engine.disconnect(); }, 60_000);

function fact(claim: string, extra: Partial<ParsedFact> = {}): ParsedFact {
  return { rowNum: 1, claim, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium',
    active: true, context: 'M8 P4 floor context', ...extra };
}

async function withdrawPrivate(sourceId: string, subject: string, claim: string): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash) VALUES ($1,'private',$2,gbrain_fact_fingerprint($3))`,
    [sourceId, subject, claim]);
}

function rowsOf(body: string): ParsedFact[] {
  return withdrawalFenceBlocks(body).flatMap(block => block.parsed.facts);
}

test('derivation-private page in a federated source: a world cell is struck by the private withdrawal', async () => {
  const slug = 'm8-p4-floor-private-page';
  const claim = 'm8p4floor private page claim';
  await engine.putPage(slug, { type: 'note', title: 'M8 private page', compiled_truth: 'Prose',
    frontmatter: { visibility: 'private' } }, { sourceId: federated });
  await withdrawPrivate(federated, slug, claim);
  const out = await preserveWithdrawnFenceRows(engine, federated, `Prose\n${renderFactsTable([fact(claim)])}`, slug);
  const rows = rowsOf(out);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ active: false, forgotten: true, visibility: 'world' });
});

test('source that is not federated: a world cell is struck by the private withdrawal', async () => {
  const slug = 'm8-p4-floor-unfederated-page';
  const claim = 'm8p4floor unfederated claim';
  await withdrawPrivate(unfederated, slug, claim);
  const out = await preserveWithdrawnFenceRows(engine, unfederated, `Prose\n${renderFactsTable([fact(claim)])}`, slug);
  const rows = rowsOf(out);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ active: false, forgotten: true, visibility: 'world' });
});

test('control: public page in a federated source keeps a world cell live against a private withdrawal', async () => {
  const slug = 'm8-p4-floor-public-page';
  const claim = 'm8p4floor public page claim';
  await engine.putPage(slug, { type: 'note', title: 'M8 public page', compiled_truth: 'Prose' }, { sourceId: federated });
  await withdrawPrivate(federated, slug, claim);
  const body = `Prose\n${renderFactsTable([fact(claim)])}`;
  const out = await preserveWithdrawnFenceRows(engine, federated, body, slug);
  expect(out).toBe(body);
  expect(rowsOf(out)[0]).toMatchObject({ active: true, visibility: 'world' });
});
