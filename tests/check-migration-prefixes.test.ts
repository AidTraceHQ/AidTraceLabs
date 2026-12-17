import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkMigrationPrefixes } from '../scripts/check-migration-prefixes.mjs';

const temporaryDirectories: string[] = [];

async function migrationDirectory(files: string[]) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aidtrace-migration-prefixes-'));
  temporaryDirectories.push(directory);
  await Promise.all(
    files.map(async (filename) => {
      await writeFile(path.join(directory, filename), '-- test migration\n');
    }),
  );
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('checkMigrationPrefixes', () => {
  it('allows the exact legacy duplicate filenames', async () => {
    const directory = await migrationDirectory([
      '003_scheduled_reverification_claims.sql',
      '003_verification_memo.sql',
      '003_wallet_roles_updated_index.sql',
      '005_audit_events_append_only.sql',
      '005_record_pagination_indexes.sql',
      '006_schema_migration_checksums.sql',
    ]);

    await expect(checkMigrationPrefixes(directory)).resolves.toHaveLength(6);
  });

  it.each([
    ['003', '003_scheduled_reverification_claims.sql'],
    ['005', '005_audit_events_append_only.sql'],
  ])('rejects a new file reusing legacy prefix %s', async (prefix, legacyFilename) => {
    const directory = await migrationDirectory([legacyFilename, `${prefix}_new_migration.sql`]);

    await expect(checkMigrationPrefixes(directory)).rejects.toThrow(
      `Duplicate migration prefix ${prefix}`,
    );
  });

  it('rejects duplicate prefixes among new migrations', async () => {
    const directory = await migrationDirectory(['007_first_change.sql', '007_second_change.sql']);

    await expect(checkMigrationPrefixes(directory)).rejects.toThrow(
      'Duplicate migration prefix 007',
    );
  });

  it('rejects malformed migration filenames', async () => {
    const directory = await migrationDirectory([
      '7_missing_padding.sql',
      '008_Bad_Name.sql',
      '009_empty_.sql',
      '010_missing_suffix',
      '011_wrong_suffix.SQL',
    ]);

    await expect(checkMigrationPrefixes(directory)).rejects.toThrow('Malformed migration filename');
  });
});
