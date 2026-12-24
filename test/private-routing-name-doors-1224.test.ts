/**
 * What private-routing-door-table-1224.test.ts leaves out of the doors that take page text: the engine's own guard, the
 * default copy under a mixed-case slug, names given in one door and hidden by the next, segmented bodies, the batch
 * timeline guard, and pages stored before a namespace rewrite was configured. PGLite in-process only.
 */
import { afterAll, beforeAll, describe, expect, test as bunTest } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { makeIngestCaptureHandler } from '../src/core/minions/handlers/ingest-capture.ts';
import { computeContentHash } from '../src/core/ingestion/types.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { importStreamedMarkdownFile } from '../src/core/page-body/streamed-import.ts';
import { readPageBodyPolicy } from '../src/core/page-body/limits.ts';
import { stageSegmentedImport } from '../src/core/persistence/segmented-apply.ts';
import { PAGE_INLINE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { withEnv } from './helpers/with-env.ts';

const DENY = '## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| `unrelated-family-entry` | Unrelated Family Entry |\n';
const NOBODY = DENY.replaceAll('unrelated-family-entry', 'another-family-entry').replaceAll('Unrelated Family Entry', 'Another Family Entry');
const NAME = 'Unrelated Family Entry';
const DENIED = 'people/unrelated-family-entry';
const root = mkdtempSync(join(tmpdir(), 'gbrain-name-doors-'));
const home = join(root, 'home'), privateDir = join(root, 'private');
mkdirSync(home); mkdirSync(privateDir);
const policy = join(privateDir, '_excluded-people.md');
writeFileSync(policy, DENY);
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
/** The sources that hold a live page under `slug`. */
const liveIn = async (slug: string) => (await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM pages WHERE slug=$1 AND deleted_at IS NULL ORDER BY source_id', [slug])).map(row => row.source_id);
const failure = (run: Promise<unknown>) => run.then(() => 'written', error => String((error as Error).message));
const managed = (on: boolean) => engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [on]);
const note = (names: string, body = 'Text.\n') => `---\ntype: note\n${names}\n---\n\n${body}`;
const SENTENCE = `${NAME} sent me the report`;
const BOTH = note(`title: Weekly notes\nfull_name: ${NAME}`);
const FILLER = 'A plain sentence about nothing in particular.\n\n';
const large = (head: string, tail = '') => head + FILLER.repeat(Math.ceil((PAGE_INLINE_MAX_BYTES + 4096) / FILLER.length)) + tail;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function reset(managedBrain = true): Promise<void> {
  await disposePersistenceConsumer(engine);
  writeFileSync(policy, DENY);
  await managed(false);
  await engine.executeRaw("DELETE FROM pages WHERE slug=$1 OR slug LIKE 'notes/%'", [DENIED]);
  for (const folder of ['people', 'notes']) rmSync(join(privateDir, folder), { recursive: true, force: true });
  await managed(managedBrain);
}
/** Runs `write` while the deny-list names somebody else: the only way such a page gets into default. */
async function beforeListed<T>(write: () => Promise<T>): Promise<T> {
  writeFileSync(policy, NOBODY);
  try { return await write(); } finally { writeFileSync(policy, DENY); }
}

beforeAll(async () => withEnv(ENV, async () => {
  resetGateway();
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`UPDATE sources SET config = COALESCE(config,'{}'::jsonb) || '{"federated":true,"facts_visibility":"world"}'::jsonb WHERE id='default'`);
  await managed(false);
  await engine.setConfig('sync.write_through', 'true');
  await engine.setConfig('embedding_disabled', 'true');
  await engine.setConfig('pages.segmented_storage', 'on');
  await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('lg-private', 'LG private', $1, '{}'::jsonb)", [privateDir]);
  await claimWorktree(engine, 'lg-private', privateDir);
}), 180_000);
afterAll(async () => withEnv(ENV, async () => {
  await disposePersistenceConsumer(engine);
  await managed(false);
  await engine.disconnect();
  resetGateway();
  rmSync(root, { recursive: true, force: true });
}), 60_000);

