/* global console, process */
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const LEGACY_ALLOWLIST = new Set([
  '003_scheduled_reverification_claims.sql',
  '003_verification_memo.sql',
  '003_wallet_roles_updated_index.sql',
  '005_audit_events_append_only.sql',
  '005_record_pagination_indexes.sql',
]);

const MIGRATION_NAME = /^(\d{3})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;

export async function checkMigrationPrefixes(migrationDirectory) {
  const filenames = (await readdir(migrationDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();

  const errors = [];
  const prefixes = new Map();

  for (const filename of filenames) {
    const match = filename.match(MIGRATION_NAME);
    if (!match) {
      errors.push(`Malformed migration filename: ${filename}`);
      continue;
    }

    const [, prefix] = match;
    const files = prefixes.get(prefix) ?? [];
    files.push(filename);
    prefixes.set(prefix, files);
  }

  for (const [prefix, files] of prefixes) {
    const nonLegacy = files.filter((filename) => !LEGACY_ALLOWLIST.has(filename));
    if (nonLegacy.length > 1 || (nonLegacy.length > 0 && files.length > nonLegacy.length)) {
      errors.push(`Duplicate migration prefix ${prefix}: ${files.join(', ')}`);
    }
  }

  if (errors.length > 0) {
    throw new Error(errors.join('\n'));
  }

  return filenames;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const migrationDirectory = path.resolve(process.argv[2] ?? 'migrations');
  checkMigrationPrefixes(migrationDirectory)
    .then((filenames) => {
      console.log(`Migration prefix check passed (${filenames.length} files).`);
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
