import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/app.js';
import { pool } from '../server/db.js';
import {
  PUBLIC_MONEY_SENT_FIELDS,
  PUBLIC_PROGRAMME_FIELDS,
  canControlPublication,
  canReadPublicationHistory,
  projectPublicProgramme,
} from '../server/programme-publication.js';

const origin = 'http://localhost:5173';
const organization = Keypair.random().publicKey();
const otherOrganization = Keypair.random().publicKey();
const admin = Keypair.random().publicKey();
const delegate = Keypair.random().publicKey();
const donor = Keypair.random().publicKey();

type Row = Record<string, unknown>;
type Result = { rows: Row[]; rowCount: number };
type Actor = {
  address: string;
  role: 'donor' | 'organization' | 'beneficiary' | 'admin';
  activeOrganization: string | null;
};

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const empty: Result = { rows: [], rowCount: 0 };
const rows = (list: Row[]): Result => ({ rows: list, rowCount: list.length });

let sessions: Map<string, Actor>;
let events: Row[];
let audit: Row[];
let moneySent: Row[];
let clock: number;

const programmes: Row[] = [
  {
    id: 'prog-food',
    name: 'Winter food parcels',
    organization_wallet: organization,
    organization_name: 'Example Relief Org',
  },
  {
    id: 'prog-other',
    name: 'Another programme',
    organization_wallet: otherOrganization,
    organization_name: 'Other Org',
  },
];

function normalize(sql: string) {
  return sql.replace(/\s+/g, ' ').trim();
}

function run(sql: string, values: unknown[] = []): Result {
  const text = normalize(sql);
  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) return empty;
  if (text.includes('INSERT INTO rate_limits')) return rows([{ request_count: 1 }]);
  if (text.includes('FROM sessions s')) {
    const actor = [...sessions.entries()].find(([token]) => sha256(token) === values[0])?.[1];
    if (!actor) return empty;
    return rows([
      {
        address: actor.address,
        network: 'testnet',
        role: actor.role,
        active_organization_wallet: actor.activeOrganization,
        csrf_token_hash: sha256('csrf-' + actor.address),
        expires_at: new Date(Date.now() + 60_000),
        last_seen_at: new Date(),
      },
    ]);
  }
  if (text.includes('FROM programmes p')) {
    return rows(programmes.filter((programme) => programme.id === values[0]));
  }
  if (text.includes('FROM disbursement_batch_records')) {
    expect(text).toContain("r.status = 'verified'");
    expect(text).toContain('r.voided_at IS NULL');
    return rows(moneySent);
  }
  if (text.startsWith('INSERT INTO programme_publication_events')) {
    const [, programmeId, organizationWallet, version, action, snapshot, reason, actor] = values;
    if (events.some((event) => event.programme_id === programmeId && event.version === version)) {
      throw new Error('duplicate programme version');
    }
    clock += 1000;
    const row = {
      programme_id: programmeId,
      organization_wallet: organizationWallet,
      version,
      action,
      public_snapshot_json: snapshot === null ? null : JSON.parse(String(snapshot)),
      reason,
      actor_wallet: actor,
      created_at: new Date(clock),
    };
    events.push(row);
    return rows([row]);
  }
  if (text.includes('FROM programme_publication_events')) {
    const matching = events.filter((event) => event.programme_id === values[0]);
    if (text.includes('ORDER BY version DESC LIMIT 1')) return rows(matching.slice(-1));
    return rows(matching);
  }
  if (text.startsWith('INSERT INTO audit_events')) {
    const [, action, actor, summary, metadata] = values;
    audit.push({ action, actor, summary, metadata: JSON.parse(String(metadata)) });
    return empty;
  }
  throw new Error('Unexpected query in programme publication test: ' + text.slice(0, 120));
}

