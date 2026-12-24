import type { BrainEngine } from './engine.ts';
import { assertUnmanagedCanonicalWriter } from './persistence/maintenance.ts';
import { sanitizeText } from './batch-rows.ts';
import type { ParsedMarkdown } from './markdown.ts';
import { opError } from './ops/contract.ts';
import { pageNames, type PageNames } from './private-route-names.ts';
import { resolvePrivateWriteSource, type PrivateSourceSnapshot } from './private-source-routing.ts';
import { pageWriteSlug } from './slug-namespace.ts';
import { validateSlug } from './utils.ts';
import { assertPageWriteThroughReady } from './write-through.ts';

/** The refusal of a write that private routing sends to another source than the one it can write. */
export function privateRouteRefusal(slug: string, sourceId: string, privateSourceId: string) {
  return opError('permission_denied',
    `page '${slug}' is routed to private source '${privateSourceId}', and this write can only write source '${sourceId}'. Nothing was written.`,
    `On the brain host, write the whole page with put_page and source_id '${privateSourceId}'.`);
}

/** For a write that cannot move its page (a body streamed or spliced in parts): refuses it, before anything is staged, when its names route the page. */
export async function refusePrivateRoute(engine: BrainEngine, sourceId: string, slug: string, names: PageNames): Promise<void> {
  const route = await resolvePrivateWriteSource(engine, { requestedSourceId: sourceId, slug, ...names });
  if (route.routed && route.sourceId !== sourceId) throw privateRouteRefusal(slug, sourceId, route.sourceId);
}

/** The slug an import writes: normal, and in its configured namespace unless the source already stores the page under the slug as sent. */
export async function importWriteSlug(engine: BrainEngine, slug: string, sourceId = 'default'): Promise<string> {
  return validateSlug(await pageWriteSlug({ engine }, slug, sourceId));
}

export async function routeMarkdownImport(
  engine: BrainEngine,
  prepare: unknown,
  parsed: ParsedMarkdown,
  slug: string,
  sourceId: string | undefined,
  sourceSnapshot?: PrivateSourceSnapshot,
  remote?: boolean,
): Promise<{ slug: string; sourceId: string | undefined; routedFromSourceId: string | null; privateSourceStamp?: string }> {
  if (!prepare) {
    await assertUnmanagedCanonicalWriter(engine, 'direct content import', { sourceId: sourceId ?? 'default' });
    slug = await importWriteSlug(engine, slug, sourceId);
  }
  // Canonicalize only free-prose fields before protected-fence parsing, hidden
  // row merging, hashing and indexing. Frontmatter identities stay untouched.
  parsed.title = sanitizeText(parsed.title);

  // Route markdown imports through the same private-source policy as put_page.
  // A routed destination must be writable before its canonical row is created.
  const requestedSourceId = sourceId ?? 'default';
  const route = await resolvePrivateWriteSource(engine, { requestedSourceId, slug, ...pageNames(parsed) }, { sourceSnapshot });
  // As put_page refuses a remote caller: untrusted text (an unmanaged ingest_capture) never chooses a private page.
  if (route.routed && remote === true) {
    throw opError('permission_denied',
      `import of '${slug}' is routed to private source '${route.privateSourceId ?? route.sourceId}' and cannot be written from untrusted content`,
      'Ask the brain host to make this private routed write through its trusted local CLI.');
  }
  const routedFromSourceId = route.routed && route.sourceId !== requestedSourceId
    ? requestedSourceId
    : null;
  // A prepared publication is bound to the source it was accepted for, so it cannot move the page (put_page and capture
  // choose the private source before they submit).
  if (prepare && routedFromSourceId) throw privateRouteRefusal(slug, requestedSourceId, route.sourceId);
  if (route.routed) sourceId = route.sourceId;
  if (routedFromSourceId && sourceId) {
    slug = validateSlug(await pageWriteSlug({ engine }, slug));
    await assertPageWriteThroughReady(engine, slug, sourceId);
  }
  return { slug, sourceId, routedFromSourceId, ...(sourceSnapshot ? { privateSourceStamp: sourceSnapshot.stamp } : {}) };
}
