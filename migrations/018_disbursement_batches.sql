ALTER TABLE aid_records
  ADD CONSTRAINT aid_records_id_organization_network_unique
  UNIQUE (id, organization_wallet, network);

CREATE TABLE programmes (
  id TEXT PRIMARY KEY,
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address),
  name TEXT NOT NULL CHECK (BTRIM(name) <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, organization_wallet)
);

CREATE INDEX programmes_organization_idx
  ON programmes (organization_wallet, id);

CREATE TABLE disbursement_batches (
  id TEXT PRIMARY KEY,
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address),
  programme_id TEXT NOT NULL,
  reference TEXT NOT NULL CHECK (BTRIM(reference) <> ''),
  batch_date DATE NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  state TEXT NOT NULL DEFAULT 'draft'
    CHECK (state IN ('draft', 'open', 'reconciled', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, organization_wallet, network),
  UNIQUE (organization_wallet, programme_id, reference),
  FOREIGN KEY (programme_id, organization_wallet)
    REFERENCES programmes (id, organization_wallet)
);

CREATE INDEX disbursement_batches_organization_date_idx
  ON disbursement_batches (organization_wallet, batch_date DESC, id DESC);

CREATE TABLE disbursement_batch_records (
  batch_id TEXT NOT NULL,
  aid_record_id TEXT NOT NULL UNIQUE,
  organization_wallet TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (batch_id, aid_record_id),
  FOREIGN KEY (batch_id, organization_wallet, network)
    REFERENCES disbursement_batches (id, organization_wallet, network)
    ON DELETE CASCADE,
  FOREIGN KEY (aid_record_id, organization_wallet, network)
    REFERENCES aid_records (id, organization_wallet, network)
    ON DELETE RESTRICT
);

CREATE VIEW disbursement_batch_totals AS
SELECT
  batch.id AS batch_id,
  batch.organization_wallet,
  batch.programme_id,
  batch.network,
  linked_record.asset_code,
  linked_record.asset_issuer,
  COUNT(*) AS record_count,
  SUM(linked_record.amount_stroops) AS total_amount_stroops
FROM disbursement_batch_records AS link
JOIN disbursement_batches AS batch
  ON batch.id = link.batch_id
 AND batch.organization_wallet = link.organization_wallet
 AND batch.network = link.network
JOIN aid_records AS linked_record
  ON linked_record.id = link.aid_record_id
 AND linked_record.organization_wallet = link.organization_wallet
 AND linked_record.network = link.network
GROUP BY
  batch.id,
  batch.organization_wallet,
  batch.programme_id,
  batch.network,
  linked_record.asset_code,
  linked_record.asset_issuer;
