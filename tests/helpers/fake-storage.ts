import { vi } from 'vitest';
import { pool } from '../../server/db.js';

// Deterministic in-memory stand-in for the PostgreSQL pool. It understands only the statements
// the donor-to-public-report journey issues, and throws on anything else so a new query cannot
// silently reach a real database.
type Row = Record<string, unknown>;
type Result = { rows: Row[]; rowCount: number };

export type FakeStorageAuditEvent = {
  action: string;
  actor: string | null;
  recordId: string | null;
  summary?: string;
  metadata?: Record<string, unknown>;
};

export type FakeStorage = {
  statements: string[];
  audit: { action: string; actor: string | null; recordId: string | null }[];
  auditDetails: FakeStorageAuditEvent[];
  records: Row[];
  paymentImports: Map<string, Row>;
  setRole(wallet: string, role: string): void;
  restore(): void;
};

const empty: Result = { rows: [], rowCount: 0 };
const one = (row: Row): Result => ({ rows: [row], rowCount: 1 });

export function installFakeStorage(): FakeStorage {
  const roles = new Map<string, string>();
  const challenges = new Map<string, Row>();
  const sessions = new Map<string, Row>();
  const organizations = new Map<string, string>();
  const records: Row[] = [];
  const verifications: Row[] = [];
  const statements: string[] = [];
  const audit: FakeStorage['audit'] = [];
  const auditDetails: FakeStorageAuditEvent[] = [];
  const paymentImports = new Map<string, Row>();

  const latestVerification = (recordId: unknown) =>
    verifications.filter((v) => v.aid_record_id === recordId).at(-1);

  function recordRow(record: Row): Row {
    const v = latestVerification(record.id);
    return {
      ...record,
      organization_name: organizations.get(record.organization_wallet as string),
      verification_status: v?.status ?? null,
      verification_checked_at: v?.checked_at ?? null,
      verification_differences: v?.differences ?? null,
      verification_reason: v?.reason ?? null,
      verification_ledger: v?.ledger ?? null,
      verification_transaction_created_at: v?.transaction_created_at ?? null,
      verification_source_account: v?.source_account ?? null,
      verification_destination: v?.destination ?? null,
      verification_amount_stroops: v?.amount_stroops ?? null,
      verification_asset_code: v?.asset_code ?? null,
      verification_asset_issuer: v?.asset_issuer ?? null,
      verification_memo: v?.memo ?? null,
      verification_memo_type: v?.memo_type ?? null,
      verification_network: v?.network ?? null,
      verification_reference: v?.reference ?? null,
      verification_link:
        v?.ledger == null
          ? null
          : 'https://stellar.expert/explorer/testnet/tx/' + String(record.tx_hash),
    };
  }

  function run(sql: string, values: unknown[] = []): Result {
    const text = sql.replace(/\s+/g, ' ').trim();
    statements.push(text);
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text) || text.includes('pg_advisory_xact_lock'))
      return empty;
    if (text.includes('INSERT INTO rate_limits')) return one({ request_count: 1 });
    if (text.startsWith('INSERT INTO users')) return empty;
    if (text.startsWith('INSERT INTO challenges')) {
      const [id, nonce, wallet, network, message, expires] = values;
      challenges.set(id as string, {
        challenge_id: id,
        nonce,
        wallet_address: wallet,
        network,
        signed_message: message,
        expires_at: expires,
        used_at: null,
      });
      return empty;
    }
    if (text.startsWith('SELECT wallet_address, network, signed_message')) {
      const c = challenges.get(values[0] as string);
      return c ? one(c) : empty;
    }
    if (text.startsWith('UPDATE challenges SET used_at')) {
      const c = challenges.get(values[0] as string);
      if (!c || c.used_at) return empty;
      c.used_at = new Date();
      return one({ challenge_id: c.challenge_id });
    }
    if (text.startsWith('SELECT role FROM wallet_roles')) {
      const role = roles.get(values[0] as string);
      return role ? one({ role }) : empty;
    }
    if (text.startsWith('INSERT INTO sessions')) {
      const [hash, wallet, network, csrf, expires] = values;
      sessions.set(hash as string, {
        wallet_address: wallet,
        network,
        csrf_token_hash: csrf,
        expires_at: expires,
        last_seen_at: null,
      });
      return empty;
    }
    if (text.includes('FROM sessions s LEFT JOIN wallet_roles')) {
      const s = sessions.get(values[0] as string);
      if (!s || (s.expires_at as Date).getTime() <= Date.now()) return empty;
      return one({
        address: s.wallet_address,
        network: s.network,
        role: roles.get(s.wallet_address as string) ?? null,
        active_organization_wallet:
          roles.get(s.wallet_address as string) === 'organization' ? s.wallet_address : null,
        csrf_token_hash: s.csrf_token_hash,
        expires_at: s.expires_at,
        last_seen_at: new Date(),
      });
    }
    if (text.startsWith('INSERT INTO audit_events')) {
      const action = text.includes("'wallet_authenticated'") ? 'wallet_authenticated' : values[1];
      const entry =
        action === 'wallet_authenticated'
          ? { action, actor: values[1] as string, recordId: null }
          : {
              action: action as string,
              actor: values[2] as string | null,
              recordId: values[4] as string | null,
              summary: values[5] as string,
              metadata: JSON.parse(String(values[6] ?? '{}')) as Record<string, unknown>,
            };
      audit.push({ action: entry.action, actor: entry.actor, recordId: entry.recordId });
      auditDetails.push(entry);
      return empty;
    }
    if (text.startsWith('INSERT INTO organizations')) {
      organizations.set(values[0] as string, values[1] as string);
      return empty;
    }
    if (text.startsWith('INSERT INTO aid_records')) {
      const [
        id,
        org,
        name,
        wallet,
        purpose,
        stroops,
        code,
        issuer,
        network,
        tx,
        date,
        note,
        consent,
        status,
        by,
      ] = values;
      records.push({
        id,
        organization_wallet: org,
        recipient_name: name,
        recipient_wallet: wallet,
        purpose,
        amount_stroops: stroops,
        asset_code: code,
        asset_issuer: issuer,
        network,
        tx_hash: tx,
        disbursement_date: date,
        note,
        recipient_consent: consent,
        status,
        created_by: by,
        created_at: new Date(Date.UTC(2026, 11, 1, 10, 0, records.length)),
        updated_at: null,
        void_reason: null,
        voided_at: null,
        version: 1,
      });
      return empty;
    }
    if (
      text.startsWith(
        'SELECT network, tx_hash FROM aid_records WHERE organization_wallet = $1 AND tx_hash = ANY($2::text[])',
      )
    ) {
      const organization = values[0] as string;
      const hashes = new Set((values[1] as string[] | undefined) ?? []);
      const rows = records
        .filter(
          (record) =>
            record.organization_wallet === organization &&
            typeof record.tx_hash === 'string' &&
            hashes.has(record.tx_hash),
        )
        .map((record) => ({ network: record.network, tx_hash: record.tx_hash }));
      return { rows, rowCount: rows.length };
    }
    if (
      text.startsWith(
        'SELECT id, organization_wallet, idempotency_key, request_hash, row_count,',
      ) &&
      text.includes('FROM payment_imports WHERE organization_wallet = $1 AND idempotency_key = $2')
    ) {
      const importRow = paymentImports.get(String(values[0]) + '|' + String(values[1]));
      return importRow ? one(importRow) : empty;
    }
    if (text.startsWith('INSERT INTO payment_imports')) {
      const [id, organization, key, hash, rowCount, recordIds, result, createdBy, createdAt] =
        values;
      paymentImports.set(String(organization) + '|' + String(key), {
        id,
        organization_wallet: organization,
        idempotency_key: key,
        request_hash: hash,
        row_count: rowCount,
        record_ids_json: JSON.parse(String(recordIds)) as string[],
        result_json: JSON.parse(String(result)) as Record<string, unknown>,
        created_by: createdBy,
        created_at: createdAt,
      });
      return empty;
    }
    if (text.startsWith('INSERT INTO verification_results')) {
      const v = values;
      verifications.push({
        id: v[0],
        aid_record_id: v[1],
        status: v[2],
        differences: JSON.parse(v[3] as string),
        reason: v[4],
        ledger: v[5],
        transaction_created_at: v[6],
        source_account: v[7],
        destination: v[8],
        amount_stroops: v[9],
        asset_code: v[10],
        asset_issuer: v[11],
        memo: v[12],
        memo_type: v[13],
        network: v[14],
        reference: v[15],
        checked_at: new Date(),
        cache_ok: v[2] === 'verified' || v[2] === 'mismatch',
      });
      return empty;
    }
    if (text.startsWith('UPDATE aid_records SET status')) {
      const record = records.find((r) => r.id === values[0]);
      if (record) record.status = values[1];
      return empty;
    }
    if (text.startsWith('SELECT 1 FROM verification_results')) {
      const v = latestVerification(values[0]);
      return v?.cache_ok ? one({ '?column?': 1 }) : empty;
    }
    if (
      text.includes('FROM aid_records r JOIN organizations o') &&
      text.includes('WHERE r.id = $1')
    ) {
      const record = records.find((r) => r.id === values[0]);
      return record ? one(recordRow(record)) : empty;
    }
    if (text.includes('GROUP BY r.status')) {
      const totals = new Map<string, bigint>();
      for (const r of records) {
        const key = r.status + '|' + r.asset_code;
        totals.set(key, (totals.get(key) ?? 0n) + BigInt(r.amount_stroops as string));
      }
      const rows = [...totals].map(([key, sum]) => {
        const [status, asset_code] = key.split('|');
        return { status, asset_code, amount_stroops: sum.toString() };
      });
      return { rows, rowCount: rows.length };
    }
    if (text.includes('COUNT(*)')) return one({ total: records.length });
    if (text.includes('SELECT ARRAY(')) {
      return one({
        organizations: [...new Set(records.map((r) => r.organization_wallet))],
        assets: [...new Set(records.map((r) => r.asset_code))],
      });
    }
    if (
      text.includes('FROM aid_records r JOIN organizations o') &&
      text.includes('ORDER BY r.created_at')
    ) {
      const wallet = text.includes('r.recipient_wallet = $1') ? values[0] : undefined;
      const rows = [...records]
        .filter((r) => wallet === undefined || r.recipient_wallet === wallet)
        .reverse()
        .map(recordRow);
      return { rows, rowCount: rows.length };
    }
    throw new Error('Fake storage does not support statement: ' + text.slice(0, 120));
  }

  const query = vi
    .spyOn(pool, 'query')
    .mockImplementation((async (sql: string, values?: unknown[]) => run(sql, values)) as never);
  const client = {
    query: async (sql: string, values?: unknown[]) => run(sql, values),
    release: () => {},
  };
  const connect = vi.spyOn(pool, 'connect').mockImplementation((async () => client) as never);

  return {
    statements,
    audit,
    auditDetails,
    records,
    paymentImports,
    setRole: (wallet, role) => void roles.set(wallet, role),
    restore: () => {
      query.mockRestore();
      connect.mockRestore();
    },
  };
}
