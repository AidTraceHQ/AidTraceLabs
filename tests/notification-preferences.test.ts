import { describe, expect, it, vi } from 'vitest';
import {
  buildPreferenceMap,
  DEFAULT_NOTIFICATION_PREFERENCES,
  getNotificationPreferences,
  InvalidNotificationCategoryError,
  NOTIFICATION_CATEGORIES,
  updateNotificationPreferences,
  validatePreferenceUpdates,
} from '../server/notification-preferences.js';

describe('notification-preferences', () => {
  it('exposes explicit defaults for all documented categories', () => {
    expect(NOTIFICATION_CATEGORIES).toEqual([
      'verification',
      'records',
      'disputes',
      'membership',
    ]);
    expect(DEFAULT_NOTIFICATION_PREFERENCES).toEqual({
      verification: true,
      records: true,
      disputes: true,
      membership: true,
    });
  });

  it('merges stored overrides onto defaults without mutating defaults', () => {
    const merged = buildPreferenceMap([
      { category: 'records', enabled: false },
      { category: 'unknown', enabled: false },
    ]);

    expect(merged).toEqual({
      verification: true,
      records: false,
      disputes: true,
      membership: true,
    });
    expect(DEFAULT_NOTIFICATION_PREFERENCES.records).toBe(true);
  });

  it('validates updates and rejects unknown categories or non-boolean values', () => {
    expect(validatePreferenceUpdates({ disputes: false, verification: true })).toEqual({
      disputes: false,
      verification: true,
    });

    expect(() => validatePreferenceUpdates({ email: false })).toThrow(
      InvalidNotificationCategoryError,
    );
    expect(() => validatePreferenceUpdates({ records: 'false' })).toThrow(TypeError);
  });

  it('scopes reads strictly to (organizationWallet, memberWallet)', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [{ category: 'membership', enabled: false }],
    });

    const result = await getNotificationPreferences({ query }, 'GORG1', 'GMEMBER1');

    expect(query).toHaveBeenCalledWith(expect.stringContaining('organization_wallet = $1'), [
      'GORG1',
      'GMEMBER1',
    ]);
    expect(result).toEqual({
      organizationWallet: 'GORG1',
      memberWallet: 'GMEMBER1',
      categories: {
        verification: true,
        records: true,
        disputes: true,
        membership: false,
      },
    });
  });

  it('rejects invalid updates before issuing any database writes', async () => {
    const query = vi.fn();
    await expect(
      updateNotificationPreferences({ query }, 'GORG1', 'GMEMBER1', { bogus: true }),
    ).rejects.toThrow(InvalidNotificationCategoryError);
    expect(query).not.toHaveBeenCalled();
  });

  it('upserts valid preferences scoped to the authorized organization without touching history', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ category: 'disputes', enabled: false }] });

    const result = await updateNotificationPreferences({ query }, 'GORG1', 'GMEMBER1', {
      disputes: false,
    });

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]?.[0]).toContain('INSERT INTO notification_preferences');
    expect(query.mock.calls[0]?.[1]).toEqual(['GORG1', 'GMEMBER1', 'disputes', false]);
    expect(result.categories.disputes).toBe(false);
  });
});
