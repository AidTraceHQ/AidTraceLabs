import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

function markdownFiles(directory: string, prefix = ''): string[] {
  const current = prefix ? `${directory}/${prefix}` : directory;
  const entries = readdirSync(path.join(root, current), { withFileTypes: true }).flatMap(
    (entry) => {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      return entry.isDirectory()
        ? markdownFiles(directory, relative)
        : [`${directory}/${relative}`];
    },
  );
  return entries.filter((name) => name.endsWith('.md'));
}

function slugify(heading: string): string {
  return heading
    .replace(/`/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\w\- ]/g, '')
    .replace(/ /g, '-');
}

function anchorsOf(file: string): Set<string> {
  const text = readFileSync(path.join(root, file), 'utf8');
  return new Set(
    text
      .split('\n')
      .filter((line) => /^#{1,6} /.test(line))
      .map((line) => slugify(line.replace(/^#{1,6} /, ''))),
  );
}

function checkedDocuments(): string[] {
  return [...markdownFiles('docs'), 'README.md', 'CONTRIBUTING.md'];
}

function brokenLinks(): string[] {
  const problems: string[] = [];
  for (const file of checkedDocuments()) {
    const text = readFileSync(path.join(root, file), 'utf8');
    const anchors = anchorsOf(file);
    for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const href = match[1]!;
      if (/^(https?:|mailto:)/.test(href)) continue;
      const fragmentIndex = href.indexOf('#');
      const target = fragmentIndex === -1 ? href : href.slice(0, fragmentIndex);
      const anchor = fragmentIndex === -1 ? null : href.slice(fragmentIndex + 1);
      const anchorFile = target ? path.join(path.dirname(file), target) : file;
      const normalized = path.normalize(anchorFile);
      if (target && !existsSync(path.join(root, normalized))) {
        problems.push(`${file} links to missing ${target}`);
        continue;
      }
      if (anchor && !normalized.endsWith('.md')) continue;
      if (anchor && !anchorsOf(normalized).has(anchor) && !anchors.has(anchor)) {
        problems.push(`${file} links to missing anchor #${anchor} in ${normalized}`);
      }
    }
  }
  return problems;
}

describe('documentation links', () => {
  it('resolves every relative link and anchor in the documentation', () => {
    expect(brokenLinks()).toEqual([]);
  });

  it('keeps the delivery and acknowledgement page reachable from the main documents', () => {
    for (const file of ['README.md', 'docs/payment-verification.md', 'docs/public-api.md']) {
      const text = readFileSync(path.join(root, file), 'utf8');
      expect(
        text.includes('(docs/delivery-and-acknowledgement.md)') ||
          text.includes('(delivery-and-acknowledgement.md)'),
      ).toBe(true);
    }
  });
});