function login(actor: Actor): { cookie: string; csrfToken: string } {
  const token = 'session-' + actor.address + '-' + 'x'.repeat(20);
  sessions.set(token, actor);
  return { cookie: 'aidtrace_session=' + token, csrfToken: 'csrf-' + actor.address };
}

const asOrganization = () =>
  login({ address: organization, role: 'organization', activeOrganization: organization });
const asAdmin = () => login({ address: admin, role: 'admin', activeOrganization: null });
const asDelegate = () =>
  login({ address: delegate, role: 'donor', activeOrganization: organization });
const asOtherOrganization = () =>
  login({
    address: otherOrganization,
    role: 'organization',
    activeOrganization: otherOrganization,
  });
const asDonor = () => login({ address: donor, role: 'donor', activeOrganization: null });

function publish(who: { cookie: string; csrfToken: string }, id = 'prog-food', body: Row = {}) {
  return request(app)
    .post(`/api/programmes/${id}/publish`)
    .set('Origin', origin)
    .set('Cookie', who.cookie)
    .send({ csrfToken: who.csrfToken, ...body });
}

function withdraw(
  who: { cookie: string; csrfToken: string },
  reason = 'Totals under review',
  id = 'prog-food',
) {
  return request(app)
    .post(`/api/programmes/${id}/withdraw`)
    .set('Origin', origin)
    .set('Cookie', who.cookie)
    .send({ csrfToken: who.csrfToken, reason });
}

const publicView = (id = 'prog-food') => request(app).get(`/api/public/programmes/${id}`);

beforeEach(() => {
  sessions = new Map();
  events = [];
  audit = [];
  clock = Date.parse('2026-12-01T10:00:00.000Z');
  moneySent = [
    {
      network: 'testnet',
      asset_code: 'USDC',
      asset_issuer: null,
      amount_stroops: '250000000',
      payment_count: '2',
    },
  ];
  vi.spyOn(pool, 'query').mockImplementation((async (sql: string, values?: unknown[]) =>
    run(sql, values)) as never);
  vi.spyOn(pool, 'connect').mockImplementation((async () => ({
    query: async (sql: string, values?: unknown[]) => run(sql, values),
    release: () => {},
  })) as never);
});

afterEach(() => vi.restoreAllMocks());

describe('programme publication authorization', () => {
  it('lets only admins and the organization acting as itself publish or withdraw', () => {
    const forOrg = (session: Actor | null) => canControlPublication(session, organization);
    expect(forOrg({ address: admin, role: 'admin', activeOrganization: null })).toBe(true);
    expect(
      forOrg({ address: organization, role: 'organization', activeOrganization: organization }),
    ).toBe(true);
    expect(
      forOrg({
        address: organization,
        role: 'organization',
        activeOrganization: otherOrganization,
      }),
    ).toBe(false);
    expect(forOrg({ address: delegate, role: 'donor', activeOrganization: organization })).toBe(
      false,
    );
    expect(
      forOrg({
        address: otherOrganization,
        role: 'organization',
        activeOrganization: otherOrganization,
      }),
    ).toBe(false);
    expect(forOrg(null)).toBe(false);
    expect(
      canReadPublicationHistory({ role: 'donor', activeOrganization: organization }, organization),
    ).toBe(true);
    expect(
      canReadPublicationHistory({ role: 'donor', activeOrganization: null }, organization),
    ).toBe(false);
  });

  it('rejects publish and withdraw from wallets that may not control publication', async () => {
    expect(
      (await request(app).post('/api/programmes/prog-food/publish').set('Origin', origin).send({}))
        .status,
    ).toBe(401);

    const organizationSession = asOrganization();
    const missingCsrf = await request(app)
      .post('/api/programmes/prog-food/publish')
      .set('Origin', origin)
      .set('Cookie', organizationSession.cookie)
      .send({});
    expect(missingCsrf.status).toBe(403);

    for (const session of [asDelegate(), asOtherOrganization(), asDonor()]) {
      const response = await publish(session);
      expect(response.status).toBe(403);
      expect(response.body.error).toBe(
        'Only the owning organization or an admin can change what is published.',
      );
    }
    expect((await publish(organizationSession, 'prog-missing')).status).toBe(404);
    expect(events).toHaveLength(0);
    expect(audit).toHaveLength(0);

    expect((await publish(organizationSession)).status).toBe(201);
    for (const session of [asDelegate(), asOtherOrganization(), asDonor()]) {
      expect((await withdraw(session)).status).toBe(403);
    }
    expect(events).toHaveLength(1);
    expect((await publicView()).status).toBe(200);
  });
});

