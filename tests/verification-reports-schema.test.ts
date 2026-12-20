import { randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../scripts/migrate.js';

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration('verification reports schema', () => {
  const schema = 'aidtrace_verification_reports_test_' + randomBytes(6).toString('hex');
  const organization = Keypair.random().publicKey();
  const reviewer = Keypair.random().publicKey();
  const otherReviewer = Keypair.random().publicKey();
  let owner: Pool;
  let runtime: Pool;
  let maintenance: Pool;
  let counter = 0;

  function nextId(prefix: string): string {
    counter += 1;
    return `${prefix}-${schema.slice(-6)}-${counter}`;
  }

  async function insertUser(wallet: string): Promise<void> {
    await owner.query(
      'INSERT INTO users (wallet_address) VALUES ($1) ON CONFLICT (wallet_address) DO NOTHING',
      [wallet],
    );
  }

  async function insertOrganization(wallet: string): Promise<void> {
    await insertUser(wallet);
    await owner.query(
      `INSERT INTO organizations (wallet_address, display_name, normalized_name)
       VALUES ($1, 'Relief Org', 'relief org')
       ON CONFLICT (wallet_address) DO NOTHING`,
      [wallet],
    );
  }

  async function insertProgramme(id: string, wallet: string): Promise<void> {
    await insertOrganization(wallet);
    await owner.query(
      `INSERT INTO programmes (id, organization_wallet, name)
       VALUES ($1, $2, 'Food parcels')
       ON CONFLICT (id) DO NOTHING`,
      [id, wallet],
    );
  }

  async function insertActiveAssignment(
    assignmentId: string,
    programmeId: string,
    reviewerWallet: string,
  ): Promise<void> {
    await insertProgramme(programmeId, organization);
    await insertUser(reviewerWallet);
    await owner.query(
      `INSERT INTO auditor_assignments (
         id, programme_id, organization_wallet, reviewer_wallet, requested_by
       ) VALUES ($1, $2, $3, $4, $3)
       ON CONFLICT (id) DO NOTHING`,
      [assignmentId, programmeId, organization, reviewerWallet],
    );
    await owner.query(
      `INSERT INTO auditor_assignment_versions (
         assignment_id, version, state, changed_by
       ) VALUES ($1, 1, 'requested', $2), ($1, 2, 'active', $2)
       ON CONFLICT (assignment_id, version) DO NOTHING`,
      [assignmentId, reviewerWallet],
    );
  }

  async function insertReport(overrides: Record<string, unknown> = {}): Promise<string> {
    const assignmentId = nextId('asg');
    const programmeId = nextId('prog');
    await insertProgramme(programmeId, organization);
    await insertActiveAssignment(assignmentId, programmeId, reviewer);
    const values = {
      id: nextId('rep'),
      assignment_id: assignmentId,
      programme_id: programmeId,
      organization_wallet: organization,
      reviewer_wallet: reviewer,
      submitted_by: reviewer,
      ...overrides,
    };
    const columns = Object.keys(values);
    await owner.query(
      `INSERT INTO verification_reports (${columns.join(', ')})
       VALUES (${columns.map((_, index) => '$' + (index + 1)).join(', ')})`,
      Object.values(values),
    );
    await owner.query(
      `INSERT INTO verification_report_versions (
         report_id, version, state, changed_by
       ) VALUES ($1, 1, 'submitted', $2)`,
      [values.id, reviewer],
    );
    return values.id as string;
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
      max: 1,
    });
    await runMigrations(owner);
    await insertOrganization(organization);
    await insertProgramme(nextId('prog'), organization);
  });

  afterAll(async () => {
    await runtime?.end();
    await owner?.end();
    await maintenance?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await maintenance?.end();
  });

  it('records the migration', async () => {
    const result = await owner.query(
      "SELECT 1 FROM schema_migrations WHERE version = '026_verification_reports'",
    );
    expect(result.rowCount).toBe(1);
  });

  describe('references', () => {
    it('stores a report that references an active assignment and a programme', async () => {
      const assignmentId = nextId('asg');
      const programmeId = nextId('prog');
      await insertActiveAssignment(assignmentId, programmeId, reviewer);
      const id = nextId('rep');
      await owner.query(
        `INSERT INTO verification_reports (
           id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by
         ) VALUES ($1, $2, $3, $4, $5, $5)`,
        [id, assignmentId, programmeId, organization, reviewer],
      );
      await owner.query(
        'INSERT INTO verification_report_versions (report_id, version, state, changed_by) VALUES ($1, 1, $2, $3)',
        [id, 'submitted', reviewer],
      );
      const { rows } = await owner.query('SELECT * FROM verification_reports WHERE id = $1', [id]);
      expect(rows[0]).toMatchObject({
        assignment_id: assignmentId,
        programme_id: programmeId,
        organization_wallet: organization,
        reviewer_wallet: reviewer,
        submitted_by: reviewer,
      });
    });

    it('rejects a programme that does not exist', async () => {
      const assignmentId = nextId('asg');
      const programmeId = nextId('prog');
      await insertActiveAssignment(assignmentId, programmeId, reviewer);
      await expect(
        owner.query(
          `INSERT INTO verification_reports (
             id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by
           ) VALUES ($1, $2, 'prog-missing', $3, $4, $4)`,
          [nextId('rep'), assignmentId, organization, reviewer],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('rejects a reviewer that does not exist', async () => {
      const assignmentId = nextId('asg');
      const programmeId = nextId('prog');
      await insertActiveAssignment(assignmentId, programmeId, reviewer);
      await expect(
        owner.query(
          `INSERT INTO verification_reports (
             id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by
           ) VALUES ($1, $2, $3, $4, $5, $5)`,
          [nextId('rep'), assignmentId, programmeId, organization, Keypair.random().publicKey()],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('requires every reference', async () => {
      const assignmentId = nextId('asg');
      const programmeId = nextId('prog');
      await insertActiveAssignment(assignmentId, programmeId, reviewer);
      await expect(
        owner.query(
          `INSERT INTO verification_reports (
             id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by
           ) VALUES ($1, $2, $3, $4, NULL, NULL)`,
          [nextId('rep'), assignmentId, programmeId, organization],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('rejects a reviewer that is the organization itself', async () => {
      const assignmentId = nextId('asg');
      const programmeId = nextId('prog');
      await insertActiveAssignment(assignmentId, programmeId, reviewer);
      await expect(
        owner.query(
          `INSERT INTO verification_reports (
             id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by
           ) VALUES ($1, $2, $3, $4, $4, $4)`,
          [nextId('rep'), assignmentId, programmeId, organization],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('rejects an assignment that is not active for this reviewer and programme', async () => {
      const assignmentId = nextId('asg');
      const programmeId = nextId('prog');
      await insertActiveAssignment(assignmentId, programmeId, reviewer);
      const otherProgrammeId = nextId('prog');
      await expect(
        owner.query(
          `INSERT INTO verification_reports (
             id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by
           ) VALUES ($1, $2, $3, $4, $5, $5)`,
          [nextId('rep'), assignmentId, otherProgrammeId, organization, reviewer],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('rejects an assignment that is declined instead of active', async () => {
      const assignmentId = nextId('asg');
      const programmeId = nextId('prog');
      await insertProgramme(programmeId, organization);
      await owner.query(
        `INSERT INTO auditor_assignments (
           id, programme_id, organization_wallet, reviewer_wallet, requested_by
         ) VALUES ($1, $2, $3, $4, $3)`,
        [assignmentId, programmeId, organization, reviewer],
      );
      await owner.query(
        `INSERT INTO auditor_assignment_versions (
           assignment_id, version, state, changed_by
         ) VALUES ($1, 1, 'requested', $2), ($1, 2, 'declined', $2)`,
        [assignmentId, reviewer],
      );
      await expect(
        owner.query(
          `INSERT INTO verification_reports (
             id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by
           ) VALUES ($1, $2, $3, $4, $5, $5)`,
          [nextId('rep'), assignmentId, programmeId, organization, reviewer],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  describe('state', () => {
    it.each(['under-review', 'accepted', 'rejected'] as const)(
      'accepts the %s report state as a correction',
      async (state) => {
        const reportId = await insertReport();
        await owner.query(
          `INSERT INTO verification_report_versions (
             report_id, version, state, changed_by
           ) VALUES ($1, 2, $2, $3)`,
          [reportId, state, reviewer],
        );
        const { rows } = await owner.query(
          'SELECT state FROM verification_report_versions WHERE report_id = $1 AND version = 2',
          [reportId],
        );
        expect(rows[0].state).toBe(state);
      },
    );

    it.each([
      ['a fraudulent state', 'fraudulent'],
      ['a fraud state', 'fraud'],
    ])('rejects %s', async (_name, state) => {
      const reportId = await insertReport();
      await expect(
        owner.query(
          `INSERT INTO verification_report_versions (
             report_id, version, state, changed_by
           ) VALUES ($1, 2, $2, $3)`,
          [reportId, state, reviewer],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  describe('versions', () => {
    it('starts every report with version 1 submitted', async () => {
      const reportId = await insertReport();
      const { rows } = await owner.query(
        'SELECT state FROM verification_report_versions WHERE report_id = $1 AND version = 1',
        [reportId],
      );
      expect(rows[0].state).toBe('submitted');
    });

    it('appends a new version for a correction and preserves earlier versions', async () => {
      const reportId = await insertReport();
      await owner.query(
        `INSERT INTO verification_report_versions (
           report_id, version, state, changed_by, note
         ) VALUES ($1, 2, 'under-review', $2, 'Rechecked the receipt.')`,
        [reportId, reviewer],
      );
      const { rows } = await owner.query(
        'SELECT version, state FROM verification_report_versions WHERE report_id = $1 ORDER BY version',
        [reportId],
      );
      expect(rows).toEqual([
        { version: 1, state: 'submitted' },
        { version: 2, state: 'under-review' },
      ]);
    });

    it('does not allow version 1 to be anything other than submitted', async () => {
      const reportId = await insertReport();
      await expect(
        owner.query(
          `UPDATE verification_report_versions
           SET state = 'accepted'
           WHERE report_id = $1 AND version = 1`,
          [reportId],
        ),
      ).rejects.toMatchObject({ code: '23001' });
    });

    it('does not let a report version be deleted or rewritten', async () => {
      const reportId = await insertReport();
      await owner.query(
        `INSERT INTO verification_report_versions (
           report_id, version, state, changed_by
         ) VALUES ($1, 2, 'accepted', $2)`,
        [reportId, reviewer],
      );
      await expect(
        owner.query('DELETE FROM verification_report_versions WHERE report_id = $1', [reportId]),
      ).rejects.toMatchObject({ code: '23001' });
      await expect(
        owner.query(
          `UPDATE verification_report_versions
           SET state = 'rejected'
           WHERE report_id = $1 AND version = 1`,
          [reportId],
        ),
      ).rejects.toMatchObject({ code: '23001' });
      const { rowCount } = await owner.query(
        'SELECT 1 FROM verification_report_versions WHERE report_id = $1',
        [reportId],
      );
      expect(rowCount).toBe(2);
    });

    it('does not let the report identity be rewritten after creation', async () => {
      const reportId = await insertReport();
      await expect(
        owner.query('UPDATE verification_reports SET reviewer_wallet = $2 WHERE id = $1', [
          reportId,
          otherReviewer,
        ]),
      ).rejects.toMatchObject({ code: '23001' });
    });
  });

  describe('application role', () => {
    it('can submit a report and read it back', async () => {
      const assignmentId = nextId('asg');
      const programmeId = nextId('prog');
      await insertActiveAssignment(assignmentId, programmeId, reviewer);
      const id = nextId('rep');
      await runtime.query(
        `INSERT INTO verification_reports (
           id, assignment_id, programme_id, organization_wallet, reviewer_wallet, submitted_by
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, assignmentId, programmeId, organization, reviewer, reviewer],
      );
      await runtime.query(
        `INSERT INTO verification_report_versions (
           report_id, version, state, changed_by
         ) VALUES ($1, 1, 'submitted', $2)`,
        [id, reviewer],
      );
      const { rows } = await runtime.query(
        'SELECT state FROM verification_report_versions WHERE report_id = $1 AND version = 1',
        [id],
      );
      expect(rows[0].state).toBe('submitted');
    });

    it('cannot delete a report version or rewrite the report identity', async () => {
      const reportId = await insertReport();
      await expect(
        runtime.query('DELETE FROM verification_report_versions WHERE report_id = $1', [reportId]),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        runtime.query('UPDATE verification_reports SET submitted_by = $2 WHERE id = $1', [
          reportId,
          otherReviewer,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });
});
