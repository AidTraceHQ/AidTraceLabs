import type { Pool, PoolClient } from 'pg';

export const NOTIFICATION_CATEGORIES = [
  'verification',
  'records',
  'disputes',
  'membership',
] as const;

export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export type NotificationPreferenceMap = Record<NotificationCategory, boolean>;

export const DEFAULT_NOTIFICATION_PREFERENCES: Readonly<NotificationPreferenceMap> = Object.freeze({
  verification: true,
  records: true,
  disputes: true,
  membership: true,
});

const CATEGORY_SET = new Set<string>(NOTIFICATION_CATEGORIES);

export class InvalidNotificationCategoryError extends Error {
  readonly category: string;

  constructor(category: string) {
    super(
      `Invalid notification category "${category}". Allowed categories: ${NOTIFICATION_CATEGORIES.join(', ')}`,
    );
    this.name = 'InvalidNotificationCategoryError';
    this.category = category;
  }
}

export function isNotificationCategory(value: string): value is NotificationCategory {
  return CATEGORY_SET.has(value);
}

/**
 * Validates a partial category preference patch object.
 * Throws `InvalidNotificationCategoryError` for unknown categories and
 * `TypeError` for non-boolean values.
 */
export function validatePreferenceUpdates(
  updates: Record<string, unknown>,
): Partial<NotificationPreferenceMap> {
  const validated: Partial<NotificationPreferenceMap> = {};

  for (const [key, value] of Object.entries(updates)) {
    if (!isNotificationCategory(key)) {
      throw new InvalidNotificationCategoryError(key);
    }
    if (typeof value !== 'boolean') {
      throw new TypeError(`Preference value for category "${key}" must be a boolean`);
    }
    validated[key] = value;
  }

  return validated;
}

/**
 * Merges stored category rows onto explicit defaults so callers always receive
 * every documented category.
 */
export function buildPreferenceMap(
  rows: ReadonlyArray<{ category: string; enabled: boolean }>,
): NotificationPreferenceMap {
  const result: NotificationPreferenceMap = { ...DEFAULT_NOTIFICATION_PREFERENCES };
  for (const row of rows) {
    if (isNotificationCategory(row.category)) {
      result[row.category] = row.enabled;
    }
  }
  return result;
}

type Queryable = Pick<Pool | PoolClient, 'query'>;

export interface NotificationPreferencesResult {
  organizationWallet: string;
  memberWallet: string;
  categories: NotificationPreferenceMap;
}

/**
 * Reads in-app notification category preferences strictly scoped to
 * `(organizationWallet, memberWallet)`. Returns explicit defaults for any
 * category without a stored override.
 */
export async function getNotificationPreferences(
  db: Queryable,
  organizationWallet: string,
  memberWallet: string,
): Promise<NotificationPreferencesResult> {
  const { rows } = await db.query<{ category: string; enabled: boolean }>(
    `SELECT category, enabled
       FROM notification_preferences
      WHERE organization_wallet = $1
        AND member_wallet = $2`,
    [organizationWallet, memberWallet],
  );

  return {
    organizationWallet,
    memberWallet,
    categories: buildPreferenceMap(rows),
  };
}

/**
 * Updates one or more documented notification categories strictly scoped to
 * `(organizationWallet, memberWallet)`. Never modifies notifications or
 * append-only `audit_events` history.
 */
export async function updateNotificationPreferences(
  db: Queryable,
  organizationWallet: string,
  memberWallet: string,
  updates: Record<string, unknown>,
): Promise<NotificationPreferencesResult> {
  const validated = validatePreferenceUpdates(updates);
  const entries = Object.entries(validated) as Array<[NotificationCategory, boolean]>;

  for (const [category, enabled] of entries) {
    await db.query(
      `INSERT INTO notification_preferences (organization_wallet, member_wallet, category, enabled, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (organization_wallet, member_wallet, category)
       DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = NOW()`,
      [organizationWallet, memberWallet, category, enabled],
    );
  }

  return getNotificationPreferences(db, organizationWallet, memberWallet);
}