describe('programme publish and withdraw', () => {
  it('publishes an allowlisted snapshot and records an audit event with actor and time', async () => {
    const response = await publish(asOrganization(), 'prog-food', { reason: 'Quarterly report' });

    expect(response.status).toBe(201);
    expect(response.body.publication).toEqual({
      version: 1,
      action: 'published',
      actor: organization,
      reason: 'Quarterly report',
      createdAt: '2026-12-01T10:00:01.000Z',
      snapshot: {
        id: 'prog-food',
        name: 'Winter food parcels',
        organizationWallet: organization,
        organizationName: 'Example Relief Org',
        moneySent: [
          { network: 'testnet', asset: 'USDC', assetIssuer: null, amount: '25', paymentCount: 2 },
        ],
        aidDelivered: null,
      },
    });
    expect(audit).toEqual([
      {
        action: 'programme_published',
        actor: organization,
        summary: 'Published programme prog-food (publication version 1).',
        metadata: {
          programmeId: 'prog-food',
          organizationWallet: organization,
          version: 1,
          reason: 'Quarterly report',
        },
      },
    ]);
  });

  it('withdraws without deleting history and hides the public view', async () => {
    const organizationSession = asOrganization();
    await publish(organizationSession);
    expect((await publicView()).status).toBe(200);

    const withdrawn = await withdraw(asAdmin(), 'Totals under review');
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.publication).toMatchObject({
      version: 2,
      action: 'withdrawn',
      actor: admin,
      reason: 'Totals under review',
      snapshot: null,
    });

    const hidden = await publicView();
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual({ error: 'Programme is not published.' });

    const history = await request(app)
      .get('/api/programmes/prog-food/publications')
      .set('Cookie', organizationSession.cookie);
    expect(history.status).toBe(200);
    expect(history.body.published).toBe(false);
    expect(
      history.body.events.map((event: Row) => [event.version, event.action, event.actor]),
    ).toEqual([
      [1, 'published', organization],
      [2, 'withdrawn', admin],
    ]);
    expect(history.body.events[0].snapshot.name).toBe('Winter food parcels');
    expect(audit.map((event) => [event.action, event.actor])).toEqual([
      ['programme_published', organization],
      ['programme_withdrawn', admin],
    ]);
  });

  it('appends each state change in order and serves the latest published version', async () => {
    const organizationSession = asOrganization();
    await publish(organizationSession);
    await withdraw(organizationSession);
    moneySent = [{ ...moneySent[0], amount_stroops: '400000000', payment_count: 3 }];
    const republished = await publish(organizationSession, 'prog-food', {
      reason: 'Corrected totals',
    });
    expect(republished.status).toBe(201);
    expect(republished.body.publication.version).toBe(3);

    // Payments recorded after publishing stay private until the next publish.
    moneySent = [{ ...moneySent[0], amount_stroops: '900000000', payment_count: 9 }];
    const view = await publicView();
    expect(view.status).toBe(200);
    expect(view.body.programme).toMatchObject({
      publicationVersion: 3,
      publishedAt: '2026-12-01T10:00:03.000Z',
      moneySent: [{ amount: '40', paymentCount: 3 }],
    });

    expect(events.map((event) => [event.version, event.action])).toEqual([
      [1, 'published'],
      [2, 'withdrawn'],
      [3, 'published'],
    ]);
    expect(audit).toHaveLength(3);
  });

  it('requires a withdrawal reason and a current publication to withdraw', async () => {
    const organizationSession = asOrganization();
    const notPublished = await withdraw(organizationSession);
    expect(notPublished.status).toBe(409);
    expect(notPublished.body.error).toBe('Programme is not currently published.');

    await publish(organizationSession);
    const noReason = await withdraw(organizationSession, ' ok ');
    expect(noReason.status).toBe(400);
    expect(events).toHaveLength(1);
    expect(audit).toHaveLength(1);
  });

  it('keeps publication history private to the organization and admins', async () => {
    await publish(asOrganization());
    expect((await request(app).get('/api/programmes/prog-food/publications')).status).toBe(401);
    const donorView = await request(app)
      .get('/api/programmes/prog-food/publications')
      .set('Cookie', asDonor().cookie);
    expect(donorView.status).toBe(403);
    const delegateView = await request(app)
      .get('/api/programmes/prog-food/publications')
      .set('Cookie', asDelegate().cookie);
    expect(delegateView.status).toBe(200);
    expect(delegateView.body.published).toBe(true);
  });
});

