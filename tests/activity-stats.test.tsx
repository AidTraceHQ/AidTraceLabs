import { readFileSync } from 'node:fs';
import { parse } from 'postcss';
import type { ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

describe('My Activity wallet summary', () => {
  it('keeps each label paired with the corresponding value', async () => {
    const { ActivityStats } = await vi.importActual<{
      ActivityStats: ComponentType<{ address: string; network: string; balance: string }>;
    }>('../src/App.tsx');
    const markup = renderToStaticMarkup(
      <ActivityStats address="GDEMOADDRESS00000ABCDE" network="testnet" balance="0.0000001" />,
    );
    expect(markup).toContain('<dl class="activity-stats">');
    expect(markup).toContain('<dt>Wallet</dt><dd>GDEMOAD…ABCDE</dd>');
    expect(markup).toContain('<dt>Network</dt><dd>testnet</dd>');
    expect(markup).toContain('<dt>XLM balance</dt><dd>0.0000001 XLM</dd>');
  });

  it('wraps whole groups and allows long values to break inside them', () => {
    const css = parse(readFileSync(new URL('../src/fullstack.css', import.meta.url), 'utf8'));
    const styles = new Map<string, string>();
    css.walkRules((rule) => {
      rule.walkDecls((decl) => {
        styles.set(rule.selector + ' ' + decl.prop, decl.value);
      });
    });
    expect(styles.get('.activity-stats display')).toBe('flex');
    expect(styles.get('.activity-stats flex-wrap')).toBe('wrap');
    expect(styles.get('.activity-stats gap')).toMatch(/^[1-9]/);
    expect(styles.get('.activity-stats dd overflow-wrap')).toBe('anywhere');
  });
});