describe('put_page and put_pages', () => {
  test('a remote put is refused by a full_name beside a neutral title', async () => {
    await reset();
    expect(await failure(call('put_page', { slug: 'notes/both', content: BOTH }, true))).toContain('private source');
    expect(await liveIn('notes/both')).toEqual([]);
  });

  test('a batch does not write it to default', async () => {
    await reset();
    await call('put_pages', { request_id: randomUUID(), pages: [{ slug: 'notes/batch', content: BOTH }], wait_ms: 30_000 }).catch(() => undefined);
    expect(await liveIn('notes/batch')).toEqual([]);
  });

  test('a trusted put under a mixed-case slug retires the default copy', async () => {
    await reset(false);
    await engine.putPage(DENIED, { type: 'person', title: NAME, compiled_truth: 'OLD', timeline: '', frontmatter: {} }, { sourceId: 'default', migrationWrite: true });
    await managed(true);
    await call('put_page', { slug: 'People/Unrelated-Family-Entry', content: note(`title: ${NAME}`), wait_ms: 30_000 });
    expect(await liveIn(DENIED)).toEqual(['lg-private']);
  });

  test('the engine refuses a page by its title and frontmatter names, not by its text', async () => {
    await reset(false);
    const put = (page: { title?: string; frontmatter?: Record<string, unknown>; compiled_truth?: string }) => failure(engine.putPage('notes/direct',
      { type: 'note', title: 'Weekly notes', compiled_truth: 'Text.', timeline: '', frontmatter: {}, ...page }, { sourceId: 'default' }));
    expect(await put({ frontmatter: { full_name: NAME } })).toContain('private source');
    expect(await put({ frontmatter: { aliases: ['Someone', NAME] } })).toContain('private source');
    expect(await put({ title: `${NAME}, the younger` })).toContain('private source');
    expect(await put({ title: `${NAME} sent me the report` })).toContain('private source');
    expect(await put({ compiled_truth: `Text.\n\n# ${NAME}` })).toBe('written');
  });
});

describe('capture', () => {
  test('a trusted capture is routed by full_name alone, though its stored title is the first line', async () => {
    await reset();
    await call('capture', { slug: 'notes/cap-fullname', content: `---\ntype: person\nfull_name: ${NAME}\n---\n\nShort bio.\n`, wait_ms: 30_000 });
    expect(await liveIn('notes/cap-fullname')).toEqual(['lg-private']);
  });

  test('a remote capture is refused by a first line that starts with the name, and by a title it gives itself', async () => {
    await reset();
    const send = (slug: string, content: string) => failure(call('capture', { slug, content, wait_ms: 30_000 }, true));
    expect(await send('notes/cap-line', `${NAME}\n\nDetails.\n`)).toContain('private source');
    expect(await send('notes/cap-said', `${SENTENCE}\n`)).toContain('private source');
    expect(await send('notes/cap-title', `---\ntitle: ${NAME}, the younger\n---\n\n# ${NAME}, the younger\n`)).toContain('private source');
    expect([await liveIn('notes/cap-line'), await liveIn('notes/cap-said'), await liveIn('notes/cap-title')]).toEqual([[], [], []]);
    expect(await send('notes/cap-late-h1', `Notes from today.\n\n# ${NAME}\n\nDetails.\n`)).toBe('written');
  });

  test('a mixed-case slug retires the default copy', async () => {
    await reset(false);
    await engine.putPage(DENIED, { type: 'person', title: NAME, compiled_truth: 'OLD', timeline: '', frontmatter: {} }, { sourceId: 'default', migrationWrite: true });
    await managed(true);
    await call('capture', { slug: 'People/Unrelated-Family-Entry', content: note(`title: ${NAME}`), wait_ms: 30_000 });
    expect(await liveIn(DENIED)).toEqual(['lg-private']);
  });
});

const job = (untrusted: boolean, slug: string, content: string): MinionJobContext => ({ id: 1, name: 'ingest_capture', attempts_made: 0, idempotency_key: randomUUID(),
  data: { slug, event: { source_id: 'example-emitter', source_kind: 'inbox-folder', source_uri: 'example:1', received_at: new Date().toISOString(), content_type: 'text/markdown',
    content, content_hash: computeContentHash(content), untrusted_payload: untrusted } },
  signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal: new AbortController().signal,
  updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] });

describe('ingest_capture on an unmanaged brain', () => {
  test('an untrusted event is refused, by slug and by full_name, as on a managed one', async () => {
    await reset(false);
    const run = (slug: string, content: string) => failure(makeIngestCaptureHandler(engine)(job(true, slug, content)));
    expect(await run(DENIED, note(`title: ${NAME}`))).toContain('private source');
    expect(await run('notes/event', BOTH)).toContain('private source');
    expect([await liveIn(DENIED), await liveIn('notes/event')]).toEqual([[], []]);
    expect(await run('notes/event', note('title: Weekly notes'))).toBe('written');
  });

  test('a trusted event is still routed', async () => {
    await reset(false);
    await makeIngestCaptureHandler(engine)(job(false, DENIED, note(`title: ${NAME}`)));
    expect(await liveIn(DENIED)).toEqual(['lg-private']);
  });
});