describe('public programme visibility', () => {
  it('returns 404 for a programme that was never published', async () => {
    const response = await publicView('prog-other');
    expect(response.status).toBe(404);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('returns only allowlisted fields and keeps money sent apart from aid delivered', async () => {
    await publish(asOrganization());
    // A stored snapshot carrying extra fields must not leak them.
    const stored = events[0]!.public_snapshot_json as Row;
    stored.recipientWallet = Keypair.random().publicKey();
    stored.evidenceFiles = ['evidence/receipt.pdf'];
    (stored.moneySent as Row[])[0]!.txHash = 'f'.repeat(64);

    const response = await publicView();
    expect(response.status).toBe(200);
    expect(Object.keys(response.body)).toEqual(['programme']);
    expect(Object.keys(response.body.programme).sort()).toEqual(
      [...PUBLIC_PROGRAMME_FIELDS].sort(),
    );
    expect(Object.keys(response.body.programme.moneySent[0]).sort()).toEqual(
      [...PUBLIC_MONEY_SENT_FIELDS].sort(),
    );
    const serialized = JSON.stringify(response.body);
    for (const hidden of ['recipientWallet', 'evidence', 'txHash', 'actor', 'reason']) {
      expect(serialized).not.toContain(hidden);
    }
    expect(response.body.programme.moneySent[0]).toEqual({
      network: 'testnet',
      asset: 'USDC',
      assetIssuer: null,
      amount: '25',
      paymentCount: 2,
    });
    expect(response.body.programme.aidDelivered).toBeNull();
  });

  it('refuses to serve a malformed snapshot', () => {
    expect(projectPublicProgramme(null, 1, '2026-12-01T10:00:00.000Z')).toBeNull();
    expect(
      projectPublicProgramme(
        {
          id: 'p',
          name: 'n',
          organizationWallet: organization,
          organizationName: 'o',
          moneySent: [{ amount: 5 }],
        },
        1,
        '2026-12-01T10:00:00.000Z',
      ),
    ).toBeNull();
  });
});

describe('programme publication schema', () => {
  const migration = readFileSync(
    new URL('../migrations/028_programme_publications.sql', import.meta.url),
    'utf8',
  );

  it('keeps publication events append-only for the runtime role', () => {
    expect(migration).toMatch(/BEFORE UPDATE OR DELETE ON programme_publication_events/);
    expect(migration).toMatch(
      /GRANT SELECT, INSERT ON TABLE programme_publication_events TO aidtrace_runtime;/,
    );
    expect(migration).not.toMatch(/GRANT[^;]*(UPDATE|DELETE)[^;]*programme_publication_events/);
    expect(migration).toMatch(/UNIQUE \(programme_id, version\)/);
  });
});
