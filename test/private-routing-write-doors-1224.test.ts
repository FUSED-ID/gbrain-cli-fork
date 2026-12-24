/**
 * Every door that submits page text keeps to private source routing, not only put_page: capture and a trusted
 * ingest_capture are routed to the private source, a remote or untrusted one is refused, an upload is refused at begin
 * (slug) or at commit (title), and a body stored in segments is refused at publication. PGLite in-process only, on a
 * managed brain.
 */
import { afterAll, beforeAll, describe, expect, test as bunTest } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { makeIngestCaptureHandler } from '../src/core/minions/handlers/ingest-capture.ts';
import { computeContentHash } from '../src/core/ingestion/types.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { withEnv } from './helpers/with-env.ts';

const DENY = '## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| `unrelated-family-entry` | Unrelated Family Entry |\n';
const DENIED = 'people/unrelated-family-entry';
const DENIED_TITLE = 'Unrelated Family Entry';
const root = mkdtempSync(join(tmpdir(), 'gbrain-private-doors-'));
const home = join(root, 'home'), privateDir = join(root, 'private');
mkdirSync(home); mkdirSync(privateDir);
writeFileSync(join(privateDir, '_excluded-people.md'), DENY);
writeFileSync(join(privateDir, '_brain-filing-rules.md'), '# filing rules\n');
const ENV: Record<string, string | undefined> = {
  GBRAIN_HOME: home, GBRAIN_PRIVACY_ALLOWLIST_PATH: join(root, 'missing-allowlist.tsv'),
  OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, OPENROUTER_API_KEY: undefined, ANTHROPIC_API_KEY: undefined,
};
const test = (name: string, fn: () => unknown) => bunTest(name, () => withEnv(ENV, () => fn()), 180_000);

let engine: PGLiteEngine;
const context = (remote = false) => ({ engine, config: { engine: 'pglite' as const, embedding_disabled: true },
  logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote, sourceId: 'default' });
const call = (name: string, params: Record<string, unknown>, remote = false) => operationsByName[name]!.handler(context(remote), params) as Promise<Record<string, unknown>>;
const body = (title: string, mark: string) => `---\ntype: person\ntitle: ${title}\n---\n\n${mark}\n`;
/** The sources that hold a live page under `slug`. */
const liveIn = async (slug: string) => (await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM pages WHERE slug=$1 AND deleted_at IS NULL ORDER BY source_id', [slug])).map(row => row.source_id);
const failure = (run: Promise<unknown>) => run.then(() => 'written', error => String((error as Error).message));

async function reset(seedDefault = false): Promise<void> {
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw("DELETE FROM pages WHERE slug=$1 OR slug LIKE 'notes/%'", [DENIED]);
  rmSync(join(privateDir, 'people'), { recursive: true, force: true });
  if (seedDefault) await engine.putPage(DENIED, { type: 'person', title: DENIED_TITLE, compiled_truth: 'OLD DEFAULT', timeline: '', frontmatter: {} }, { sourceId: 'default', migrationWrite: true });
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
}

beforeAll(async () => withEnv(ENV, async () => {
  resetGateway();
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`UPDATE sources SET config = COALESCE(config,'{}'::jsonb) || '{"federated":true,"facts_visibility":"world"}'::jsonb WHERE id='default'`);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.setConfig('sync.write_through', 'true');
  await engine.setConfig('embedding_disabled', 'true');
  await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('lg-private', 'LG private', $1, '{}'::jsonb)", [privateDir]);
  await claimWorktree(engine, 'lg-private', privateDir);
}), 180_000);
afterAll(async () => withEnv(ENV, async () => {
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.disconnect();
  resetGateway();
}), 60_000);

const job = (untrusted: boolean, slug: string, content: string): MinionJobContext => ({ id: 1, name: 'ingest_capture', attempts_made: 0, idempotency_key: randomUUID(),
  data: { slug, event: { source_id: 'example-emitter', source_kind: 'inbox-folder', source_uri: 'example:1', received_at: new Date().toISOString(), content_type: 'text/markdown',
    content, content_hash: computeContentHash(content), untrusted_payload: untrusted } },
  signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal: new AbortController().signal,
  updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] });

describe('capture', () => {
  test('a trusted capture of a denied person is written to the private source and the default copy is retired', async () => {
    await reset(true);
    expect(await liveIn(DENIED)).toEqual(['default']);
    await call('capture', { slug: DENIED, content: body(DENIED_TITLE, 'CAPTURED'), wait_ms: 30_000 });
    expect(await liveIn(DENIED)).toEqual(['lg-private']);
  });

  test('a remote capture of a denied person is refused, by its slug or by its title alone', async () => {
    await reset();
    expect(await failure(call('capture', { slug: DENIED, content: body(DENIED_TITLE, 'X') }, true))).toContain('private source');
    expect(await failure(call('capture', { content: body(DENIED_TITLE, 'X') }, true))).toContain('private source');
    expect(await liveIn(DENIED)).toEqual([]);
  });

  test('an ordinary capture still lands in default', async () => {
    await reset();
    await call('capture', { slug: 'notes/ordinary', content: '---\ntype: note\ntitle: Ordinary\n---\n\nText.\n', wait_ms: 30_000 });
    expect(await liveIn('notes/ordinary')).toEqual(['default']);
  });
});

