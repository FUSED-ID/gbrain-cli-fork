/**
 * What counts as a page name, for every write door: a table of doors (rows) by cases (columns).
 *   - names: the slug after normalization and namespace rewrite, the stored title wherever it came from (a list too),
 *     full_name and aliases. A title that starts with a denied name counts, also when it is a sentence;
 *   - no names: body text, fenced code, a second heading.
 * A door that can route writes the private source, any other refuses; neither leaves the page in `default`. A door that
 * writes in parts is judged by the page it leaves. PGLite in-process only.
 */
import { afterAll, beforeAll, describe, expect, test as bunTest } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { makeIngestCaptureHandler } from '../src/core/minions/handlers/ingest-capture.ts';
import { computeContentHash } from '../src/core/ingestion/types.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { importFromContent, importFromFile } from '../src/core/import-file.ts';
import { importStreamedMarkdownFile } from '../src/core/page-body/streamed-import.ts';
import { readPageBodyPolicy } from '../src/core/page-body/limits.ts';
import { PAGE_INLINE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { withEnv } from './helpers/with-env.ts';

const NAME = 'Unrelated Family Entry';
const DENY = `## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| \`unrelated-family-entry\` | ${NAME} |\n| \`people/prefix-only\` | Prefix Only Person |\n`;
const NOBODY = DENY.replaceAll('unrelated-family-entry', 'another-family-entry').replaceAll(NAME, 'Another Family Entry').replaceAll('people/prefix-only', 'people/nobody');
const DENIED = 'people/unrelated-family-entry';
/** The same page under the namespace that GBRAIN_SLUG_NAMESPACE_REWRITES turns into `people`. */
const OLD = 'person/unrelated-family-entry';
const SENTENCE = `${NAME} sent me the report`;
const root = mkdtempSync(join(tmpdir(), 'gbrain-door-table-'));
const home = join(root, 'home'), privateDir = join(root, 'private');
mkdirSync(home); mkdirSync(privateDir);
const policy = join(privateDir, '_excluded-people.md');
writeFileSync(policy, DENY);
writeFileSync(join(privateDir, '_brain-filing-rules.md'), '# filing rules\n');
const ENV: Record<string, string | undefined> = {
  GBRAIN_HOME: home, GBRAIN_PRIVACY_ALLOWLIST_PATH: join(root, 'missing-allowlist.tsv'), GBRAIN_SLUG_NAMESPACE_REWRITES: 'person:people',
  OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, OPENROUTER_API_KEY: undefined, ANTHROPIC_API_KEY: undefined,
};
const test = (name: string, fn: () => unknown) => bunTest(name, () => withEnv(ENV, () => fn()), 180_000);

let engine: PGLiteEngine;
const call = (name: string, params: Record<string, unknown>, remote = false) => operationsByName[name]!.handler({ engine,
  config: { engine: 'pglite' as const, embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote, sourceId: 'default' }, params) as Promise<any>;
const liveIn = async (slug: string) => (await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM pages WHERE slug=$1 AND deleted_at IS NULL ORDER BY source_id', [slug])).map(row => row.source_id);
const managed = (on: boolean) => engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [on]);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const FILLER = 'A plain sentence about nothing in particular.\n\n';
const LONG = FILLER.repeat(Math.ceil((PAGE_INLINE_MAX_BYTES + 4096) / FILLER.length));

async function reset(isManaged: boolean): Promise<void> {
  await disposePersistenceConsumer(engine);
  writeFileSync(policy, DENY);
  await managed(false);
  await engine.executeRaw("DELETE FROM pages WHERE slug LIKE 'people/%' OR slug LIKE 'person/%' OR slug LIKE 'notes/%'");
  for (const folder of ['people', 'person', 'notes']) rmSync(join(privateDir, folder), { recursive: true, force: true });
  await managed(isManaged);
}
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

interface Page { frontmatter: string; body: string }
const text = (page: Page) => (page.frontmatter ? `---\n${page.frontmatter}\n---\n\n` : '') + page.body;
const titled = (extra = '', body = 'Text.\n'): Page => ({ frontmatter: `type: note\ntitle: Weekly notes${extra && `\n${extra}`}`, body });
const untitled = (body: string): Page => ({ frontmatter: 'type: note', body });

/** Columns. `slug` is what the door is sent and `stored` where the page belongs; `ordinary` pages must land in default. */
const CASES: Record<string, { page: Page; slug?: string; stored?: string; copies?: true; ordinary?: true | ((door: string) => boolean) }> = {
  'slug': { page: titled(), slug: DENIED, stored: DENIED },
  'slug denied only in its rewritten namespace': { page: titled(), slug: 'Person/Prefix-Only', stored: 'people/prefix-only' },
  'title': { page: { frontmatter: `type: note\ntitle: ${NAME}`, body: 'Text.\n' } },
  'list title': { page: { frontmatter: `type: note\ntitle:\n  - Someone Else\n  - ${NAME}`, body: 'Text.\n' } },
  'full_name': { page: titled(`full_name: ${NAME}`) },
  'alias': { page: titled(`aliases:\n  - Someone Else\n  - ${NAME}`) },
  'derived equal title': { page: untitled(`# ${NAME.toUpperCase()}\n\nText.\n`) },
  'derived title that is a sentence': { page: untitled(`# ${SENTENCE}\n\nText.\n`) },
  'title a capture could have derived': { page: { frontmatter: `type: note\ntitle: ${NAME}, the younger\ncaptured_via: capture-cli`, body: `# ${NAME}, the younger\n\nText.\n` } },
  // Only capture takes its title from a first line that is no heading.
  'name on a first line that is no heading': { page: { frontmatter: '', body: `${SENTENCE}.\n` }, ordinary: door => !door.startsWith('capture') },
  'name in the body text': { page: titled('', `# Weekly notes\n\nDinner with ${NAME}.\n${SENTENCE}.\n`), ordinary: true },
  'code fence': { page: titled('', `\`\`\`yaml\n# ${NAME}\nfull_name: ${NAME}\n\`\`\`\n`), ordinary: true },
  'second heading': { page: titled('', `# Weekly notes\n\nfull_name: ${NAME}\n\n# ${NAME}\n`), ordinary: true },
  'mixed-case slug with old default copies': { page: titled(), slug: 'Person/Unrelated-Family-Entry', stored: DENIED, copies: true },
};

type Outcome = 'written' | string;
const settle = (run: Promise<unknown>): Promise<Outcome> => run.then(() => 'written', error => String((error as Error).message));
interface Door {
  managed: boolean;
  /** Where a page that private routing moves ends up: this door writes the private source, or refuses. */
  moves: boolean;
  /** What the door says when it refuses. */
  refusal?: RegExp;
  write(slug: string, page: Page): Promise<Outcome>;
  /** The door never names a new page, so a slug or a stored name reaches it only on a page listed after it was written. */
  existing?: true;
}
const ingest = (untrusted: boolean) => (slug: string, page: Page) => {
  const content = text(page);
  return settle(makeIngestCaptureHandler(engine)({ id: 1, name: 'ingest_capture', attempts_made: 0, idempotency_key: randomUUID(),
    data: { slug, event: { source_id: 'example-emitter', source_kind: 'inbox-folder', source_uri: 'example:1', received_at: new Date().toISOString(), content_type: 'text/markdown',
      content, content_hash: computeContentHash(content), untrusted_payload: untrusted } },
    signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal: new AbortController().signal,
    updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] } as unknown as MinionJobContext));
};
/** Write a file under its slug and hand it to an importer. A file's path is its slug, so the file system decides its case. */
const fromFile = (large: boolean) => async (slug: string, page: Page): Promise<Outcome> => {
  const dir = mkdtempSync(join(root, 'files-'));
  const path = join(dir, `${slug}.md`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text(page) + (large ? `\n${LONG}` : ''));
  return settle((async () => {
    const result = large
      ? await importStreamedMarkdownFile(engine, path, `${slug}.md`, { sourceId: 'default', noEmbed: true }, statSync(path), await readPageBodyPolicy(engine))
      : await importFromFile(engine, path, `${slug}.md`, { sourceId: 'default', noEmbed: true });
    if (result.status !== 'imported') throw new Error(`not imported: ${JSON.stringify(result)}`);
  })());
};
const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
/** An edit reads its revision from the page as it is stored, and is sent the slug its caller knows. */
const storedAs = (slug: string) => slug.replace(/^person\//, 'people/');
/** Put a page into default as it was before the person was listed, then run a write on it. */
const onExisting = async (slug: string, page: Page, write: (slug: string) => Promise<unknown>): Promise<Outcome> => {
  await managed(false);
  await beforeListed(() => importFromContent(engine, slug, text(page), { sourceId: 'default', noEmbed: true }));
  await managed(true);
  return settle(write(slug.toLowerCase()));
};

const DOORS: Record<string, Door> = {
  'put_page': { managed: true, moves: true, write: (slug, page) => settle(call('put_page', { slug, content: text(page), wait_ms: 30_000 })) },
  'put_page, remote': { managed: true, moves: false, refusal: /cannot be written by a remote caller/, write: (slug, page) => settle(call('put_page', { slug, content: text(page), wait_ms: 30_000 }, true)) },
  'put_pages': { managed: true, moves: false, refusal: /this write can only write source 'default'/, write: async (slug, page) => {
    const old = await engine.readPageSnapshot(slug.toLowerCase(), { sourceId: 'default' });
    const batch = await call('put_pages', { request_id: randomUUID(), wait_ms: 30_000, pages: [{ slug, content: text(page), ...(old ? { expected_revision: old.revision } : {}) }] });
    return batch.pages[0].error ? String(batch.pages[0].error.message) : 'written';
  } },
  'capture': { managed: true, moves: true, write: (slug, page) => settle(call('capture', { slug, content: text(page), wait_ms: 30_000 })) },
  'capture, remote': { managed: true, moves: false, refusal: /cannot be written by a remote caller/, write: (slug, page) => settle(call('capture', { slug, content: text(page), wait_ms: 30_000 }, true)) },
  'ingest_capture, trusted': { managed: false, moves: true, write: ingest(false) },
  'ingest_capture, untrusted': { managed: false, moves: false, refusal: /cannot be written from untrusted content/, write: ingest(true) },
  'page upload': { managed: true, moves: false, refusal: /private source/, write: (slug, page) => settle((async () => {
    const whole = text(page);
    const cut = Math.floor(whole.length / 2);
    const parts = [whole.slice(0, cut), whole.slice(cut)];
    const session = await call('begin_page_upload', { slug, mode: 'create', total_bytes: Buffer.byteLength(whole), sha256: sha(whole), request_id: randomUUID() });
    for (const [part, slice] of parts.entries()) await call('upload_page_part', { upload_id: session.upload_id, part, text: slice, part_sha256: sha(slice) });
    await call('commit_page_upload', { upload_id: session.upload_id, wait_ms: 30_000 });
  })()) },
  // A page marked captured_via stops at the write gate, before it is routed.
  'streamed import': { managed: false, moves: false, refusal: /this write can only write source 'default'|not imported: .*the write gate scans/, write: fromFile(true) },
  'file import': { managed: false, moves: true, write: fromFile(false) },
  'edit_page': { managed: true, moves: false, existing: true, refusal: /this write can only write source 'default'/, write: (slug, page) =>
    onExisting(slug, { ...page, body: `${page.body}\nA line to change.\n` }, async at => call('edit_page', { slug: at, source_id: 'default',
      edits: [{ old_text: 'A line to change.', new_text: 'A changed line.' }], expected_revision: await revision(storedAs(at)), request_id: randomUUID(), wait_ms: 30_000 })) },
  'append_page': { managed: true, moves: false, existing: true, refusal: /this write can only write source 'default'/, write: (slug, page) =>
    onExisting(slug, page, at => call('append_page', { slug: at, source_id: 'default', text: 'More.\n', request_id: randomUUID(), wait_ms: 30_000 })) },
  'append_page, over 1 MB': { managed: true, moves: false, existing: true, refusal: /this write can only write source 'default'/, write: (slug, page) =>
    onExisting(slug, { ...page, body: `${page.body}\n${LONG}` }, at => call('append_page', { slug: at, source_id: 'default', text: 'More.\n', request_id: randomUUID(), wait_ms: 30_000 })) },
};

for (const [doorName, door] of Object.entries(DOORS)) {
  describe(doorName, () => {
    for (const [caseName, column] of Object.entries(CASES)) {
      test(caseName, async () => {
        await reset(false);
        const stored = column.stored ?? 'notes/table';
        // An edit or an append makes its own page first.
        const copies = column.copies && !door.existing ? [DENIED, OLD] : [];
        for (const slug of copies) await engine.putPage(slug, { type: 'person', title: NAME, compiled_truth: 'OLD', timeline: '', frontmatter: {} }, { sourceId: 'default', migrationWrite: true });
        const before = await Promise.all(copies.map(revision));
        await managed(door.managed);
        const outcome = await door.write(column.slug ?? stored, column.page);
        const live = await liveIn(stored);
        const ordinary = typeof column.ordinary === 'function' ? column.ordinary(doorName) : column.ordinary;
        // The list was stored as one joined title, so a page that is already there has no list to read.
        if (ordinary || (door.existing && caseName === 'list title')) {
          expect(outcome).toBe('written');
          expect(live).toEqual(['default']);
        } else if (door.moves) {
          expect(outcome).toBe('written');
          expect(live).toEqual(['lg-private']);
        } else {
          expect(outcome).toMatch(copies.length && doorName === 'page upload' ? /private source|already exists/ : door.refusal!);
          // The old copies, or the page an edit or an append was refused on, are as they were; nothing new is in default.
          if (copies.length) expect(await Promise.all(copies.map(revision))).toEqual(before);
          else if (!door.existing) expect(live).toEqual([]);
        }
        for (const slug of [OLD, 'person/prefix-only']) if (door.moves || !copies.includes(slug)) expect(await liveIn(slug)).toEqual([]);
      });
    }
  });
}
