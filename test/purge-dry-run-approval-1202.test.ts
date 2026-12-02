import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { PolicyRule } from '../src/core/policy/fence.ts';
import { approveAction, readApprovalRequest } from '../src/core/policy/approvals.ts';
import { applyPolicyChange } from '../src/core/policy/store.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { setEnforcement } from '../src/core/policy/enforcement.ts';
import { ownerWriteAgentMarker } from '../src/core/interaction.ts';
import { runJobsSubmit } from '../src/commands/jobs/submit.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { caught } from './helpers/agent-envelope.ts';
import { withEnv } from './helpers/with-env.ts';

const owner: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async (prompt: string) => /Type ([0-9a-f]{8})/.exec(prompt)?.[1] ?? null };
const localCtx = (engine: BrainEngine) => ({ engine, config: { engine: 'pglite' }, remote: false, dryRun: false, sourceId: 'default',
  logger: { info: () => {}, warn: () => {}, error: () => {} } }) as unknown as OperationContext;
const op = (name: string) => operations.find(o => o.name === name)!;
const approvalIdOf = (e: unknown) => /approval_id=([0-9a-f-]+)/.exec((e as { detail?: string }).detail ?? '')?.[1] ?? '';

function ownerEnv(): Record<string, string | undefined> {
  const env = { ...process.env } as Record<string, string | undefined>;
  const cleared: Record<string, string | undefined> = {};
  for (let marker = ownerWriteAgentMarker(env as NodeJS.ProcessEnv); marker; marker = ownerWriteAgentMarker(env as NodeJS.ProcessEnv)) {
    cleared[marker] = undefined;
    delete env[marker];
  }
  return cleared;
}

const asAgent = <T,>(fn: () => Promise<T>) => withEnv({ ...ownerEnv(), CLAUDECODE: '1' }, fn);
const asOwner = <T,>(fn: () => Promise<T>) => withEnv(ownerEnv(), fn);

describe('dry-run purge approval', () => {
  let engine: PGLiteEngine;
  let queue: MinionQueue;

  beforeEach(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    queue = new MinionQueue(engine);
    await applyPolicyChange(engine, { scope: 'owner', rules: [{ id: 'delete-ask', verb: 'delete', decision: 'ask' } satisfies PolicyRule], change: 'test', probe: owner });
    await setEnforcement(engine, 'enforced', { probe: owner });
    await asOwner(() => op('put_page').handler(localCtx(engine), { slug: 'notes/dry-run-approval', request_id: randomUUID(), content: '---\ntitle: dry run approval\ntype: note\n---\nA note.' }));
    const revision = (await engine.readPageSnapshot('notes/dry-run-approval', { sourceId: 'default', includeDeleted: true }))!.revision;
    await asOwner(() => op('delete_page').handler(localCtx(engine), { slug: 'notes/dry-run-approval', expected_revision: revision, request_id: randomUUID() }));
  }, 120_000);

  afterEach(async () => { await engine?.disconnect(); }, 60_000);

  test('dry-run keeps the approval available for the later real purge', async () => {
    const approvalBase = { scope: 'pages', olderThanHours: 0, confirm: 'yes-i-mean-it' };
    const asked = await caught(() => asAgent(() => runJobsSubmit({ args: ['submit', 'purge', '--params', JSON.stringify(approvalBase), '--queue-only'], engine, queue } as never)));
    const approvalId = approvalIdOf(asked);
    expect(approvalId).not.toBe('');
    await approveAction(engine, approvalId, { probe: owner });

    await asAgent(() => runJobsSubmit({ args: ['submit', 'purge', '--params', JSON.stringify({ ...approvalBase, dryRun: true, approval_id: approvalId }), '--queue-only'], engine, queue } as never));
    expect((await readApprovalRequest(engine, approvalId))!.state).toBe('approved');

    await asAgent(() => runJobsSubmit({ args: ['submit', 'purge', '--params', JSON.stringify({ ...approvalBase, dryRun: false, approval_id: approvalId }), '--queue-only'], engine, queue } as never));
    expect((await readApprovalRequest(engine, approvalId))!.state).toBe('claimed');
  });
});
