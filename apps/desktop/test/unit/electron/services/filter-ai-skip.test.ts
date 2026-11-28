import { getLogLevel, setLogLevel, setLogSink, type EmailRecord, type FilterRule } from '@sarvinbox/core';
import { describe, expect, it } from 'vitest';

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { filterAiVerdict } from '../../../../electron/services/filter-ai-skip';

// The one check every background AI path makes before sending an email: does a
// filter with "Skip AI checks" match it? An unreadable rule table is its own
// answer, never "no filters" (the mail would be sent) and never "skip" (it
// would be marked handled for good).

const email = { id: 'e1', fromAddress: 'noreply@email.alibaba.com', fromName: 'Alibaba', tags: '|INBOX|', folderId: 'f' } as unknown as EmailRecord;
const skipRule: FilterRule = {
  id: 'r', name: 'Alibaba', enabled: true, priority: 0, matchType: 'all',
  conditions: [{ field: 'from', operator: 'contains', value: 'noreply@email.alibaba.com' }],
  actions: [{ type: 'skipAI' }], stopProcessing: false, createdAt: 1, updatedAt: 1,
};

describe('filterAiVerdict', () => {
  // Breaks: matching mail is sent to the AI, or unmatched mail is held back.
  it('answers skip for a match and run otherwise', async () => {
    expect(await filterAiVerdict({ getEnabledFilterRules: async () => [skipRule] }, email)).toBe('skip');
    expect(await filterAiVerdict({ getEnabledFilterRules: async () => [] }, email)).toBe('run');
  });

  // Breaks: a failed read sends the mail anyway or marks it handled, or the
  // log line quotes the failure's message (which can carry mail text).
  it('answers unknown when the rules cannot be read, logging only what failed', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const SENTINEL = 'SENTINEL-filter-read-91ab';
      const failing = { getEnabledFilterRules: async () => { throw Object.assign(new Error(`SQLITE_CORRUPT near ${SENTINEL}`), { code: 'SQLITE_CORRUPT' }); } };
      expect(await filterAiVerdict(failing, email)).toBe('unknown');
      const written = logs.lines.join('\n');
      expect(written).toContain('could not read filter rules');
      expect(written).toContain('SQLITE_CORRUPT');
      expect(written).not.toContain(SENTINEL);
      expect(written).not.toContain('alibaba');
    } finally {
      logs.stop();
    }
  });
});
