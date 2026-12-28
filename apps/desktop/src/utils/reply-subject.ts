/** The subject of an answer: the answered message's own, with "Re: " once, never stacked. */
export function replySubject(subject: string | null | undefined): string {
  const parent = (subject ?? '').trim();
  return !parent || parent.toLowerCase().startsWith('re:') ? parent : `Re: ${parent}`;
}
