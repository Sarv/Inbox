// TEST-ONLY helper: one page of an inbox section as list rows, the way
// SqliteStorage.getEmailsBySection reads it, from the source the caller names:
// the read model, or the grouped query used until it is ready.

import type { EmailRecord } from '@sarvinbox/core';

import type { EmailRepository, SectionPageOptions } from '../repositories/email-repository';

export type SectionSourceName = 'read model' | 'grouped query';

/** Run `read` with the section queries pointed at one of their two sources. */
export async function fromSource<T>(source: SectionSourceName, read: () => T | Promise<T>): Promise<T> {
  const before = process.env.SARVINBOX_READMODEL_READS;
  if (source === 'grouped query') process.env.SARVINBOX_READMODEL_READS = '0';
  else delete process.env.SARVINBOX_READMODEL_READS;
  try {
    return await read();
  } finally {
    if (before === undefined) delete process.env.SARVINBOX_READMODEL_READS;
    else process.env.SARVINBOX_READMODEL_READS = before;
  }
}

export function listSection(
  repo: EmailRepository, source: SectionSourceName, filter: string, options: SectionPageOptions,
): Promise<EmailRecord[]> {
  return fromSource(source, () => repo.getConversationRows(repo.sectionRanks(filter, options).map((rank) => rank.threadId)));
}
