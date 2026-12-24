/**
 * LGV ruling 2026-11-24, the two repairs it did not reach yet: `repair ghost-pages` on an unmanaged brain and
 * `repair segmented-mirror`. Both refuse a protected Binder page with permission_denied unless the operator passes
 * --protected-page-override, as the managed ghost route does; an ordinary page in the same run is still repaired.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseRepairArgs, runRepairCommand } from '../src/commands/repair.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { openTwinBrain, type TwinBrain } from './helpers/segmented-twins.ts';
import { exported, fileOf, purge, settle } from './helpers/segmented-withdrawal.ts';
import { withEnv } from './helpers/with-env.ts';

const GUARD = 'GBRAIN_PROTECTED_BINDER_GUARD';
const quiet = { info() {}, warn() {}, error() {} };

/** Runs `fn` with console.error captured: the override is logged there. */
async function logging<T>(fn: () => Promise<T>): Promise<{ value: T; logged: string[] }> {
  const logged: string[] = []; const original = console.error;
  console.error = (...parts: unknown[]) => { logged.push(parts.map(String).join(' ')); };
  try { return { value: await fn(), logged }; } finally { console.error = original; }
}

describe('repair ghost-pages on an unmanaged brain', () => {
  const BINDER = 'docs/binder-gbrain-conops-doc-family-2026-12-24-ghost';
  const PLAIN = 'docs/plain-ghost';
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); });

  test('a Binder ghost is refused without the override and retired with it; the plain ghost goes either way', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-1224-ghost-'));
    const root = join(dir, 'brain'); mkdirSync(root);
    const sourceId = `ghost-${randomUUID().slice(0, 8)}`;
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home'), [GUARD]: undefined, GBRAIN_INTERACTIVE: '0', CI: '1' }, async () => {
        execFileSync('git', ['init', '-q'], { cwd: root });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
        await engine.setConfig('sync.write_through', 'true');
        await claimWorktree(engine, sourceId, root);
        const ctx = { engine, sourceId, remote: false, config: { engine: engine.kind, embedding_disabled: true } as never, dryRun: false, logger: quiet } as OperationContext;
        for (const slug of [BINDER, PLAIN]) {
          await submitPageMutation(ctx, { operation: 'put_page', params: { slug, content: `---\ntype: note\ntitle: ${slug}\n---\n\nBody of ${slug}.\n`, request_id: randomUUID() } });
        }
        const commit = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
        commit('add', '-A'); commit('commit', '-q', '-m', 'pages');
        commit('rm', '-q', `${BINDER}.md`, `${PLAIN}.md`); commit('commit', '-q', '-m', 'moved', `--date=${new Date(Date.now() + 2000).toISOString()}`);
        expect((await engine.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton=1'))[0]!.enabled).toBe(false);
        const live = async () => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug', [sourceId])).map(row => row.slug);
        const run = async (argv: string[]) => {
          let printed = ''; const log = console.log, write = process.stdout.write;
          console.log = (...parts: unknown[]) => { printed += parts.map(String).join(' '); };
          process.stdout.write = ((chunk: string | Uint8Array) => { printed += String(chunk); return true; }) as typeof process.stdout.write;
          try {
            const { logged } = await logging(() => runRepairCommand(engine, ['ghost-pages', '--source', sourceId, '--json', ...argv]));
            return { result: JSON.parse(printed).results[0], logged };
          } finally { console.log = log; process.stdout.write = write; _resetCliExitVerdictForTests(); }
        };

        const preview = (await run([])).result;
        expect(preview.listing.map((entry: { item: string }) => entry.item).sort()).toEqual([`${sourceId}:${BINDER}`, `${sourceId}:${PLAIN}`]);
        const refused = (await run(['--apply', '--expect', preview.preview_hash, '--yes'])).result;
        expect(refused.outcomes).toEqual({ refused: 1, soft_deleted: 1 });
        expect(refused.outcome_items.find((entry: { item: string }) => entry.item === `${sourceId}:${BINDER}`)).toMatchObject({ outcome: 'refused', reason: 'permission_denied' });
        expect(await live()).toEqual([BINDER]);

        const again = (await run([])).result;
        const allowed = await run(['--apply', '--expect', again.preview_hash, '--yes', '--protected-page-override', 'retire the moved\nBinder']);
        expect(allowed.result).toMatchObject({ applied: 1, outcomes: { soft_deleted: 1 } });
        expect(await live()).toEqual([]);
        const line = allowed.logged.find(entry => entry.includes('operator override'))!;
        expect(line).toContain(BINDER);
        expect(line).toContain('operator=local_cli:');
        expect(line).toContain('reason=retire the moved Binder');
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180_000);
});

