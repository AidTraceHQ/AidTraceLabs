export type ActivityStream = 'connecting' | 'live' | 'polling' | 'offline';

export const streamStatusLabel = (stream: ActivityStream): string =>
  stream === 'live'
    ? 'Live stream'
    : stream === 'polling'
      ? 'Polling fallback'
      : stream === 'connecting'
        ? 'Connecting'
        : 'Offline';

// Text for the verification live region. `label` comes from labelStatus(...):
// the pending label while a check runs, the resulting status label when it ends.
export const verificationAnnouncement = (label: string): string => `Verification: ${label}`;
