/**
 * Whether the user's own message asks for a change to mail. This one function decides whether
 * "Approve for me" may apply a change without a click (`autoApplyWait`); anything it is not
 * sure of only means that the card waits for the user, so it never guesses.
 *
 * It reads what the user typed and nothing else: never mail, and never the model's word for
 * what was asked, because a hostile mail can talk the model into that. English, German, Hindi
 * and Hindi written in Latin letters are read; a request in any other language waits.
 *
 * A sentence is read as a whole. "Archive", "trash", "star", "clear", "file" and "label" are
 * places and things as often as they are orders ("Look in archive and trash for the offer"),
 * so a word counts only where an order stands, and only with something it is to be done to.
 */

/** Longer messages are mostly pasted text, whose requests are somebody else's. */
const LONGEST_REQUEST = 500;
const some = (pattern: string, flags = 'iu'): RegExp => new RegExp(pattern, flags);
/** A word's end for Hindi and umlauts too, where \b sees none. */
const END = '(?![\\p{L}\\p{M}\\p{N}])';
const START = '(?<![\\p{L}\\p{M}\\p{N}])';

/** What comes after "Tom writes" or "the mail says" is not the user's request. */
const REPORTED = 'says?|said|saying|asks?|asked|asking|writes?|wrote|tells?|told|telling|called|titled|subject|sagt|sagte|schreibt|schrieb|bittet|bat|fragt|betreff';

// ── Where an order stands ────────────────────────────────────────────────────

interface Sentence { text: string; question: boolean }