describe('repair segmented-mirror', () => {
  const BINDER = 'people/binder-gbrain-conops-doc-family-2026-12-24-mirror';
  const PLAIN = 'people/plain-mirror-example';
  const CLAIM: Record<string, string> = { [BINDER]: 'Mirror Example locker code is 6611', [PLAIN]: 'Mirror Example bike lock is 6612' };
  const KEPT = 'Mirror Example adopted a narwhalbot';
  let brain: TwinBrain;

  beforeAll(async () => {
    // Seeded with the guard off: a Binder page that holds a withdrawn row from before the guard.
    await withEnv({ [GUARD]: 'off' }, async () => {
      brain = await openTwinBrain('pglite', [], async seed => { await seed.setSwitch(true); for (const slug of [BINDER, PLAIN]) await seed.put(slug, 1_100_000); });
      for (const slug of [BINDER, PLAIN]) {
        brain.setChatReply(JSON.stringify({ facts: [CLAIM[slug]!, KEPT].map(fact => ({ fact, kind: 'fact', entity: slug, confidence: 1, notability: 'high' })) }));
        expect(await brain.call('extract_facts', { turn_text: `Synthetic record. ${CLAIM[slug]}. ${KEPT}.`, visibility: 'world', valid_from: '2026-10-15T00:00:00Z' }, slug)).toMatchObject({ inserted: 2 });
      }
      await settle(brain, 'pglite');
      durableGitRepo(brain.root, [BINDER, PLAIN].map(slug => slug + '.md'));
      const before = Object.fromEntries([BINDER, PLAIN].map(slug => [slug, readFileSync(fileOf(brain, slug))]));
      for (const slug of [BINDER, PLAIN]) await purge(brain, 'pglite', slug, CLAIM[slug]!);
      await settle(brain, 'pglite');
      for (const slug of [BINDER, PLAIN]) writeFileSync(fileOf(brain, slug), before[slug]!);
      git(brain.root, 'add', '-A'); git(brain.root, 'commit', '-q', '-m', 'older binary state');
    });
  }, 600_000);
  afterAll(() => brain?.close(), 120_000);

  const run = (apply: boolean, expectHash?: string, protectedPageOverride?: string) => withEnv({ ...brain.env(), [GUARD]: undefined }, () => withVerifiedLocalRegistration(brain.engine, brain.cli, async () => {
    const runner = await repairRunner(brain.engine, { apply, logger: quiet });
    return runner.run('segmented-mirror', await resolveRepairScope(brain.engine, brain.sourceId), { explicit: true, sourceFlag: brain.sourceId,
      ...(expectHash ? { expect: expectHash } : {}), ...(protectedPageOverride ? { protectedPageOverride } : {}) });
  }));
  const requests = async () => (await brain.engine.executeRaw<{ slug: string; override: unknown }>(
    "SELECT slug, intent->'protected_page_override' AS override FROM persistence_requests WHERE source_id=$1 AND operation='repair_segmented_mirror' ORDER BY sequence", [brain.sourceId]));

  test('the flag parses for segmented-mirror and still needs a reason', () => {
    expect(parseRepairArgs(['segmented-mirror', '--source', 's', '--apply', '--expect', 'h', '--yes', '--protected-page-override', 'purge the row']).protectedPageOverride).toBe('purge the row');
    expect(() => parseRepairArgs(['segmented-mirror', '--source', 's', '--protected-page-override', ' '])).toThrow();
  });

  test('the Binder file is left as it is without the override and rewritten with it; the plain file is rewritten either way', async () => {
    const preview = await run(false);
    expect(preview.listing?.map(entry => entry.item)).toEqual([BINDER, PLAIN].map(slug => `${brain.sourceId}:${slug}`));
    const stale = readFileSync(fileOf(brain, BINDER));
    const refused = await run(true, preview.preview_hash);
    await settle(brain, 'pglite');
    expect(refused.outcomes).toEqual({ refused: 1, mirrored: 1 });
    expect(refused.outcome_items?.find(entry => entry.item === `${brain.sourceId}:${BINDER}`)).toMatchObject({ outcome: 'refused', reason: 'permission_denied' });
    expect(readFileSync(fileOf(brain, BINDER)).equals(stale)).toBe(true);
    expect(readFileSync(fileOf(brain, PLAIN)).equals(await exported(brain, PLAIN))).toBe(true);
    expect((await requests()).map(row => row.slug)).toEqual([PLAIN]);

    // Nothing was admitted for the Binder page, so the same approval applies once the operator names a reason.
    const { value: allowed, logged } = await logging(() => run(true, preview.preview_hash, 'purge the withdrawn row from the Binder file'));
    await settle(brain, 'pglite');
    expect(allowed.outcomes).toEqual({ mirrored: 1, replayed: 1 });
    expect(readFileSync(fileOf(brain, BINDER)).equals(await exported(brain, BINDER))).toBe(true);
    expect(readFileSync(fileOf(brain, BINDER), 'utf8')).not.toContain(CLAIM[BINDER]!);
    expect((await requests()).at(-1)).toMatchObject({ slug: BINDER, override: { reason: 'purge the withdrawn row from the Binder file' } });
    const line = logged.find(entry => entry.includes('operator override'))!;
    expect(line).toContain(BINDER);
    expect(line).toContain('operator=local_cli:');
  }, 300_000);
});
