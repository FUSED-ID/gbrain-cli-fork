/**
 * Eight real src getConfig sites were parked on UNRESOLVED_CONFIG_READS when the
 * scanner started requiring an engine parameter. Their keys are then unchecked.
 * The rows must be absent once those parameters resolve again.
 */
import { expect, test } from 'bun:test';
import { UNRESOLVED_CONFIG_READS } from './helpers/config-reader-registry.ts';

const REAL_SITES: ReadonlyArray<readonly [string, string]> = [
  ['src/core/ai/chat-fallback-planes.ts', "'chat_fallback_chain'"],
  ['src/core/ai/chat-fallback-planes.ts', "'chat_fallback_on_refusal'"],
  ['src/core/ai/legacy-model-pin.ts', 'key'],
  ['src/core/consent.ts', 'SPEND_POSTURE_CONFIG_KEY'],
  ['src/core/rust-engine/chunk-input.ts', "'embedding_model'"],
  ['src/core/rust-engine/chunk-input.ts', 'key'],
  ['src/core/rust-engine/store-members/common.ts', 'key'],
  ['src/core/rust-engine/store-members/vectors.ts', 'key'],
];

test('the eight real config reads are not on the unresolved allowlist', () => {
  const hits = UNRESOLVED_CONFIG_READS.filter((row) =>
    REAL_SITES.some(([file, expr]) => row.file === file && row.expr === expr));
  expect(hits).toEqual([]);
});