describe('ingest_capture', () => {
  test('a trusted event is routed and the default copy retired', async () => {
    await reset(true);
    await makeIngestCaptureHandler(engine)(job(false, DENIED, body(DENIED_TITLE, 'INGESTED')));
    expect(await liveIn(DENIED)).toEqual(['lg-private']);
  });

  test('an untrusted event is refused', async () => {
    await reset();
    expect(await failure(makeIngestCaptureHandler(engine)(job(true, DENIED, body(DENIED_TITLE, 'INGESTED'))))).toContain('private source');
    expect(await liveIn(DENIED)).toEqual([]);
  });
});

describe('page upload', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const begin = (slug: string, text: string) => call('begin_page_upload', { slug, mode: 'create', total_bytes: Buffer.byteLength(text), sha256: sha(text), request_id: randomUUID() });

  test('a denied slug is refused before any part is staged', async () => {
    await reset();
    expect(await failure(begin(DENIED, body(DENIED_TITLE, 'UPLOADED')))).not.toBe('written');
    const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM page_body_stagings WHERE slug=$1', [DENIED]).catch(() => [{ n: 0 }]);
    expect(Number(row!.n)).toBe(0);
  });

  test('a denied title under a neutral slug is refused at commit', async () => {
    await reset();
    const text = body(DENIED_TITLE, 'UPLOADED');
    const session = await begin('notes/uploaded', text);
    await call('upload_page_part', { upload_id: session.upload_id, part: 0, text, part_sha256: sha(text) });
    expect(await failure(call('commit_page_upload', { upload_id: session.upload_id }))).not.toBe('written');
    expect(await liveIn('notes/uploaded')).toEqual([]);
  });
});

test('a denied page large enough for segmented storage is refused at publication', async () => {
  await reset();
  await engine.setConfig('pages.segmented_storage', 'on');
  const large = `---\ntype: person\ntitle: ${DENIED_TITLE}\n---\n\n${'A plain sentence about nothing in particular.\n\n'.repeat(24_000)}`;
  await call('put_pages', { request_id: randomUUID(), pages: [{ slug: DENIED, content: large }], wait_ms: 30_000 }).catch(() => undefined);
  expect(await liveIn(DENIED)).toEqual([]);
  const plain = large.replace(DENIED_TITLE, 'Ordinary');
  await call('put_pages', { request_id: randomUUID(), pages: [{ slug: 'notes/large', content: plain }], wait_ms: 30_000 });
  expect(await liveIn('notes/large')).toEqual(['default']);
  const [row] = await engine.executeRaw<{ body_storage: string }>("SELECT body_storage FROM pages WHERE slug='notes/large'");
  expect(row!.body_storage).toBe('segmented');
});

test('an append to a segmented default page is refused once its person is on the deny-list', async () => {
  await reset();
  await engine.setConfig('pages.segmented_storage', 'on');
  const policy = join(privateDir, '_excluded-people.md');
  const append = (text: string) => call('append_page', { slug: DENIED, text, request_id: randomUUID(), wait_ms: 30_000 });
  const revision = async () => (await engine.readPageSnapshot(DENIED, { sourceId: 'default' }))!.revision;
  try {
    // Stored before the person was listed: the only way such a page gets into default.
    writeFileSync(policy, DENY.replace('unrelated-family-entry', 'another-family-entry').replace(DENIED_TITLE, 'Another Family Entry'));
    const large = `---\ntype: person\ntitle: ${DENIED_TITLE}\n---\n\n${'A plain sentence about nothing in particular.\n\n'.repeat(24_000)}`;
    await call('put_pages', { request_id: randomUUID(), pages: [{ slug: DENIED, content: large }], wait_ms: 30_000 });
    expect(await engine.executeRaw('SELECT source_id, body_storage FROM pages WHERE slug=$1', [DENIED])).toEqual([{ source_id: 'default', body_storage: 'segmented' }]);
    expect(await failure(append('FIRST'))).toBe('written');
  } finally { writeFileSync(policy, DENY); }
  const before = await revision();
  // The engine's createVersion guard refuses first, so this pins the refusal, not enforcePrivateSegmentedWrite behind it.
  expect(await failure(append('SECOND'))).not.toBe('written');
  expect(await revision()).toBe(before);
});