describe('page upload', () => {
  const upload = async (slug: string, parts: string[]) => {
    const text = parts.join('');
    const session = await call('begin_page_upload', { slug, mode: 'create', total_bytes: Buffer.byteLength(text), sha256: sha(text), request_id: randomUUID() });
    for (const [part, slice] of parts.entries()) await call('upload_page_part', { upload_id: session.upload_id, part, text: slice, part_sha256: sha(slice) });
    return failure(call('commit_page_upload', { upload_id: session.upload_id, wait_ms: 30_000 }));
  };

  test('a full_name is refused at commit', async () => {
    await reset();
    expect(await upload('notes/up-fullname', [BOTH])).toContain('private source');
    expect(await liveIn('notes/up-fullname')).toEqual([]);
  });

  test('a title derived from a heading in a later part is refused at commit, and a second heading is not', async () => {
    await reset();
    const parts = (title: string) => [`---\ntype: note\n${title}---\n\n${FILLER.repeat(400)}`, `${FILLER}# ${NAME.slice(0, 9)}`, `${NAME.slice(9)}\n\nDetails.\n`];
    expect(await upload('notes/up-late-h1', parts(''))).toContain('private source');
    expect(await liveIn('notes/up-late-h1')).toEqual([]);
    expect(await upload('notes/up-second', parts('title: Weekly notes\n'))).toBe('written');
  });
});

describe('pages stored in segments', () => {
  const stream = async (slug: string, text: string) => {
    const path = join(root, 'streamed.md');
    writeFileSync(path, text);
    return failure(importStreamedMarkdownFile(engine, path, `${slug}.md`, { sourceId: 'default', noEmbed: true }, statSync(path), await readPageBodyPolicy(engine))
      .then(result => { if (result.status !== 'imported') throw new Error(`not imported: ${JSON.stringify(result)}`); }));
  };
  const FULL = large(note(`full_name: ${NAME}`, ''));

  test('a streamed import is refused by full_name, by a list title and by a derived title', async () => {
    await reset(false);
    expect(await stream('notes/streamed', FULL)).toContain('private source');
    expect(await stream('notes/streamed', large(note(`title:\n  - Someone Else\n  - ${NAME}`, '')))).toContain('private source');
    expect(await stream('notes/streamed', large('---\ntype: note\n---\n\n', `# ${SENTENCE}\n`))).toContain('private source');
    expect(await liveIn('notes/streamed')).toEqual([]);
    expect(await stream('notes/streamed', large(note('title: Weekly notes', ''), `# ${NAME}\n`))).toBe('written');
  });

  test('a string import large enough for segments is not written to default', async () => {
    await reset(false);
    await importFromContent(engine, 'notes/staged', large(BOTH), { sourceId: 'default', noEmbed: true }).catch(() => undefined);
    expect(await liveIn('notes/staged')).not.toContain('default');
  });

  test('a staged segmented body is refused by its frontmatter, and not by a heading', async () => {
    await reset(false);
    const stage = async (frontmatter: Record<string, string>, tail: string) => {
      const page = { title: 'Weekly notes', type: 'note', compiled_truth: large('', tail), timeline: '', frontmatter, tags: [] };
      const staged = await stageSegmentedImport(engine, { slug: 'notes/staged-direct', sourceId: 'default', existing: null, page, policy: await readPageBodyPolicy(engine),
        chunking: { quarantined: false, tier: 'none', corpusGeneration: null }, baseRevision: null });
      return failure(engine.transaction(tx => staged.apply(tx, { title: page.title, type: page.type, frontmatter, page_kind: 'markdown' }, { mode: 'none', corpusGeneration: null })));
    };
    expect(await stage({ full_name: NAME }, '')).toContain('private source');
    expect(await liveIn('notes/staged-direct')).toEqual([]);
    expect(await stage({}, `# ${NAME}\n`)).toBe('written');
  });

  test('an append is refused once the stored full_name is on the deny-list, and not by a heading it adds', async () => {
    await reset(false);
    expect(await beforeListed(() => stream('notes/appended', FULL))).toBe('written');
    expect(await stream('notes/plain', large(note('title: Weekly notes', '')))).toBe('written');
    await managed(true);
    const append = async (slug: string, text: string) => failure(call('append_page', { slug, source_id: 'default', text, request_id: randomUUID(), wait_ms: 30_000 }));
    const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
    const before = [await revision('notes/appended'), await revision('notes/plain')];
    expect(await append('notes/appended', 'More.\n')).toContain("this write can only write source 'default'");
    expect([await revision('notes/appended'), await revision('notes/plain')]).toEqual(before);
    expect(await append('notes/plain', `\n# ${NAME}\n`)).toBe('written');
  });
});

