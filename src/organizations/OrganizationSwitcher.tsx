import type { ChangeEvent } from 'react';
import './switcher.css';

export type OrganizationOption = {
  walletAddress: string;
  displayName: string;
};

type OrganizationSwitcherProps = {
  organizations: OrganizationOption[];
  activeOrganization: string | null;
  loading: boolean;
  error: string;
  onSelect: (organizationWallet: string) => void;
};

export function OrganizationSwitcher({
  organizations,
  activeOrganization,
  loading,
  error,
  onSelect,
}: OrganizationSwitcherProps) {
  if (organizations.length === 0) return null;

  function handleChange(event: ChangeEvent<HTMLSelectElement>) {
    if (event.currentTarget.value) onSelect(event.currentTarget.value);
  }

  return (
    <section className="organization-switcher" aria-label="Organization workspace">
      <label htmlFor="active-organization">Active organization</label>
      <select
        id="active-organization"
        value={activeOrganization || ''}
        onChange={handleChange}
        disabled={loading}
      >
        <option value="" disabled>
          Choose an organization
        </option>
        {organizations.map((organization) => (
          <option key={organization.walletAddress} value={organization.walletAddress}>
            {organization.displayName}
          </option>
        ))}
      </select>
      {loading && <span className="organization-switcher-status">Switching workspace…</span>}
      {error && (
        <p className="organization-switcher-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
