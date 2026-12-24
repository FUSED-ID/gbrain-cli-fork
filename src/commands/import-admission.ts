import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { importFromContent, type ImportResult } from '../core/import-file.ts';
import { opError, type OperationContext } from '../core/ops/contract.ts';
import { preflightPutPagePrivateWrite } from '../core/ops/pages-private-preflight.ts';
import { reservedSkillPathRefusal } from '../core/persistence/import-prepare.ts';
import { managedPersistenceEnabled } from '../core/persistence/ownership.ts';
import { submitPageMutation } from '../core/persistence/page-mutations.ts';
import { routedDefaultTombstoneParams } from '../core/persistence/page-prepare.ts';
import { slugifyPath } from '../core/sync.ts';
import { validateSlug } from '../core/utils.ts';
import {
  DEFAULT_CONVERSION_LIMITS,
  defaultDocumentConverterRegistry,
  DocumentConversionError,
  parseZipMaxRatioConfig,
  readOptionalEngineConfig,
  type ConversionBudgetLimits,
  type SerializedConvertedDocument,
} from '../core/converters/index.ts';

export const CONVERTIBLE_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.docx',
  '.xlsx',
  '.pptx',
  '.csv',
  '.tsv',
  '.svg',
]);

export function isConvertibleDocumentPath(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return CONVERTIBLE_DOCUMENT_EXTENSIONS.has(ext);
}

export function deriveConvertedDocumentSlug(
  relativePath: string,
  explicitSlug?: string,
): string {
  let slug: string;
  if (explicitSlug && explicitSlug.trim().length > 0) {
    slug = validateSlug(explicitSlug.trim());
  } else {
    const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const ext = extname(normalized);
    const stem = ext ? normalized.slice(0, normalized.length - ext.length) : normalized;
    const extSuffix = ext ? ext.slice(1).toLowerCase().replace(/[^a-z0-9]+/g, '') : 'doc';
    const distinctRel = extSuffix ? `${stem}-${extSuffix}.md` : `${stem}-doc.md`;
    const candidate = slugifyPath(distinctRel);
    if (!candidate) {
      throw opError(
        'invalid_params',
        `Document path "${relativePath}" produces no usable slug.`,
        'Pass an explicit --slug value or rename the file with letters or digits before importing.',
      );
    }
    slug = validateSlug(candidate);
  }

  const reserved = reservedSkillPathRefusal(`${slug}.md`);
  if (reserved) throw reserved;
  return slug;
}

