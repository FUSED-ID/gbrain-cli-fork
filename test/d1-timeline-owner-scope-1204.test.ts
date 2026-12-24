/**
 * D1 owner-lookup guards must not depend on ambient read scope.
 *
 * Models the Postgres RLS case on PGLite: `hideAmbientPages` wraps an engine so its raw `executeRaw` reads see no
 * `pages` rows (as a non-BYPASSRLS role sees under an `app.scopes` that excludes the owner's source), while the
 * engine's own scoped reads (getPage, snapshots, keywordBoundedRead) still see them. Timeline UPDATEs do not join
 * `pages`, so before the fix the owner guards returned early and the move ran. The live Postgres arm is
 * test/e2e/d1-timeline-owner-rls-1204.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { movePageIdReferences } from '../src/core/page-state/rename-alias.ts';
import { mergeTwinInto } from '../src/core/persistence/twin-merge.ts';
import {
  enforcePrivateTimelineEventOwners,
  enforcePrivateTimelinePageOwner,
  isPrivatePageWriteRefusal,
} from '../src/core/private-source-routing.ts';

const PRIVATE_OWNER = 'people/d1-scope-owner';
const TITLE = 'D1 Scope Owner';
const DENY = `## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| \`people/d1-scope-*\` | ${TITLE} |\n`;
const PRIVATE_PAGE = { type: 'person' as const, title: TITLE, compiled_truth: 'private body', timeline: '', frontmatter: {} };
const PUBLIC_PAGE = { type: 'note' as const, title: 'D1 Scope Public', compiled_truth: 'public body', timeline: '', frontmatter: {} };

const HIDDEN = '(SELECT * FROM pages WHERE false)';
function hidePages(sql: string): string {
  return sql
    .replace(/\b(FROM|JOIN)\s+pages\s+p\b/g, `$1 ${HIDDEN} p`)
    .replace(/\b(FROM|JOIN)\s+pages\b(?!_)(?!\s+p\b)(?! WHERE false\))/g, `$1 ${HIDDEN} pages`);
}

/** Ambient raw reads lose `pages`; with `unscoped`, so does the unscoped read (a policy that never honours '*'). */
function hideAmbientPages(engine: BrainEngine, opts: { unscoped?: boolean } = {}): BrainEngine {
  const hiddenRaw = (sql: string, params?: unknown[]) => engine.executeRaw(hidePages(sql), params);
  return new Proxy(engine, {
    get(target, key) {
      if (key === 'executeRaw') return hiddenRaw;
      if (key === 'keywordBoundedRead') {
        return <T>(read: (db: Pick<BrainEngine, 'executeRaw'>) => Promise<T>) => opts.unscoped
          ? read({ executeRaw: hiddenRaw } as Pick<BrainEngine, 'executeRaw'>)
          : target.keywordBoundedRead(read);
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as BrainEngine;
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(isPrivatePageWriteRefusal(error)).toBe(true);
    return (error as Error).message;
  }
  throw new Error('expected private page write refusal');
}

describe('D1 timeline owner guards read owners whatever the ambient scope (PGLite model)', () => {
  let engine: PGLiteEngine;
  let privateDir: string;

  beforeAll(async () => {
    privateDir = mkdtempSync(join(tmpdir(), 'gbrain-d1-owner-scope-'));
    writeFileSync(join(privateDir, '_brain-filing-rules.md'), '# filing rules\n');
    writeFileSync(join(privateDir, '_excluded-people.md'), DENY);
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw(`UPDATE sources SET config = jsonb_set(jsonb_set(COALESCE(config, '{}'::jsonb), '{federated}', 'true'::jsonb), '{facts_visibility}', '"world"'::jsonb) WHERE id = 'default'`);
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('lg-private', 'LG private', $1, '{}'::jsonb)
       ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, config = EXCLUDED.config`, [privateDir]);
  }, 120_000);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM page_versions');
    await engine.executeRaw('DELETE FROM pages');
  });

  afterAll(async () => {
    if (engine) await engine.disconnect();
    rmSync(privateDir, { recursive: true, force: true });
  });

  async function seed(slug: string, page: typeof PRIVATE_PAGE | typeof PUBLIC_PAGE): Promise<number> {
    return Number((await engine.putPage(slug, page, { sourceId: 'default', migrationWrite: true })).id);
  }

  async function addRow(pageId: number, summary: string, eventPageId: number | null = null): Promise<number> {
    const [row] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO timeline_entries(page_id,event_page_id,date,source,summary,detail)
       VALUES($1,$2,'2026-01-01','d1-scope',$3,'detail') RETURNING id`, [pageId, eventPageId, summary]);
    return Number(row!.id);
  }

  const rowOf = async (id: number) => (await engine.executeRaw<{ page_id: number; event_page_id: number | null }>(
    'SELECT page_id, event_page_id FROM timeline_entries WHERE id=$1', [id]))[0];

  test('the model hides pages from ambient raw reads only', async () => {
    const id = await seed(PRIVATE_OWNER, PRIVATE_PAGE);
    const hidden = hideAmbientPages(engine);
    expect(await hidden.executeRaw('SELECT id FROM pages WHERE id=$1', [id])).toEqual([]);
    expect(await hidden.executeRaw('SELECT p.id FROM timeline_entries t JOIN pages p ON p.id=t.page_id')).toEqual([]);
    expect((await hidden.getPage(PRIVATE_OWNER, { sourceId: 'default' }))?.slug).toBe(PRIVATE_OWNER);
  });

  test('page-owner guard refuses a private owner hidden from ambient reads', async () => {
    const privateId = await seed(PRIVATE_OWNER, PRIVATE_PAGE);
    await addRow(privateId, 'owner row');
    const message = await refusal(enforcePrivateTimelinePageOwner(hideAmbientPages(engine), privateId));
    expect(message).toContain(`'page id ${privateId}'`);
    expect(message).not.toContain(PRIVATE_OWNER);
    expect(message).toContain('(excluded_people_policy)');
  });

  test('a private owner the caller can see is still named by slug', async () => {
    const privateId = await seed(PRIVATE_OWNER, PRIVATE_PAGE);
    await addRow(privateId, 'visible owner row');
    const message = await refusal(enforcePrivateTimelinePageOwner(engine, privateId));
    expect(message).toContain(`'${PRIVATE_OWNER}'`);
    expect(message).not.toContain(`page id ${privateId}`);
    expect(message).toContain('(excluded_people_policy)');
  });

  test('event-owner guard names a hidden owner by page id, not slug', async () => {
    const eventFrom = await seed('events/d1-scope-hidden-from', PUBLIC_PAGE);
    const privateOwner = await seed(PRIVATE_OWNER, PRIVATE_PAGE);
    await addRow(privateOwner, 'hidden event owner', eventFrom);
    const message = await refusal(enforcePrivateTimelineEventOwners(hideAmbientPages(engine), eventFrom));
    expect(message).toContain(`'page id ${privateOwner}'`);
    expect(message).not.toContain(PRIVATE_OWNER);
    expect(message).toContain('(excluded_people_policy)');
  });

  test('rename move refuses a hidden private from-page owner without moving its row', async () => {
    const privateFrom = await seed(PRIVATE_OWNER, PRIVATE_PAGE);
    const publicTo = await seed('notes/d1-scope-to', PUBLIC_PAGE);
    const row = await addRow(privateFrom, 'private from row');
    await refusal(engine.transaction(tx => movePageIdReferences(hideAmbientPages(tx), privateFrom, publicTo)));
    expect(await rowOf(row)).toEqual({ page_id: privateFrom, event_page_id: null });
  });

  test('rename move refuses a hidden private event owner without moving its event reference', async () => {
    const eventFrom = await seed('events/d1-scope-from', PUBLIC_PAGE);
    const eventTo = await seed('events/d1-scope-to', PUBLIC_PAGE);
    const privateOwner = await seed(PRIVATE_OWNER, PRIVATE_PAGE);
    const row = await addRow(privateOwner, 'private event owner', eventFrom);
    await refusal(engine.transaction(tx => movePageIdReferences(hideAmbientPages(tx), eventFrom, eventTo)));
    expect(await rowOf(row)).toEqual({ page_id: privateOwner, event_page_id: eventFrom });
  });

  test('twin merge refuses a hidden private event owner of a public twin', async () => {
    const twin = await seed('notes/d1-scope-twin', PUBLIC_PAGE);
    const survivor = await seed('notes/d1-scope-survivor', PUBLIC_PAGE);
    const privateOwner = await seed(PRIVATE_OWNER, PRIVATE_PAGE);
    const row = await addRow(privateOwner, 'private twin event owner', twin);
    await refusal(engine.transaction(tx => mergeTwinInto(hideAmbientPages(tx), {
      sourceId: 'default', incarnation: 'd1-scope',
      survivor: { page_id: survivor, slug: 'notes/d1-scope-survivor' },
      twin: { page_id: twin, slug: 'notes/d1-scope-twin' },
    })));
    expect(await rowOf(row)).toEqual({ page_id: privateOwner, event_page_id: twin });
  });

  test('public owners hidden from ambient reads still move (positive control)', async () => {
    const eventFrom = await seed('events/d1-scope-public-from', PUBLIC_PAGE);
    const eventTo = await seed('events/d1-scope-public-to', PUBLIC_PAGE);
    const publicOwner = await seed('notes/d1-scope-public-owner', PUBLIC_PAGE);
    const row = await addRow(publicOwner, 'public event owner', eventFrom);
    await engine.transaction(tx => movePageIdReferences(hideAmbientPages(tx), eventFrom, eventTo));
    expect(await rowOf(row)).toEqual({ page_id: publicOwner, event_page_id: eventTo });
  });

  test('an owner hidden even from the unscoped read fails closed', async () => {
    const eventFrom = await seed('events/d1-scope-closed-from', PUBLIC_PAGE);
    const publicOwner = await seed('notes/d1-scope-closed-owner', PUBLIC_PAGE);
    await addRow(publicOwner, 'unresolvable owner', eventFrom);
    const blind = hideAmbientPages(engine, { unscoped: true });
    expect(await refusal(enforcePrivateTimelineEventOwners(blind, eventFrom))).toContain('(unresolved_timeline_owner)');
    expect(await refusal(enforcePrivateTimelinePageOwner(blind, publicOwner))).toContain('(unresolved_timeline_owner)');
    // No rows: nothing owner-keyed can change, so an unseen page id is not refused.
    const empty = await seed('notes/d1-scope-no-rows', PUBLIC_PAGE);
    await enforcePrivateTimelinePageOwner(blind, empty);
    await enforcePrivateTimelineEventOwners(blind, empty);
  });

  /** Counts `callerSeesOwner` selects. Other engine reads stay on the real engine. */
  function countVisibility(base: BrainEngine): { engine: BrainEngine; selects: unknown[] } {
    const selects: unknown[] = [];
    const wrapped = new Proxy(base, {
      get(target, key) {
        if (key === 'executeRaw') {
          return (sql: string, params?: unknown[], opts?: { signal?: AbortSignal; timeoutMs?: number }) => {
            if (sql === 'SELECT id FROM pages WHERE id=$1') selects.push(params?.[0]);
            return target.executeRaw(sql, params, opts);
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainEngine;
    return { engine: wrapped, selects };
  }

  test('an allowed owner check does not run a visibility select per owner', async () => {
    const pageOwner = await seed('notes/d1-scope-allowed-page', PUBLIC_PAGE);
    await addRow(pageOwner, 'allowed page owner');
    const eventFrom = await seed('events/d1-scope-allowed-from', PUBLIC_PAGE);
    const ownerA = await seed('notes/d1-scope-allowed-a', PUBLIC_PAGE);
    const ownerB = await seed('notes/d1-scope-allowed-b', PUBLIC_PAGE);
    await addRow(ownerA, 'allowed event owner a', eventFrom);
    // The event dedup key is (event_page_id, date). A second owner needs another date.
    await engine.executeRaw(
      `INSERT INTO timeline_entries(page_id,event_page_id,date,source,summary,detail)
       VALUES($1,$2,'2026-01-02','d1-scope',$3,'detail')`,
      [ownerB, eventFrom, 'allowed event owner b']);

    const page = countVisibility(engine);
    await enforcePrivateTimelinePageOwner(page.engine, pageOwner);
    const event = countVisibility(engine);
    await enforcePrivateTimelineEventOwners(event.engine, eventFrom);
    expect({
      pageOwners: 1,
      pageVisibilitySelects: page.selects.length,
      eventOwners: 2,
      eventVisibilitySelects: event.selects.length,
    }).toEqual({
      pageOwners: 1,
      pageVisibilitySelects: 0,
      eventOwners: 2,
      eventVisibilitySelects: 0,
    });
  });
});