describe('timeline entries in a batch', () => {
  test('are refused by each frontmatter name of the page, as a single entry is, in one read', async () => {
    await reset(false);
    const names = { full: `full_name: ${NAME}`, name: `name: ${NAME}`, alias: `aliases: [Someone Else, ${NAME}]`, plain: 'full_name: Someone Else' };
    for (const [slug, line] of Object.entries(names)) await beforeListed(() => importFromContent(engine, `notes/${slug}`, note(`title: Weekly notes\n${line}`), { sourceId: 'default', noEmbed: true }));
    const entry = (slug: string) => ({ slug: `notes/${slug}`, source_id: 'default', date: '2026-12-24', summary: 'An entry.' });
    for (const slug of ['full', 'name', 'alias']) {
      expect(await failure(engine.addTimelineEntry(`notes/${slug}`, entry(slug), { sourceId: 'default' }))).toContain('private source');
      expect(await failure(engine.addTimelineEntriesBatch([entry('plain'), entry(slug)]))).toContain('private source');
    }
    expect(await engine.executeRaw("SELECT 1 FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.slug LIKE 'notes/%'")).toHaveLength(0);
    expect(await engine.addTimelineEntriesBatch([entry('plain')])).toBe(1);
  });
});

describe('a page stored before its namespace was rewritten', () => {
  const REWRITE = { GBRAIN_SLUG_NAMESPACE_REWRITES: 'person:people' };
  const FRIEND = 'person/ordinary-friend';
  const old = async (slug = FRIEND) => {
    await reset(false);
    await engine.executeRaw("DELETE FROM pages WHERE slug LIKE '%/ordinary-friend' OR slug LIKE 'person/%'");
    await beforeListed(() => importFromContent(engine, slug, note('title: Weekly notes', 'A line.\n'), { sourceId: 'default', noEmbed: true }));
  };
  const all = async () => (await engine.executeRaw<{ slug: string; source_id: string }>("SELECT slug, source_id FROM pages WHERE (slug LIKE '%/ordinary-friend' OR slug LIKE '%/unrelated-family-entry') AND deleted_at IS NULL ORDER BY 1, 2")).map(row => `${row.source_id}:${row.slug}`);

  test('an import, an edit, an append and a put that names its revision change that page and make no second one', async () => {
    await old();
    await withEnv(REWRITE, async () => {
      await importFromContent(engine, FRIEND, note('title: Weekly notes', 'A new line.\n'), { sourceId: 'default', noEmbed: true });
      await managed(true);
      const revision = async () => (await engine.readPageSnapshot(FRIEND, { sourceId: 'default' }))!.revision;
      const at = { slug: FRIEND, source_id: 'default', wait_ms: 30_000 };
      expect(await failure(call('edit_page', { ...at, edits: [{ old_text: 'A new line.', new_text: 'An edited line.' }], expected_revision: await revision(), request_id: randomUUID() }))).toBe('written');
      expect(await failure(call('append_page', { ...at, text: 'More.\n', request_id: randomUUID() }))).toBe('written');
      expect(await failure(call('put_page', { ...at, content: note('title: Weekly notes', 'Put.\n'), expected_revision: await revision() }))).toBe('written');
      const batch = await call('put_pages', { request_id: randomUUID(), wait_ms: 30_000, pages: [{ slug: FRIEND, content: note('title: Weekly notes', 'Batch.\n'), expected_revision: await revision() }] });
      expect(batch.state).toBe('committed');
      expect(await all()).toEqual([`default:${FRIEND}`]);
    });
  });

  test('a new page lands in the rewritten namespace from every door that names it', async () => {
    await old('person/someone-else');
    await withEnv(REWRITE, async () => {
      await importFromContent(engine, 'Person/Ordinary-Friend', note('title: Weekly notes'), { sourceId: 'default', noEmbed: true });
      expect(await all()).toEqual(['default:people/ordinary-friend']);
      await managed(true);
      expect(await failure(call('append_page', { slug: FRIEND, source_id: 'default', text: 'More.\n', request_id: randomUUID(), wait_ms: 30_000 }))).toBe('written');
      expect(await all()).toEqual(['default:people/ordinary-friend']);
    });
  });

  test('an unmanaged import of a denied page moves it and retires the copy under the old slug', async () => {
    await old('person/unrelated-family-entry');
    await withEnv(REWRITE, async () => {
      await importFromContent(engine, 'Person/Unrelated-Family-Entry', note('title: Weekly notes'), { sourceId: 'default', noEmbed: true });
      expect(await all()).toEqual([`lg-private:${DENIED}`]);
    });
  });
});

test('a restore under a mixed-case slug reads the stored title', async () => {
  await reset(false);
  await beforeListed(() => engine.putPage('notes/deleted', { type: 'note', title: NAME, compiled_truth: 'Text.', timeline: '', frontmatter: {} }, { sourceId: 'default' }));
  await engine.softDeletePage('notes/deleted', { sourceId: 'default' });
  await managed(true);
  expect(await failure(call('restore_page', { slug: 'Notes/Deleted' }, true))).toContain('private source');
  expect(await liveIn('notes/deleted')).toEqual([]);
});
