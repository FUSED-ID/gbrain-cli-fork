import type { Migration } from './types.ts';
import { failClosedLedgerGuards } from '../guard-ledger-checks.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// A fact purge's derivation match lowered with pg_catalog.lower, which follows the database LC_CTYPE. On a C locale
// that folds ASCII only, a Greek capital claim left a row that stated it with a final sigma, and a Turkish dotted
// capital I left the form JavaScript lowercases it to, while the receipt still said the store was deleted. The refuse
// trigger now maps those letters itself (localeLowerSql / normalizeFoldSql in page-body/schema.ts), the same fold the
// sweep uses. The marker is that Greek and Turkish map, which an older body does not contain. PGLite has no ICU
// collation, so the map is translate rather than COLLATE. Replaces only gbrain_refuse_purging_derivation: its trigger
// already calls it. A function another role owns is left and named on stderr, never an abort. No row is read or written.
export const v348: Migration = {
  version: 348,
  name: 'derivation_purge_locale_lower',
  idempotent: true,
  sql: '',
  handler: async engine => {
    const { left, role } = await failClosedLedgerGuards(engine);
    if (left.length === 0) return;
    process.stderr.write(`  guards: ${left.length} derivation purge guard(s) still lower with the database locale (${left.join(', ')}): `
      + `CREATE OR REPLACE FUNCTION needs the owner. As that role run ALTER FUNCTION public.<name>() OWNER TO ${role}, or connect gbrain as it; the next migration run re-creates them (docs/ENGINES.md#purge-and-withdrawal-guards).\n`);
  },
};
