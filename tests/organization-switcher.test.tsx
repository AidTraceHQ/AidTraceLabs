import { Children, isValidElement, type ChangeEvent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  OrganizationSwitcher,
  type OrganizationOption,
} from '../src/organizations/OrganizationSwitcher.js';

const organizations: OrganizationOption[] = [
  { walletAddress: 'GOrganizationOne', displayName: 'Community Aid' },
  { walletAddress: 'GOrganizationTwo', displayName: 'Rural Health' },
];

describe('OrganizationSwitcher', () => {
  it('only offers the authorized organizations and sends the selected wallet', () => {
    const onSelect = vi.fn();
    const element = OrganizationSwitcher({
      organizations,
      activeOrganization: organizations[0].walletAddress,
      loading: false,
      error: '',
      onSelect,
    });
    if (!element) throw new Error('Organization selector was not rendered.');
    const select = Children.toArray(element.props.children).find(
      (child) => isValidElement(child) && child.type === 'select',
    );
    if (
      !isValidElement<{
        onChange: (event: ChangeEvent<HTMLSelectElement>) => void;
      }>(select)
    ) {
      throw new Error('Organization selector was not rendered.');
    }

    select.props.onChange({
      currentTarget: { value: organizations[1].walletAddress },
    } as ChangeEvent<HTMLSelectElement>);

    expect(onSelect).toHaveBeenCalledWith(organizations[1].walletAddress);
    const markup = renderToStaticMarkup(element);
    expect(markup).toContain('Community Aid');
    expect(markup).toContain('Rural Health');
    expect(markup).not.toContain('GUnauthorizedOrganization');
  });

  it('shows switch errors without changing the prior active organization', () => {
    const markup = renderToStaticMarkup(
      OrganizationSwitcher({
        organizations,
        activeOrganization: organizations[0].walletAddress,
        loading: false,
        error: 'You are not a member of that organization.',
        onSelect: vi.fn(),
      }),
    );

    expect(markup).toContain('role="alert"');
    expect(markup).toContain('You are not a member of that organization.');
    expect(markup).toContain(`value="${organizations[0].walletAddress}" selected=""`);
    expect(markup).not.toContain(`value="${organizations[1].walletAddress}" selected=""`);
  });
});
