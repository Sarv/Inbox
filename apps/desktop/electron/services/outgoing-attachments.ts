import { createHash } from 'node:crypto';

import { stripBidiControls } from '@sarv-in/mailguard/attachments';
import { attachmentExtension, checkOutgoingAttachment, createLogger, type OutgoingAttachmentVerdict } from '@sarvinbox/core';
import { dialog, type BrowserWindow, type MessageBoxOptions } from 'electron';

const logger = createLogger('outgoing-attachments');

/** How long the user's "attach anyway" for one file covers sending it. */
const APPROVAL_TTL_MS = 24 * 60 * 60_000;
const MAX_APPROVALS = 256;

/** One file the user must say yes to before it is attached or sent, as the question shows it. */
export interface OutgoingQuestion {
  /** The file's name as it may be shown (see {@link displayName}). */
  name: string;
  /**
   * `program`: it can run programs on the recipient's computer.
   * `mismatch`: its contents are not the type its name says.
   */
  kind: 'program' | 'mismatch';
  /**
   * Plain words for what it really is, when that is not what its name says:
   * `it looks like HTML, not an Excel file` (a mismatch), `a program, not a
   * PDF` (a program under another type's name). None for a program named as one.
   */
  note?: string;
}

/**
 * Asks the user, in main's own dialog, whether these files may go out: ONE
 * question for all of them. `stage` words it: attaching in the composer, or
 * sending a message that carries one nobody approved yet (a forward, a
 * reopened draft).
 */
export type ConfirmOutgoingFiles = (files: OutgoingQuestion[], stage: 'attach' | 'send') => Promise<boolean>;

/** A file's line in the question: its name, and what it really is when that differs. */
function questionLine(file: OutgoingQuestion): string {
  return file.note ? `"${file.name}" (${file.note})` : `"${file.name}"`;
}

/** The question's headline and its closing words, for the kinds of file it asks about. */
function questionWording(files: OutgoingQuestion[]): { message: string; consequence: string } {
  const programs = files.filter((file) => file.kind === 'program').length;
  const one = files.length === 1;
  if (programs === files.length) {
    return {
      message: one ? "This file can run programs on the recipient's computer." : "These files can run programs on the recipient's computer.",
      consequence: 'Many mail providers refuse such files.',
    };
  }
  if (programs === 0) {
    return {
      message: one ? "This file's contents don't match its file type." : "These files' contents don't match their file types.",
      consequence: one
        ? "The recipient's app may refuse it or treat it as something else."
        : "The recipient's app may refuse them or treat them as something else.",
    };
  }
  return {
    message: "Some of these files can run programs on the recipient's computer, and some don't match their file types.",
    consequence:
      "Many mail providers refuse files that can run programs, and the recipient's app may refuse a file that doesn't match its type or treat it as something else.",
  };
}

/**
 * The question, in main's own dialog — not the window's: a compromised window
 * cannot answer it, and the window cannot skip asking it. Default and Escape
 * are Cancel. Each file is named (as {@link displayName} shows it) with what
 * it really is, in plain words.
 */
export function confirmOutgoingFilesWithDialog(
  getWindow: () => BrowserWindow | null | undefined
): ConfirmOutgoingFiles {
  return async (files, stage) => {
    const action = stage === 'attach' ? 'Attach anyway' : 'Send anyway';
    const { message, consequence } = questionWording(files);
    const options: MessageBoxOptions = {
      type: 'warning',
      buttons: ['Cancel', action],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      message,
      detail: `${files.map(questionLine).join('\n')}\n\n${consequence} ${action}?`,
    };
    const window = getWindow();
    const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    return response === 1;
  };
}

/** A file on its way out, as main reads it. */
export interface OutgoingFile {
  filename: string;
  content: Buffer;
}

/**
 * What a send the user declined says: plain words, naming the file when there
 * is one. Shown when the composer comes back with the message, unsent.
 */
