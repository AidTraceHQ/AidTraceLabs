import { describe, expect, it } from 'vitest';
import {
  streamStatusLabel,
  verificationAnnouncement,
  type ActivityStream,
} from '../src/live-region.js';

describe('stream status text', () => {
  it('changes when the stream goes from offline to live', () => {
    expect(streamStatusLabel('offline')).toBe('Offline');
    expect(streamStatusLabel('connecting')).toBe('Connecting');
    expect(streamStatusLabel('live')).toBe('Live stream');
    expect(streamStatusLabel('live')).not.toBe(streamStatusLabel('offline'));
  });

  it('labels every state distinctly', () => {
    const states: ActivityStream[] = ['connecting', 'live', 'polling', 'offline'];
    expect(new Set(states.map(streamStatusLabel)).size).toBe(states.length);
  });

  it('returns the same text for an unchanged state', () => {
    expect(streamStatusLabel('polling')).toBe(streamStatusLabel('polling'));
  });
});

describe('verification announcement', () => {
  it('includes Checking when a check starts', () => {
    expect(verificationAnnouncement('Checking…')).toContain('Checking');
  });

  it('includes the resulting status label when a check completes', () => {
    expect(verificationAnnouncement('Verified on-chain')).toContain('Verified on-chain');
  });

  it('is stable for unchanged state', () => {
    expect(verificationAnnouncement('Mismatch')).toBe(verificationAnnouncement('Mismatch'));
  });
});
