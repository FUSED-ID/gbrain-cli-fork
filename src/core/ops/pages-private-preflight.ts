import { pageNames } from '../private-route-names.ts';
import { explicitCaptureType, mergeCaptureFrontmatter } from '../capture-content.ts';
import { parseMarkdown } from '../markdown.ts';
import { assertPrivateRoutingArmed, enforcePrivatePageWrite, isAllowlistedCollision, resolvePrivateWriteSource, shouldAssertPrivateRouting } from '../private-source-routing.ts';
import { storedWriteSlug } from '../persistence/legacy-slug-put.ts';
import { isPersonSlug } from '../slug-namespace.ts';
import { normalizeSlug } from '../utils.ts';
import { assertPageWriteThroughReady } from '../write-through.ts';
import { opError, type OperationContext } from './contract.ts';

export async function preflightPutPagePrivateWrite(
  ctx: OperationContext,
  sourceId: string,
  p: { slug?: unknown; content?: unknown },
): Promise<{ sourceId: string; routedFromSourceId: string | null }> {
  if (typeof p.slug !== 'string' || typeof p.content !== 'string') return { sourceId, routedFromSourceId: null };
  if (!(await shouldAssertPrivateRouting(ctx.engine, sourceId))) return { sourceId, routedFromSourceId: null };
  const parsed = parseMarkdown(p.content, p.slug);
  const names = pageNames(parsed);
  const route = await resolvePrivateWriteSource(ctx.engine, { requestedSourceId: sourceId, slug: p.slug, ...names });
  const moved = route.routed && route.sourceId !== sourceId;
  if (moved && route.reason === 'existing_private_page' && sourceId === 'default'
    && isPersonSlug(p.slug) && parsed.type !== 'person' && /\bperson\b/i.test(parsed.title ?? '')
    && !isAllowlistedCollision(sourceId, p.slug)) {
    throw opError(
      'permission_denied',
      `put_page slug '${p.slug}' collides with an existing private identity and cannot be routed implicitly`,
      'Use the private source explicitly or add the exact approved collision to the privacy allowlist.',
    );
  }
  if (route.routed && ctx.remote !== false) {
    throw opError(
      'permission_denied',
      `put_page slug '${p.slug}' is routed to private source '${route.privateSourceId ?? route.sourceId}' and cannot be written by a remote caller`,
      'Ask the brain host to make this private routed write through its trusted local CLI.',
    );
  }
  if (moved && ctx.remote === false) {
    await assertPageWriteThroughReady(ctx.engine, p.slug, route.sourceId);
    const armed = await assertPrivateRoutingArmed(ctx.engine);
    // A moved write lands only in the armed private source that the route names. enforcePrivatePageWrite
    // would return at once here (it asserts only for 'default'), so the check is explicit.
    if (route.sourceId !== route.privateSourceId || route.sourceId !== armed.privateSourceId) {
      throw opError(
        'permission_denied',
        `put_page slug '${p.slug}' was routed to '${route.sourceId}', not to the armed private source '${armed.privateSourceId}'`,
        'Nothing was written. Report this routing mismatch; do not retry.',
      );
    }
  }
  if (!moved) await enforcePrivatePageWrite(ctx.engine, { requestedSourceId: sourceId, slug: p.slug, ...names });
  return { sourceId: route.sourceId, routedFromSourceId: moved ? sourceId : null };
}

/** `preflightPutPagePrivateWrite` for `capture`: the raw body with the capture's own frontmatter merged in, as it is stored. */
export async function preflightCapturePrivateWrite(
  ctx: OperationContext,
  sourceId: string,
  p: Record<string, unknown>,
): Promise<{ sourceId: string; routedFromSourceId: string | null }> {
  if (typeof p.content !== 'string') return { sourceId, routedFromSourceId: null };
  const type = explicitCaptureType(p.content, typeof p.type === 'string' ? p.type : undefined);
  const content = mergeCaptureFrontmatter(p.content, { type, capturedVia: ctx.remote === false ? 'capture-cli' : 'capture-mcp' });
  // A capture without a slug gets an inbox slug, which names nobody: only its type and title can route it.
  return preflightPutPagePrivateWrite(ctx, sourceId, { slug: typeof p.slug === 'string' && p.slug ? p.slug : 'inbox/capture', content });
}

/** After a routed write: soft-deletes the live copies the page left behind in the source it was routed away from, under each of `slugs` (as sent, and in its namespace) as it is stored there. */
export async function removeRoutedDefaultCopy(ctx: OperationContext, slugs: unknown[], routedFromSourceId: string | null): Promise<void> {
  if (!routedFromSourceId) return;
  const { routedDefaultTombstoneParams } = await import('../persistence/page-prepare.ts');
  const { submitPageMutation } = await import('../persistence/page-mutations.ts');
  for (const slug of new Set(slugs)) {
    if (typeof slug !== 'string') continue;
    const normal = normalizeSlug(slug);
    const stored = await storedWriteSlug(ctx.engine, routedFromSourceId, slug, normal) ?? normal;
    const existing = await ctx.engine.readPageSnapshot(stored, { sourceId: routedFromSourceId, includeDeleted: true });
    if (!existing || existing.page.deleted_at != null) continue;
    await submitPageMutation(ctx, { operation: 'delete_page', params: routedDefaultTombstoneParams(stored, routedFromSourceId, existing.revision) });
  }
}