export function declinedRefusal(files: OutgoingQuestion[]): string {
  const programs = files.filter((file) => file.kind === 'program').length;
  if (files.length === 1) {
    return programs === 1
      ? `Not sent: you chose not to send "${files[0]!.name}", which can run programs.`
      : `Not sent: you chose not to send "${files[0]!.name}", whose contents don't match its file type.`;
  }
  if (programs === files.length) return `Not sent: you chose not to send ${files.length} files that can run programs.`;
  if (programs === 0) return `Not sent: you chose not to send ${files.length} files whose contents don't match their file types.`;
  return `Not sent: you chose not to send ${files.length} of the attached files.`;
}

const UNREADABLE_REFUSAL = 'One of the attachments could not be read, so the message was not sent. Attach the file again.';

/**
 * A name as it may be shown: without the characters that reorder how it is
 * displayed, so `invoice<RLO>fdp.exe` is not shown as `invoiceexe.pdf` in the
 * very dialog that warns about it.
 */
function displayName(filename: string): string {
  return stripBidiControls(filename) || 'attachment';
}

/**
 * What a file's NAME says it is, in plain words, by its extension (`an Excel
 * file`). An extension not listed is named as written (`a .xyz file`).
 */
const NAMED_TYPE: Readonly<Record<string, string>> = {
  pdf: 'a PDF',
  doc: 'a Word document',
  docx: 'a Word document',
  rtf: 'an RTF document',
  xls: 'an Excel file',
  xlsx: 'an Excel file',
  ppt: 'a PowerPoint file',
  pptx: 'a PowerPoint file',
  odt: 'an OpenDocument text',
  ods: 'an OpenDocument spreadsheet',
  odp: 'an OpenDocument presentation',
  epub: 'an EPUB book',
  pages: 'a Pages document',
  numbers: 'a Numbers spreadsheet',
  key: 'a Keynote presentation',
  txt: 'a text file',
  text: 'a text file',
  log: 'a text file',
  md: 'a text file',
  markdown: 'a text file',
  csv: 'a CSV file',
  tsv: 'a TSV file',
  json: 'a JSON file',
  xml: 'an XML file',
  ics: 'a calendar file',
  vcf: 'a contact card',
  jpg: 'a JPEG image',
  jpeg: 'a JPEG image',
  png: 'a PNG image',
  gif: 'a GIF image',
  webp: 'a WebP image',
  bmp: 'a BMP image',
  tif: 'a TIFF image',
  tiff: 'a TIFF image',
  ico: 'an icon',
  heic: 'a HEIC image',
  heif: 'a HEIC image',
  avif: 'an AVIF image',
  svg: 'an SVG image',
  mp3: 'an MP3 audio file',
  aac: 'an AAC audio file',
  wav: 'a WAV audio file',
  flac: 'a FLAC audio file',
  ogg: 'an Ogg audio file',
  m4a: 'an M4A audio file',
  mp4: 'an MP4 video',
  m4v: 'an MP4 video',
  mov: 'a QuickTime video',
  webm: 'a WebM video',
  mkv: 'an MKV video',
  avi: 'an AVI video',
  zip: 'a ZIP archive',
  '7z': 'a 7-Zip archive',
  rar: 'a RAR archive',
  gz: 'a gzip archive',
  tgz: 'a gzip archive',
  bz2: 'a bzip2 archive',
  xz: 'an xz archive',
  tar: 'a tar archive',
  cab: 'a cabinet archive',
};

/**
 * What a file's BYTES look like, in plain words, by the fixed labels the
 * content checks report (`checkOutgoingAttachment`): a `file-type` extension,
 * a mailguard family, or `html`, `xml`, `text`, `binary`, `empty`.
 */