async function readBoundedDocumentFile(
  filePath: string,
  maxBytes: number,
): Promise<Buffer> {
  const lst = lstatSync(filePath);
  if (lst.isSymbolicLink()) {
    throw opError(
      'invalid_params',
      `Refusing to import symlinked document "${basename(filePath)}".`,
      'Pass the real document path directly rather than a symbolic link.',
    );
  }
  const flags =
    typeof fsConstants.O_NOFOLLOW === 'number'
      ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
      : fsConstants.O_RDONLY;
  const handle = await open(filePath, flags);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw opError(
        'invalid_params',
        `Document path "${basename(filePath)}" is not a regular file.`,
        'Provide a regular document file to import.',
      );
    }
    if (st.size > maxBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Document "${basename(filePath)}" (${st.size} bytes) exceeds the ${maxBytes}-byte converter limit.`,
        'Split or shrink the file so it stays under 32 MiB before importing.',
        'input_size_limit',
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.alloc(64 * 1024);
    let pos = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new DocumentConversionError(
          'document_limit_exceeded',
          `Document "${basename(filePath)}" grew past the ${maxBytes}-byte converter limit while reading.`,
          'Split or shrink the file so it stays under 32 MiB before importing.',
          'input_size_limit',
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      pos += bytesRead;
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

export interface AdmitConvertedDocumentOptions {
  readonly sourceId?: string;
  readonly noEmbed?: boolean;
  readonly slug?: string;
  readonly isDirectoryImport?: boolean;
  readonly limitOverrides?: Partial<ConversionBudgetLimits>;
  readonly logger?: OperationContext['logger'];
}

interface StoredDocumentPage { live: boolean; revision: string | null; unchanged: boolean }

/** The page at the document's slug in one source; refuses when a live page there does not come from this document. */
async function readStoredDocumentPage(
  engine: BrainEngine,
  slug: string,
  sourceId: string,
  serialized: SerializedConvertedDocument,
  expectedOriginId: string,
): Promise<StoredDocumentPage> {
  const snapshot = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
  const existing = snapshot?.page ?? (await engine.getPage(slug, { sourceId, includeDeleted: true }));
  const revision: string | null = snapshot?.revision ?? existing?.knowledge_revision ?? null;
  if (!existing || existing.deleted_at) return { live: false, revision, unchanged: false };

  const fm = (existing.frontmatter ?? {}) as Record<string, unknown>;
  const existingConvertedFrom = typeof fm.converted_from === 'string' && fm.converted_from.length > 0 ? fm.converted_from : null;
  const existingOriginalFilename = typeof fm.original_filename === 'string' && fm.original_filename.length > 0 ? fm.original_filename : null;
  const existingOriginId = typeof fm.original_origin_id === 'string' && fm.original_origin_id.length > 0 ? fm.original_origin_id : null;
  const existingOriginalSha = typeof fm.original_sha256 === 'string' ? fm.original_sha256 : null;

  const ownedBySameDocument =
    existingConvertedFrom !== null &&
    existingOriginalFilename !== null &&
    existingOriginalFilename === serialized.originalFilename &&
    existingOriginId !== null &&
    existingOriginId === expectedOriginId;

  if (!ownedBySameDocument) {
    throw opError(
      'slug_conflict',
      `Refusing to overwrite unrelated existing page "${slug}" when importing "${serialized.originalFilename}".`,
      'Pass an explicit --slug that does not collide with an existing note, or rename the source document before importing.',
      { reason: 'unrelated_page_exists' },
    );
  }

  return {
    live: true,
    revision,
    unchanged: existingOriginalSha === serialized.originalSha256 && existing.content_hash === serialized.serializedSha256,
  };
}

export async function admitConvertedDocumentFile(
  engine: BrainEngine,
  filePath: string,
  relativePath: string,
  opts: AdmitConvertedDocumentOptions = {},
): Promise<ImportResult> {
  const sid = opts.sourceId ?? 'default';
  const maxZipRatio = parseZipMaxRatioConfig(
    await readOptionalEngineConfig(engine, 'ingestion.zip_max_ratio'),
  );
  const limits: Partial<ConversionBudgetLimits> = {
    maxCompressionRatio: maxZipRatio,
    ...opts.limitOverrides,
  };
  const maxInputBytes = limits.maxInputBytes ?? DEFAULT_CONVERSION_LIMITS.maxInputBytes;

  const normalizedRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const expectedOriginId = opts.isDirectoryImport
    ? (normalizedRel.length <= 120
        ? `rel:${normalizedRel}`
        : `rel_sha256:${createHash('sha256').update(normalizedRel, 'utf8').digest('hex').slice(0, 32)}`)
    : `path_sha256:${createHash('sha256').update(resolve(filePath), 'utf8').digest('hex').slice(0, 32)}`;

  const rawBytes = await readBoundedDocumentFile(filePath, maxInputBytes);
  const { serialized } = await defaultDocumentConverterRegistry.convertAndSerialize(
    rawBytes,
    {
      filename: basename(filePath),
      extension: extname(filePath).toLowerCase(),
      originalOriginId: expectedOriginId,
    },
    limits,
  );

  const targetSlug = deriveConvertedDocumentSlug(relativePath, opts.slug);

  const managed = await managedPersistenceEnabled(engine);
  if (managed) {
    const ctx: OperationContext = {
      engine,
      config: { engine: engine.kind } as OperationContext['config'],
      sourceId: sid,
      remote: false,
      dryRun: false,
      logger: opts.logger ?? {
        info: () => {},
        warn: (msg: string) => process.stderr.write(`[import-document] WARN: ${msg}\n`),
        error: (msg: string) => process.stderr.write(`[import-document] ERROR: ${msg}\n`),
      },
    };
    // D1 (fork): this write skips the put_page handler, so it takes that handler's private route here. The route comes
    // first: ownership is then checked in the source written to, and in the default copy the route moves away from.
    const route = await preflightPutPagePrivateWrite(ctx, sid, { slug: targetSlug, content: serialized.markdown });
    const target = await readStoredDocumentPage(engine, targetSlug, route.sourceId, serialized, expectedOriginId);
    const movedFrom = route.routedFromSourceId
      ? await readStoredDocumentPage(engine, targetSlug, route.routedFromSourceId, serialized, expectedOriginId)
      : null;
    if (target.unchanged && !movedFrom?.live) return { slug: targetSlug, status: 'skipped', chunks: 0, error: 'unchanged' };
    const response = await submitPageMutation(ctx, {
      operation: 'put_page',
      params: {
        slug: targetSlug,
        content: serialized.markdown,
        content_origin: 'tool_output',
        source_kind: 'document-import',
        source_uri: serialized.originalFilename,
        ingested_via: 'import-document',
        ...(opts.noEmbed ? { defer_embedding: true } : {}),
        ...(route.routedFromSourceId ? { source_id: route.sourceId } : {}),
        ...(target.live && target.revision ? { expected_revision: target.revision } : {}),
        request_id: randomUUID(),
      },
    });
    if (route.routedFromSourceId && movedFrom?.live) {
      await submitPageMutation(ctx, {
        operation: 'delete_page',
        params: routedDefaultTombstoneParams(targetSlug, route.routedFromSourceId, String(movedFrom.revision)),
      });
    }
    const noop = response.noop === true || response.status === 'unchanged' || response.status === 'skipped';
    return {
      slug: String(response.slug ?? targetSlug),
      status: noop ? 'skipped' : 'imported',
      chunks: Number(response.chunks ?? 0),
      ...(noop ? { error: 'unchanged' } : {}),
    };
  }

  const stored = await readStoredDocumentPage(engine, targetSlug, sid, serialized, expectedOriginId);
  if (stored.unchanged) return { slug: targetSlug, status: 'skipped', chunks: 0, error: 'unchanged' };

  return importFromContent(engine, targetSlug, serialized.markdown, {
    noEmbed: opts.noEmbed,
    sourceId: opts.sourceId,
    source_kind: 'document-import',
    source_uri: serialized.originalFilename,
    ingested_via: 'import-document',
    remote: false,
    expectedBaseRevision: stored.revision,
    holdNoncanonicalPrivate: true,
    writeGate: {
      tier: 'external_untrusted',
      origin: {
        channel: 'import:document',
        source_uri: serialized.originalFilename,
        source_kind: 'document-import',
      },
      requestId: null,
    },
  });
}
