import { randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../scripts/migrate.js';
import {
  createAuditorAssignmentService,
  createPostgresAuditorAssignmentStore,
  type AssignmentActor,
} from '../server/auditor-assignments.js';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('accountability workflow', () => {
  const schema = 'aidtrace_accountability_test_' + randomBytes(6).toString('hex');
  const organization = Keypair.random().publicKey();
  const member = Keypair.random().publicKey();
  const reviewer = Keypair.random().publicKey();
  const opener = Keypair.random().publicKey();
  const ownerActor: AssignmentActor = { address: organization, role: 'organization' };
  const reviewerActor: AssignmentActor = { address: reviewer, role: 'donor' };
  let owner: Pool;
  let runtime: Pool;
  let maintenance: Pool;
  let service: ReturnType<typeof createAuditorAssignmentService>;
  let counter = 0;

  function nextId(prefix: string): string {
    counter += 1;
    return `${prefix}-${schema.slice(-6)}-${counter}`;
  }

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: process.env.TEST_DATABASE_URL_UNPOOLED });
    await maintenance.query(`CREATE SCHEMA ${schema}`);
    await maintenance.query(`GRANT USAGE ON SCHEMA ${schema} TO aidtrace_runtime`);
    owner = new Pool({
      connectionString: process.env.TEST_DATABASE_URL_UNPOOLED,
      options: `-c search_path=${schema}`,
      max: 1,
    });
    runtime = new Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path=${schema}`,
      max: 2,
    });
    await runMigrations(owner);
    await owner.query(
      `GRANT SELECT, INSERT ON users, programmes, organization_memberships,
       auditor_assignments, auditor_assignment_versions, verification_reports,
       verification_report_versions, disputes, aid_records, audit_events,
       disbursement_batches TO aidtrace_runtime`,
    );
    await owner.query(
      `GRANT UPDATE (state, state_note, state_changed_by, state_changed_at, updated_at)
       ON disputes TO aidtrace_runtime`,
    );
    await owner.query(`INSERT INTO users (wallet_address) VALUES ($1), ($2), ($3), ($4)`, [
      organization,
      member,
      reviewer,
      opener,
    ]);
    await owner.query(
      `INSERT INTO organizations (wallet_address, display_name, normalized_name)
       VALUES ($1, 'Relief Org', 'relief org')`,
      [organization],
    );
    await owner.query(
      `INSERT INTO programmes (id, organization_wallet, name)
       VALUES ('prog-accountability-1', $1, 'Clean water'),
              ('prog-accountability-2', $1, 'Food parcels')`,
      [organization],
    );
    await owner.query(
      `INSERT INTO organization_memberships (organization_wallet, member_wallet, granted_by)
       VALUES ($1, $2, $1)`,
      [organization, member],
    );
    service = createAuditorAssignmentService({
      store: createPostgresAuditorAssignmentStore(runtime),
    });
  });

  afterAll(async () => {
    await runtime?.end();
    await owner?.end();
    await maintenance?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await maintenance?.end();
  });

  it('blocks conflicted reviewers and only lets the assigned reviewer author a report', async () => {
    await expect(
      service.request(ownerActor, 'prog-accountability-1', { reviewerWallet: member }),
    ).rejects.toMatchObject({ status: 400 });

    const assignment = await service.request(ownerActor, 'prog-accountability-1', {
      reviewerWallet: reviewer,
    });
    await expect(
      runtime.query(
        `INSERT INTO verification_reports (
           id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by
         ) VALUES ($1, $2, 'prog-accountability-1', $3, $4, $4)`,
        [nextId('report'), assignment.id, organization, reviewer],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    await service.decide(reviewerActor, assignment.id, 'accept', {});
    await expect(
      runtime.query(
        `INSERT INTO verification_reports (
           id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by
         ) VALUES ($1, $2, 'prog-accountability-1', $3, $4, $5)`,
        [nextId('report'), assignment.id, organization, reviewer, member],
      ),
    ).rejects.toMatchObject({ code: '23001' });
    const reportId = nextId('report');
    await runtime.query(
      `INSERT INTO verification_reports (
         id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by
       ) VALUES ($1, $2, 'prog-accountability-1', $3, $4, $4)`,
      [reportId, assignment.id, organization, reviewer],
    );
    await runtime.query(
      `INSERT INTO verification_report_versions (report_id, version, state, changed_by, note)
       VALUES ($1, 1, 'submitted', $2, 'The programme matches its approved records.')`,
      [reportId, reviewer],
    );

    const report = await runtime.query(
      `SELECT r.submitted_by, v.version, v.state, v.note, v.changed_by
       FROM verification_reports r
       JOIN verification_report_versions v ON v.report_id = r.id
       WHERE r.id = $1`,
      [reportId],
    );
    expect(report.rows).toEqual([
      {
        submitted_by: reviewer,
        version: 1,
        state: 'submitted',
        note: 'The programme matches its approved records.',
        changed_by: reviewer,
      },
    ]);
  });

  it('appends immutable corrections with audit entries and records dispute resolution', async () => {
    const assignment = await service.request(ownerActor, 'prog-accountability-2', {
      reviewerWallet: reviewer,
    });
    await service.decide(reviewerActor, assignment.id, 'accept', {});
    const reportId = nextId('report');
    await runtime.query(
      `INSERT INTO verification_reports (
         id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by
       ) VALUES ($1, $2, 'prog-accountability-2', $3, $4, $4)`,
      [reportId, assignment.id, organization, reviewer],
    );
    await runtime.query(
      `INSERT INTO verification_report_versions
         (report_id, version, state, changed_by, note)
       VALUES ($1, 1, 'submitted', $2, 'Initial review.')`,
      [reportId, reviewer],
    );
    await expect(
      runtime.query(
        `INSERT INTO verification_report_versions
           (report_id, version, state, changed_by, note)
         VALUES ($1, 2, 'accepted', $2, 'Unauthorized correction.')`,
        [reportId, member],
      ),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(
      runtime.query(
        `INSERT INTO verification_report_versions
           (report_id, version, state, changed_by, note)
         VALUES ($1, 3, 'accepted', $2, 'Skipped version.')`,
        [reportId, reviewer],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await runtime.query(
      `INSERT INTO verification_report_versions
         (report_id, version, state, changed_by, note)
       VALUES ($1, 2, 'accepted', $2, 'Corrected review.')`,
      [reportId, reviewer],
    );

    const versions = await runtime.query(
      `SELECT version, state, note
       FROM verification_report_versions WHERE report_id = $1 ORDER BY version`,
      [reportId],
    );
    expect(versions.rows).toEqual([
      { version: 1, state: 'submitted', note: 'Initial review.' },
      { version: 2, state: 'accepted', note: 'Corrected review.' },
    ]);
    const audit = await runtime.query(
      `SELECT actor_wallet, metadata_json->>'version' AS version FROM audit_events
       WHERE metadata_json->>'reportId' = $1
         AND action = 'verification_report_version_added'
       ORDER BY (metadata_json->>'version')::int`,
      [reportId],
    );
    expect(audit.rows).toEqual([
      { actor_wallet: reviewer, version: '1' },
      { actor_wallet: reviewer, version: '2' },
    ]);
    await expect(
      owner.query(
        "UPDATE verification_report_versions SET note = 'Rewritten.' WHERE report_id = $1",
        [reportId],
      ),
    ).rejects.toMatchObject({ code: '23001' });
    await expect(
      owner.query('DELETE FROM verification_report_versions WHERE report_id = $1', [reportId]),
    ).rejects.toMatchObject({ code: '23001' });

    const recordId = nextId('record');
    await owner.query(
      `INSERT INTO aid_records
         (id, organization_wallet, recipient_name, recipient_wallet, purpose, amount_stroops,
          asset_code, network, disbursement_date, status, created_by)
       VALUES ($1, $2, 'Beneficiary', $3, 'Food parcels', 1000, 'XLM', 'testnet',
               '2026-01-15', 'unverified', $2)`,
      [recordId, organization, opener],
    );
    const disputeId = nextId('dispute');
    await runtime.query(
      `INSERT INTO disputes (id, aid_record_id, claim_type, opened_by, reason)
       VALUES ($1, $2, 'delivery', $3, 'Delivery details need review.')`,
      [disputeId, recordId, opener],
    );
    await runtime.query(
      `UPDATE disputes
       SET state = 'resolved', state_note = 'Reviewed with the programme owner.',
           state_changed_by = $2, state_changed_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [disputeId, reviewer],
    );
    const resolution = await runtime.query(
      'SELECT state, state_changed_by, state_note FROM disputes WHERE id = $1',
      [disputeId],
    );
    expect(resolution.rows[0]).toMatchObject({
      state: 'resolved',
      state_changed_by: reviewer,
      state_note: 'Reviewed with the programme owner.',
    });
  });
});