const CONTENT_TYPE: Readonly<Record<string, string>> = {
  html: 'HTML',
  xml: 'XML',
  text: 'plain text',
  binary: 'binary data',
  empty: 'an empty file',
  svg: 'an SVG image',
  cfb: 'an older Office file',
  ole: 'an older Office file',
  jpg: 'a JPEG image',
  jpeg: 'a JPEG image',
  apng: 'a PNG image',
  'iso-media': 'an MP4 or QuickTime file',
  matroska: 'an MKV or WebM video',
  heif: 'a HEIC image',
  iwork: 'an iWork document',
  gzip: 'a gzip archive',
  bzip2: 'a bzip2 archive',
  exe: 'a program',
  'windows-pe': 'a program',
  elf: 'a program',
  'mach-o': 'a program',
  macho: 'a program',
  class: 'a program',
  script: 'a program',
};

/** At most this much of an unlisted extension is shown. */
const MAX_SHOWN_EXTENSION = 16;

/**
 * A mismatch always has an extension to name: the content checks judge a
 * file by the type its extension claims.
 */
function namedType(filename: string): string {
  const extension = attachmentExtension(filename);
  return NAMED_TYPE[extension] ?? `a .${stripBidiControls(extension).slice(0, MAX_SHOWN_EXTENSION)} file`;
}

function contentType(label: string): string {
  return CONTENT_TYPE[label] ?? NAMED_TYPE[label] ?? `${label.toUpperCase()} data`;
}

/** The question a file with this verdict needs. */
function questionFor(filename: string, verdict: Exclude<OutgoingAttachmentVerdict, { kind: 'ok' }>): OutgoingQuestion {
  const name = displayName(filename);
  if (verdict.kind === 'mismatch') {
    return { name, kind: 'mismatch', note: `it looks like ${contentType(verdict.detected)}, not ${namedType(filename)}` };
  }
  // Named as something else, and its BYTES are a program: say so.
  if (verdict.mismatch && verdict.by === 'content') return { name, kind: 'program', note: `a program, not ${namedType(filename)}` };
  return { name, kind: 'program' };
}

/** The log line's words for a verdict that needs a yes: fixed labels and kinds only, never the name. */
function verdictForLog(verdict: Exclude<OutgoingAttachmentVerdict, { kind: 'ok' }>): string {
  if (verdict.kind === 'mismatch') return `content is ${verdict.detected}, the name says ${verdict.expected}`;
  const program = `a program (by ${verdict.by})`;
  return verdict.mismatch ? `${program}; content is ${verdict.mismatch.detected}, the name says ${verdict.mismatch.expected}` : program;
}

/**
 * The bytes of one attachment as the send path receives it over IPC (the
 * composer sends base64; a Buffer arrives as a Uint8Array), or null for
 * anything that is not file content — which is refused, never sent unchecked.
 */
function attachmentBytes(attachment: unknown): OutgoingFile | null {
  if (!attachment || typeof attachment !== 'object') return null;
  const { filename, content, encoding } = attachment as { filename?: unknown; content?: unknown; encoding?: unknown };
  const name = typeof filename === 'string' && filename ? filename : 'attachment';
  if (typeof content === 'string') {
    return { filename: name, content: Buffer.from(content, encoding === 'base64' ? 'base64' : 'utf8') };
  }
  if (content instanceof Uint8Array) {
    return { filename: name, content: Buffer.from(content.buffer, content.byteOffset, content.byteLength) };
  }
  return null;
}

/**
 * The outgoing half of CASA 5.2.1: what the user attaches or sends is checked in
 * MAIN, so a compromised window cannot skip it.
 *
 *  - A program (by name or by content), and a file whose contents are not the
 *    type its name says (a received report that is really HTML under `.xls`,
 *    a program named `.pdf`), needs the user's explicit yes in main's own
 *    dialog, default Cancel. Nothing that is a file is refused without that
 *    question: a mismatch is the user's to send, told what it really is. One
 *    question per pick or send, listing every file that needs a yes.
 *  - Asked when it is attached; a send carrying one that was never approved
 *    (a forward, a draft reopened later) asks then. A yes is bound to that
 *    file (its name and bytes) for a day, so the picker's yes covers the send.
 *  - Only an attachment that is not file content at all is refused outright.
 *
 * Drafts are not checked: a draft goes only to the user's own mailbox, and
 * whatever it holds is checked here when it is sent.
 */
