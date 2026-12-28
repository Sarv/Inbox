import { Extension } from '@tiptap/react';

/**
 * The message quoted in a draft from another mail app stays marked as that. The
 * editor drops the marks; without one, such a draft saved here and opened again
 * would get the message quoted a second time (`quotesMessage`). The user's own
 * quote, made with the toolbar, has no mark.
 */
export const QuotedMessage = Extension.create({
  name: 'quotedMessage',
  addGlobalAttributes: () => [{
    types: ['blockquote'],
    attributes: {
      type: {
        default: null,
        parseHTML: (quote) => (quote.matches('[type="cite" i], .gmail_quote') ? 'cite' : null),
      },
    },
  }],
});
