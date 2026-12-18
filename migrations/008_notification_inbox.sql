-- Durable per-member notification inbox scoped to an organization (issue #346).
-- Each row is owned by both a tenant (organization_wallet) and a recipient member
-- (recipient_wallet). All reads and writes must include both columns in the WHERE
-- clause so that no member can observe or mutate another tenant's notifications.

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  organization_wallet TEXT NOT NULL REFERENCES organizations(wallet_address),
  recipient_wallet TEXT NOT NULL REFERENCES users(wallet_address),
  type TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Primary list query: member inbox ordered newest-first with cursor support.
CREATE INDEX notifications_recipient_created_idx
  ON notifications (organization_wallet, recipient_wallet, created_at DESC, id DESC);

-- Unread count query used by the inbox summary endpoint.
CREATE INDEX notifications_unread_idx
  ON notifications (organization_wallet, recipient_wallet, read_at)
  WHERE read_at IS NULL;