export class OutgoingAttachmentGuard {
  private approvals = new Map<string, number>();
  private readonly now: () => number;

  constructor(private deps: { confirm: ConfirmOutgoingFiles; now?: () => number }) {
    this.now = deps.now ?? Date.now;
  }

  private key(file: OutgoingFile): string {
    return createHash('sha256').update(file.filename).update('\0').update(file.content).digest('hex');
  }

  private isApproved(key: string): boolean {
    const expiresAt = this.approvals.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt > this.now()) return true;
    this.approvals.delete(key);
    return false;
  }

  private approve(keys: string[]): void {
    for (const key of keys) {
      this.approvals.delete(key);
      this.approvals.set(key, this.now() + APPROVAL_TTL_MS);
    }
    while (this.approvals.size > MAX_APPROVALS) this.approvals.delete(this.approvals.keys().next().value!);
  }

  /** The question one file needs, logged by kind; null when it needs none. */
  private async question(file: OutgoingFile, stage: 'attach' | 'send'): Promise<OutgoingQuestion | null> {
    const verdict = await checkOutgoingAttachment(file.filename, file.content);
    if (verdict.kind === 'ok') return null;
    logger.info(`[outgoing] ${stage} needs a yes: ${verdictForLog(verdict)}`);
    return questionFor(file.filename, verdict);
  }

  /**
   * The picked files to attach: those that need no yes, and — after ONE
   * question about all of them — those that do. Returns their indices.
   */
  async vetPicked(files: OutgoingFile[]): Promise<{ keep: number[] }> {
    const keep: number[] = [];
    const asking: Array<{ index: number; key: string; question: OutgoingQuestion }> = [];
    for (const [index, file] of files.entries()) {
      const question = await this.question(file, 'attach');
      if (question) asking.push({ index, key: this.key(file), question });
      else keep.push(index);
    }
    if (asking.length > 0) {
      const yes = await this.deps.confirm(asking.map((entry) => entry.question), 'attach');
      logger.info(`[outgoing] ${countForLog(asking.map((entry) => entry.question))} ${yes ? 'attached after confirmation' : 'not attached'}`);
      if (yes) {
        this.approve(asking.map((entry) => entry.key));
        keep.push(...asking.map((entry) => entry.index));
        keep.sort((a, b) => a - b);
      }
    }
    return { keep };
  }

  /**
   * Whether a send may go: null when it may, or the message to show. Refuses
   * only an attachment that is not readable file content; asks ONE question
   * about every file that needs a yes and has none yet, and refuses on Cancel.
   */
  async vetSend(attachments: unknown): Promise<string | null> {
    if (attachments === undefined || attachments === null) return null;
    if (!Array.isArray(attachments)) return UNREADABLE_REFUSAL;
    const files: OutgoingFile[] = [];
    for (const attachment of attachments) {
      const file = attachmentBytes(attachment);
      if (!file) {
        logger.warn('[outgoing] send refused: an attachment carried no file content');
        return UNREADABLE_REFUSAL;
      }
      files.push(file);
    }
    const unapproved: Array<{ key: string; question: OutgoingQuestion }> = [];
    for (const file of files) {
      const key = this.key(file);
      if (this.isApproved(key)) continue;
      const question = await this.question(file, 'send');
      if (question) unapproved.push({ key, question });
    }
    if (unapproved.length === 0) return null;
    const questions = unapproved.map((entry) => entry.question);
    const yes = await this.deps.confirm(questions, 'send');
    logger.info(`[outgoing] send with ${countForLog(questions)} not approved yet: ${yes ? 'confirmed' : 'declined'}`);
    if (!yes) return declinedRefusal(questions);
    this.approve(unapproved.map((entry) => entry.key));
    return null;
  }
}

/** How many files of each kind a question asked about: counts only. */
function countForLog(questions: OutgoingQuestion[]): string {
  const programs = questions.filter((question) => question.kind === 'program').length;
  return `${programs} program file(s) and ${questions.length - programs} mismatched file(s)`;
}