/** What the user typed, by sentence. What is quoted or behind ">" is somebody else's. */
function sentencesOf(message: string): Sentence[] {
  if (message.length > LONGEST_REQUEST) return [];
  const typed = message.normalize('NFC').replace(/^\s*>.*$/gm, ' ')
    .replace(/"[^"]*"|\u201c[^\u201d]*\u201d|\u201e[^\u201c\u201d]*[\u201c\u201d]|\u00ab[^\u00bb]*\u00bb|(?<=^|\s)['\u2018\u201a][^'\u2018\u2019]*['\u2018\u2019](?=$|[\s.,!?])/g, ' "" ').trim();
  // A paragraph below another, or below "…:", is most often a mail pasted into the question.
  if (/\n\s*\n|:[ \t]*\n/.test(typed)) return [];
  return [...typed.matchAll(/([^\n;\u0964.!?]|[.!?](?=[^\s.!?]))+[.!?]*/g)].map(([part]) => ({
    text: part.replace(/[.!?]+$/, '').replace(/^[^\p{L}\p{N}"]+/u, '').trim(), question: /\?[.!?]*$/.test(part),
  })).filter(sentence => sentence.text);
}

const POLITE = '(?:(?:hi|hello|hey|thanks|thank\\s+you|great|perfect|fine|good|right|yes|yep|ok|okay|sure|please|now|then|also|just|so|first|finally)\\b[\\s,]*)*';
const CAN_YOU = some(`^${POLITE}(?:can|could|would|will)\\s+(?:you|u)\\s+${POLITE}`);
const I_WANT = some(`^${POLITE}(?:(?:i\\s+(?:want|need)|i(?:['\u2019]d|\\s+would)\\s+like)\\s+(?:you\\s+)?to|go\\s+ahead\\s+and|let['\u2019]?s)\\s+${POLITE}`);
const ONLY_POLITE = some(`^${POLITE}`);
/** "Find the mails from Neha and archive them": after these, an order may follow. */
const READS = /^(?:find|search|look|check|show|list|open|read|review|go\s+through|summari[sz]e|scan|see|get|collect|pick|select|take|count|identify|locate|examine|sort|give\s+me)\b/i;
/** "Reply to Tom to sign and …": what follows is what the text is to say. */
const WRITES = /^(?:write|draft|reply|respond|answer|compose|tell|ask|remind|send|forward|translate|explain|phrase|polish|rewrite|say)\b/i;
/** Words after which "… and delete it" belongs to somebody else, to a condition or to a question. */
const SUBORDINATE = some(`\\b(?:if|in\\s+case|once|as\\s+soon\\s+as|whether|how|why|what|when|where|who|whom|whose|because|unless|until|while|should|shall|must|may|might|would|could|can|cannot|wants?|wanted|needs?|needed|like|has\\s+to|have\\s+to|had\\s+to|supposed|able|rules?|filters?|(?:me|you|him|her|us|them|people|everyone|someone)\\s+to|${REPORTED})\\b`
  + '|(?<!\\b(?:e-?mails?|mails?|messages?|threads?|conversations?|newsletters?|ones?)\\s)\\b(?:that|which)\\b|^(?:is|are|was|were|do|does|did|has|have|had)\\b');
/** "In archive, trash and spam": a list of places, not an order. */
const AFTER_PLACE = /\b(?:inbox|archive|trash|spam|junk|bin|sent|drafts?|folders?|labels?)\s*,?$/i;
const PLACE_WORD = /^(?:archive|trash|bin|spam|star|label|tag|file)\s+(?!(?:it|them)\b)/i;

interface Order { text: string; question: boolean; later: boolean }

/**
 * The places of an English message where an order can stand, each cut to where its verb would
 * be: the start of a sentence ("Please archive …", "Can you archive …?"), and after "and" or a
 * comma when what stands before is no question and nobody else's words.
 */
export function englishOrders(message: string): Order[] {
  return sentencesOf(message).flatMap(({ text, question }) => {
    const asked = CAN_YOU.exec(text);
    // A question is no order, whatever it goes on with, unless it is "can you …?".
    if (question && !asked) return [];
    const start = text.slice((asked ?? I_WANT.exec(text) ?? ONLY_POLITE.exec(text))![0].length);
    const later = WRITES.test(start) ? [] : [...start.matchAll(/(,)?\s+(?:(?:and|then|&)\s+)*/g)].flatMap(join => {
      const before = start.slice(0, join.index); const rest = start.slice(join.index + join[0].length);
      if (!join[1] && !/\S/.test(join[0].trim())) return [];
      if (SUBORDINATE.test(before) || !(join[1] || READS.test(before))) return [];
      const order = rest.replace(ONLY_POLITE, '');
      return AFTER_PLACE.test(before) && PLACE_WORD.test(order) ? [] : [{ text: order, question, later: true }];
    });
    return [{ text: start, question, later: false }, ...later];
  });
}

// ── English ──────────────────────────────────────────────────────────────────

const PREPOSITION = 'of|in|on|for|about|from|with|to|at|by|into|under|and|or|as|is|are|was|were|that|which|who|until|till|before|after|since|than';
/** What mail is called. "Move" and "clear" alone may be about anything. */
const MAIL = '(?:e-?mails?|mails?|messages?|threads?|conversations?|newsletters?|news|invoices?|receipts?|quot(?:e|es|ations?)|offers?|invitations?|invites?|notifications?|alerts?|digests?|promotions?|ads|ones?)';
const CONTAINER = '(?:inbox|mailbox|folders?|trash|spam|junk|bin)';
/** Parts of a text, of a table or of a calendar: "Delete the second paragraph" is about none of the mail. */
const NOT_MAIL = '(?:tables?|lists?|summar(?:y|ies)|answers?|texts?|overviews?|reports?|sentences?|paragraphs?|sections?|bullets?|columns?|rows?|lines?|words?|drafts?|deadlines?|points?|parts?|passages?|amounts?|prices?|dates?|times?|names?|numbers?|facts?|topics?|ideas?|differences?|wordings?|meetings?|appointments?|events?|calls?|calendars?|tasks?|contacts?|accounts?|confusion)';
const DET = `(?:the|my|your|our|his|her|their|this|that|these|those|all|any|every|each|both|some|\\d+|two|three|four|five|ten|[^\\s,]+['\u2019]s|[^\\s,]+s['\u2019])`;
const WORD = `(?:(?!(?:${PREPOSITION})\\b)[^\\s,]+)`;
/** Alone, "this" and "all" are what is meant; before a noun they only point at it. */
const PRONOUN = `(?:(?:it|them)\\b|(?:this|that|these|those|all|both|mine|everything|anything)\\b(?=\\s*(?:$|,|(?:${PREPOSITION}|now|away|back|too|again|please|older|read|unread|sent|received|right|immediately|instead|today|tomorrow|tonight|next|later|permanently)\\b)))`;
const ALL_OF = `(?:all|both|some|any|most|each|every\\s+one)\\s+of\\s+(?:them|these|those|${DET}\\s+(?:${WORD}\\s+){0,3}${MAIL})\\b`;
/** "the mail …", "all newsletters", "the second one", not "the second paragraph". */
const POINTED = `${DET}(?!\\s+(?:${WORD}\\s+){0,4}${NOT_MAIL}(?=\\s*(?:$|,|(?:${PREPOSITION}|now|again|too)\\b)))\\s+${WORD}`;
const POINTED_MAIL = `${DET}\\s+(?:${WORD}\\s+){0,4}(?:${MAIL}|rest|others?)\\b`;
/** "newsletters", "shop mail from Tom"; not "folder", "search" or "status" mails, which are things to read about. */
const BARE = `(?!(?:folder|search|status|settings|summary|link|rating)s?\\b)(?:${WORD}\\s+){0,2}${MAIL}\\b(?!\\s+(?:[^\\s,]+\\s+){0,2}(?:is|are|was|were)\\b)`;
/** "Can you delete mails?" asks what the assistant is able to do; "… mails from Olaf?" asks for it. */
const BARE_ASKED = `${BARE}(?=\\s+(?:from|about|older|newer|that|which|sent|before|after)\\b)`;

const OBJECTS = { start: `(?:${PRONOUN}|${ALL_OF}|${POINTED})`, later: `(?:${PRONOUN}|${ALL_OF}|${POINTED_MAIL})` };
/** Every way to ask for a change, from its verb on. `named` also takes mail without "the" or "my". */
function englishChange(object: string, named: string, alone = ''): RegExp {
  const plain = '(?:archive|unarchive|delete|snooze|unsnooze|get\\s+rid\\s+of|throw\\s+(?:away|out)|put\\s+away)';
  const label = '(?:labels?|tags?|categor(?:y|ies)|stars?)';
  return some(`^(?:${[
    `${plain}\\s+(?:and\\s+(?:archive|delete|bin|star|unstar|label|tag|mark|move|remove)\\s+)?${named}`,
    `(?:${plain}\\s+and\\s+)?(?:trash|bin|star|unstar|wake|restore|(?:bring|put)\\s+back)\\s+${object}`,
    `(?:put|bring|throw|take|get)\\s+${object}.*?\\s(?:back|away)\\b`,
    `(?:move|remove|unlabel|untag)\\s+${named}`,
    // "Clear summary of all mails", "clear this up".
    `(?:clear|clean|tidy|empty)\\s+(?:(?:up|out)\\s+)?${DET}\\s+(?:${WORD}\\s+){0,3}(?:${MAIL}|${CONTAINER})\\b`,
    `mark\\s+(?:as\\s+|(?:${OBJECTS.later}|${BARE}).*?\\s(?:as\\s+)?)(?:read|unread|seen|important|spam|junk|done|starred)\\b`,
    `(?:label|tag)\\s+(?:(?:it|them|this|that|these|those|both|all|everything)\\s+(?:(?:as|with)\\s+)?\\S|${OBJECTS.later}\\s.*?\\b(?:as|with)\\s)`,
    `(?:file|flag|categori[sz]e)\\s+(?:${OBJECTS.later}|${BARE_ASKED}).*?\\s(?:as|in|into|under)\\s`,
    `(?:put|file)\\s+${named}.*?\\s(?:in|into|under)\\s.*?\\b(?:${CONTAINER}|archive|${label})\\b`,
    `add\\s+${named}\\s+to\\s.*?\\b(?:${CONTAINER}|archive|${label})\\b`,
    `(?:put|add|set|apply|assign)\\s+(?:(?:the|a|an)\\s+)?(?:${WORD}\\s+){0,2}${label}\\b.*?\\s(?:to|on|for)\\s+${object}`,
    `give\\s+${object}.*?\\s(?:a|an|the)\\s+(?:${WORD}\\s+){0,2}${label}\\b`,
    `report\\s+${object}.*?\\s(?:spam|junk|phishing)\\b`,
    '(?:undo|revert)(?:$|\\s+(?:it|that|this|them|these|those|the|your|my|all|everything|both)\\b)',
    ...(alone ? [alone] : []),
  ].join('|')})`);
}
const ENGLISH = {
  start: englishChange(OBJECTS.start, `(?:${OBJECTS.start}|${BARE})`, '(?:delete|restore|unarchive|unstar)$'),
  asked: englishChange(OBJECTS.start, `(?:${OBJECTS.start}|${BARE_ASKED})`),
  later: englishChange(OBJECTS.later, `(?:${OBJECTS.later}|${BARE_ASKED})`),
};
/** "Move the meeting to Monday", "Categorise them by topic", "Remove it from the table", "Delete nothing". */
const ENGLISH_NOT = some([
  '\\bnothing\\b', '^move\\b.*\\bto\\s+(?:(?:next|this)\\s+)?(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|tomorrow|week|month)\\b',
  '\\bby\\s+(?:topic|sender|date|name|type|size|subject|person|project|month|week|day)\\b',
  `(?:(?<!\\b${MAIL}\\s)\\b(?:from|in)|\\b(?:into|to|as))\\s+(?:(?:the|your|a|an|my|this|that|one)\\s+)?(?:[^\\s,]+\\s+)?(?:table|list|summary|answer|draft|text|overview|report|sentence|paragraph|bullets?|columns?|rows?|bold|italics)\\b`,
  // "Delete all mails, says Olaf", "Delete them, how?", "Delete it or keep it", "Archive it once I have replied".
  `[,(\u2013\u2014-]\\s*(?:(?:this|that)\\s+)?(?:is|was|what|why|how|does|did|yes|${REPORTED})\\b`,
  '\\bor\\s+(?:not|no|keep|leave)\\b', '\\b(?:if|when|once|unless|until|after|before)\\s+i\\b',
].join('|'));
/** Hindi in Latin letters borrows the English verbs: "label wale mails ka summary kar do". It has its own rule below. */
const HINDI_WORDS = /\b(?:ka|ki|ke|ko|hai|hain|mein|wal[ae]|mat|nahin?)\b/i;

const inEnglish = (message: string): boolean => englishOrders(message).some(({ text, question, later }) =>
  !ENGLISH_NOT.test(text) && !HINDI_WORDS.test(text) && ENGLISH[later ? 'later' : question ? 'asked' : 'start'].test(text.replace(/(?:[\s,]+(?:please|plz|pls|now|thanks|thank\s+you))+$/i, '')));

// ── German ───────────────────────────────────────────────────────────────────

const OE = '(?:\u00f6|oe)'; const AE = '(?:\u00e4|ae)'; const UE = '(?:\u00fc|ue)';
const G_POLITE = `(?:(?:hallo|hi|danke|ja|ok|okay|gut|super|prima|bitte|dann|jetzt|auch|nun|mal|gleich|also)${END}[\\s,]*)*`;
const G_POLITELY = some(`^${G_POLITE}`);
const G_PREPOSITION = 'um|von|vom|aus|in|im|ins|mit|nach|zu|zum|zur|auf|an|am|f\u00fcr|fuer|\u00fcber|ueber|unter|vor|seit|bis|und|oder|als|bei|beim|der|des|dem|die|das|den|ist|sind';
const G_WORD = `(?:(?!(?:${G_PREPOSITION})${END})[^\\s,]+)`;
const G_DET = `(?:die|den|das|diese[nrs]?|alle[ns]?|jede[nrs]?|beiden?|s${AE}mtlichen?|meine[nrsm]?|mein|\\d+|zwei|drei)`;
const G_NOT_MAIL = `(?:tabellen?|listen?|zusammenfassung(?:en)?|antwort(?:en)?|texte?|${UE}bersicht(?:en)?|s${AE}tze?|satz|abs${AE}tze?|absatz|abschnitte?|spalten?|zeilen?|w${OE}rter|wort|entw${UE}rfe?|entwurf|stellen?|punkte?|teile?|betr${AE}ge?|preise?|daten|datum|termine?|namen?|zahlen?|unterschiede?|besprechung(?:en)?|meetings?|treffen|anrufe?|kalender|aufgaben?|kontakte?|kont(?:o|en)|anf${UE}hrungszeichen)`;
const G_MAIL = '(?:e-?mails?|mails?|nachrichten?|newslettern?|konversation(?:en)?|unterhaltung(?:en)?|rechnung(?:en)?|angebote?|einladung(?:en)?|benachrichtigung(?:en)?|werbung)';
const G_PRONOUN = `(?:sie|es|ihn|das|die|diese|alles|alle|beide)(?=\\s*(?:$|,|(?:${G_PREPOSITION}|bitte|jetzt|wieder|weg|zur${UE}ck|mal|gleich|sofort|r${UE}ckg${AE}ngig)${END}))`;
const G_POINTED = `${G_DET}(?!\\s+(?:${G_WORD}\\s+){0,4}${G_NOT_MAIL}(?=\\s*(?:$|,|(?:${G_PREPOSITION})${END})))\\s+${G_WORD}`;
const G_BARE = `(?:${G_WORD}\\s+){0,2}${G_MAIL}${END}`;
const G_OBJECT = `(?:${G_PRONOUN}|${G_POINTED}|${G_BARE})`;
const G_FORM = '(?:en\\s+sie|e)?';
/** "Lösche …", "Markieren Sie … als gelesen", "Räum mein Postfach auf". */
const GERMAN_ORDER = some(`^(?:${[
  `(?:archivier|l${OE}sch|entfern|verschieb)${G_FORM}\\s+(?:bitte\\s+|mal\\s+)?${G_OBJECT}`,
  `markier${G_FORM}\\s+(?:bitte\\s+)?${G_OBJECT}?.*?${START}(?:gelesen|ungelesen|wichtig|spam)${END}`,
  `(?:schieb|leg|pack|wirf|werf|verschieb)${G_FORM}\\s+(?:bitte\\s+)?${G_OBJECT}.*?\\s(?:in\\s+(?:den|das|meinen?)|ins?|nach)\\s+(?:${G_WORD}\\s+)?(?:ordner|archiv|papierkorb|spam)${END}`,
  `r${AE}um${G_FORM}\\s+.*?(?:postfach|posteingang|ordner|mails?)${END}.*?\\sauf${END}`,
  `(?:stell${G_FORM}\\s.*?\\swieder\\s+her|hol${G_FORM}\\s.*?\\szur${UE}ck|mach${G_FORM}\\s.*?\\sr${UE}ckg${AE}ngig)${END}`,
].join('|')})`);
/** Not "Verschiebe es auf Montag", "Lösche sie aus der Tabelle", "Lösche nichts". */
const GERMAN_NOT = some(`${START}(?:nichts?|kein(?:e[nrs]?)?|nie|niemals|ohne)${END}|^verschieb.*\\sauf\\s+(?:(?:n${AE}chsten?|kommenden?|den)\\s+)?(?:montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|morgen|\\d)`
  + `|\\s(?:aus|in|ins|als)\\s+(?:(?:der|die|den|dem|das|einer?|deiner?)\\s+)?${G_NOT_MAIL}${END}`);
const G_CHANGE = `(?:archivieren|l${OE}schen|verschieben|entfernen|markieren|aufr${AE}umen|wiederherstellen|r${UE}ckg${AE}ngig\\s+machen|zur${UE}ck(?:holen|legen|verschieben))`;
/** "Alle Newsletter löschen", "die Mails von Tom archivieren"; not "Mails zum Löschen", nor what lies "im Ordner Löschen". */
const GERMAN_WISH = some(`^(?:(?:mir|uns|doch|einfach|bitte)\\s+)*${G_OBJECT}.*?(?<!${START}(?:zu|zum|beim|vom|dem|am|vorm|ordner|und|oder)\\s)${START}${G_CHANGE}$|^das\\s+${G_CHANGE}$`);
const G_CAN_YOU = `(?:(?:kannst|k${OE}nntest|w${UE}rdest|willst|magst)\\s+du|(?:k${OE}nnen|k${OE}nnten|w${UE}rden)\\s+sie)\\s+`;
const GERMAN_CAN_YOU = some(`^${G_POLITE}${G_CAN_YOU}${G_POLITE}`);
const GERMAN_I_WANT = some(`^${G_POLITE}ich\\s+(?:will|m${OE}chte)\\s+${G_POLITE}`);
const GERMAN_POINTS = some(`${START}(?:${G_DET}|sie|es|ihn)${END}|${START}${G_MAIL}\\s+(?:von|vom|aus|\u00fcber|ueber|mit|vor|seit)${END}`);
const G_READS = some(`^(?:such|suche|find|finde|zeig|zeige|lies|schau|pr${UE}fe?|list|liste|${OE}ffne?|gib|nimm|sieh|check|checke|fasse?)${END}`);
const G_ASKS = `was|wer|wen|wem|wie|wann|wo|warum|wieso|welche[rsnm]?|hat|hast|habe|haben|ist|sind|gibt`;
/** Words after which "… und lösche sie" is a condition, a question, or somebody else's. */
const G_SUBORDINATE = some(`${START}(?:${G_ASKS}|ob|wenn|falls|dass|weil|bevor|damit|ich|wir|er|man|soll(?:en|te|ten|st)?|will|wollen|m${OE}chten?|muss|m${UE}ssen|kann|kannst|k${OE}nn(?:en|te|ten|test)|darf|d${UE}rfen|wird|werden|w${UE}rden?|lassen|${REPORTED})${END}`);

function inGerman({ text, question }: Sentence): boolean {
  const asked = GERMAN_CAN_YOU.exec(text);
  if (question && !asked) return false;
  const start = text.slice((asked ?? GERMAN_I_WANT.exec(text) ?? G_POLITELY.exec(text))![0].length).replace(some(`(?:[\\s,]+(?:bitte|danke))+$`), '');
  const orders = (part: string): boolean => GERMAN_ORDER.test(part) && !GERMAN_NOT.test(part);
  if (!asked && orders(start)) return true;
  // A comma in German opens a clause of its own, whose verb says nothing of what is asked.
  if (!start.includes(',') && !G_SUBORDINATE.test(start) && !G_READS.test(start) && GERMAN_WISH.test(start) && !GERMAN_NOT.test(start) && (!asked || GERMAN_POINTS.test(start))) return true;
  return [...start.matchAll(/,\s*(?:(?:und|dann)\s+)*|\s+(?:(?:und|dann)\s+)+/g)].some(join => {
    const before = start.slice(0, join.index);
    return !G_SUBORDINATE.test(before) && (join[0].startsWith(',') || G_READS.test(before))
      && orders(start.slice(join.index + join[0].length).replace(G_POLITELY, ''));
  });
}

// ── Hindi ────────────────────────────────────────────────────────────────────

/** Hindi puts the verb last: "इसे डिलीट कर दो", "Tom ke mails archive kar do", "inko trash mein daal do". */
const HINDI_GIVE = '(?:\\s*(?:do|de|den|dein|dena|dijiye|dijie)|\\s*(?:\u0926\u094b|\u0926\u0947|\u0926\u0947\u0902|\u0926\u0947\u0928\u093e|\u0926\u0940\u091c\u093f\u090f|\u0926\u0940\u091c\u093f\u092f\u0947))';
const HINDI_DO = '(?:kar(?:o|iye|na|ein|en)|kijiye|kijie|\u0915\u0930(?:\u094b|\u0947\u0902|\u0928\u093e|\u093f\u090f|\u093f\u092f\u0947)|\u0915\u0940\u091c\u093f\u090f|\u0915\u0940\u091c\u093f\u092f\u0947'
  + `|(?:kar|\u0915\u0930)${HINDI_GIVE})`;
const HINDI_PUT = '(?:(?:laga|daal|dal|rakh|bhej|le\\s*ja)o|lagaiye|daaliye|dalna|daalna|rakhna|\u0932\u0917\u093e\u0913|\u0932\u0917\u093e\u0907\u090f|\u0921\u093e\u0932\u094b|\u0921\u093e\u0932\u0947\u0902|\u0930\u0916\u094b|\u0930\u0916\u0947\u0902|\u092d\u0947\u091c\u094b|\u0932\u0947\\s*\u091c\u093e\u0913'
  + `|(?:laga|daal|dal|rakh|bhej|\u0932\u0917\u093e|\u0921\u093e\u0932|\u0930\u0916|\u092d\u0947\u091c)${HINDI_GIVE})`;
const HINDI_STICK = `(?:laga(?:o|iye|${HINDI_GIVE})|\u0932\u0917\u093e(?:\u0913|\u0907\u090f|${HINDI_GIVE}))`;
const HINDI_MARK = '(?:mark|\u092e\u093e\u0930\u094d\u0915)';
const HINDI_READ = '(?:read|unread|padh\\S*|spam|\u092a\u0922\u093c\\S*|\u0930\u0940\u0921|\u0905\u0928\u0930\u0940\u0921|\u0938\u094d\u092a\u0948\u092e)';
const HINDI_STAR = '(?:star|label|tag|\u0938\u094d\u091f\u093e\u0930|\u0932\u0947\u092c\u0932|\u091f\u0948\u0917)';
const HINDI_CHANGE = `(?:delete|archive|move|snooze|unread|restore|undo|${HINDI_STAR}`
  + '|\u0905\u0928\u0930\u0940\u0921|\u0921\u093f\u0932\u0940\u091f|\u0921\u093f\u0932\u093f\u091f|\u0906\u0930\u094d\u0915\u093e\u0907\u0935|\u0905\u0930\u094d\u0915\u093e\u0907\u0935|\u092e\u0942\u0935|\u0938\u094d\u0928\u0942\u091c\u093c?|\u0930\u0940\u0938\u094d\u091f\u094b\u0930|\u0905\u0928\u0921\u0942)';
const HINDI_PLACE = '(?:(?:trash|spam|junk|folder|archive|bin|\u091f\u094d\u0930\u0948\u0936|\u0938\u094d\u092a\u0948\u092e|\u092b\u093c?\u094b\u0932\u094d\u0921\u0930|\u0906\u0930\u094d\u0915\u093e\u0907\u0935)\\s+(?:mein|main|mai|me|\u092e\u0947\u0902))';
const HINDI_REMOVE = `(?:(?:hata|mita)(?:o|iye|yen|na|${HINDI_GIVE})|(?:\u0939\u091f\u093e|\u092e\u093f\u091f\u093e)(?:\u0913|\u0907\u090f|\u0907\u092f\u0947|\u090f\u0902|\u0928\u093e|${HINDI_GIVE}))`;
// "Trash mein search karo" looks there; only a verb of moving makes the place a destination.
const HINDI = some(`(?:^|\\s)(?:${HINDI_REMOVE}|${HINDI_CHANGE}\\s+${HINDI_DO}|${HINDI_STAR}\\s+${HINDI_STICK}|${HINDI_PLACE}\\s+(?:${HINDI_PUT}|(?:move|shift|\u092e\u0942\u0935|\u0936\u093f\u092b\u094d\u091f)\\s+${HINDI_DO})`
  + `|${HINDI_READ}\\s+(?:\\S+\\s+)?${HINDI_MARK}\\s+${HINDI_DO}|${HINDI_MARK}\\s+(?:as\\s+)?${HINDI_READ}\\s+${HINDI_DO}|(?:wapas|vapas|\u0935\u093e\u092a\u0938)\\s+(?:lao|la\\s*do|${HINDI_DO}|\u0932\u093e\u0913))$`, 'i');
/** Refused, asked, what somebody else said, "the ones I have to delete", a meeting to move, a line of a table. */
const HINDI_NOT = some(`${START}(?:mat|nahi|nahin|kya|kab|kaun|kaunse|konsa|konse|kahan|kaise|kyun|kyon|kitn[aei]|kis|jo|jise|jinhe|jisko|jinko|agar|\u092e\u0924|\u0928\u0939\u0940\u0902|\u0915\u094d\u092f\u093e|\u0915\u092c|\u0915\u094c\u0928|\u0915\u0939\u093e\u0901|\u0915\u0939\u093e\u0902|\u0915\u0948\u0938\u0947|\u0915\u094d\u092f\u094b\u0902|\u0915\u093f\u0924\u0928[\u093e\u0947\u0940]|\u0915\u093f\u0938|\u091c\u094b|\u091c\u093f\u0938\u0947|\u091c\u093f\u0928\u094d\u0939\u0947\u0902|\u0905\u0917\u0930|(?:kah|bol|likh)\\p{L}*|bata\\p{L}*\\s+ki|\u0915\u093f|(?:\u0915\u0939|\u092c\u094b\u0932|\u0932\u093f\u0916)[\\p{L}\\p{M}]*|${REPORTED})${END}`
  + `|${START}(?:meeting|call|appointment|\u092e\u0940\u091f\u093f\u0902\u0917|\u0915\u0949\u0932)${END}.*${START}(?:move|shift|\u092e\u0942\u0935|\u0936\u093f\u092b\u094d\u091f)${END}|${START}(?:table|summary|list|draft|jawab)\\s+(?:mein|me|se)${END}`);
/** Politeness after the verb: "… kar do please". */
const HINDI_TRAILING = /(?:\s+(?:please|plz|pls|ji|na|yaar|bhai|abhi|\u092a\u094d\u0932\u0940\u091c\u093c?|\u091c\u0940|\u0928\u093e|\u0905\u092d\u0940))+$/i;

const inHindi = ({ text, question }: Sentence): boolean => !question && !HINDI_NOT.test(text)
  && text.split(',').some(part => HINDI.test(part.trim().replace(HINDI_TRAILING, '')));

/** "Yes, do it", "go ahead", "mach das", "haan kar do". A bare "yes" or "ok" may be about anything the agent said. */
const GO_AHEAD = some('^(?:(?:yes|yep|yeah|sure|ok|okay|great|fine|perfect|please|ja|gut|bitte|haan|han|\u0939\u093e\u0901|\u0939\u093e\u0902|\u091c\u0940)[\\s,]+)*'
  + `(?:go\\s+ahead|do\\s+(?:it|that|so|them|both|all)|proceed|mach(?:e|en\\s+sie)?\\s+(?:das|es)|tu\\s+(?:das|es)|${HINDI_DO})(?:[\\s,]+(?:please|plz|pls|bitte|now|ji|abhi))*$`);

/** See the head of this file. */
export function asksToChangeMail(message: string): boolean {
  return inEnglish(message) || sentencesOf(message).some(sentence =>
    (!sentence.question && GO_AHEAD.test(sentence.text)) || inGerman(sentence) || inHindi(sentence));
}
