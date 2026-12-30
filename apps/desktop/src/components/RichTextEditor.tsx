import Color from '@tiptap/extension-color';
import Link from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import TextAlign from '@tiptap/extension-text-align';
import { TextStyle } from '@tiptap/extension-text-style';
import Underline from '@tiptap/extension-underline';
import { useEditor, EditorContent, Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  Bold,
  Italic,
  Underline as UnderlineIcon,
  Strikethrough,
  List,
  ListOrdered,
  AlignLeft,
  AlignCenter,
  AlignRight,
  Link as LinkIcon,
  Unlink,
  Undo,
  Redo,
  Quote,
  Code,
  Minus,
} from 'lucide-react';
import { useEffect, useState, useMemo, useRef, type RefObject } from 'react';

import { MOD_KEY } from '../config/keyboard-shortcuts';
import { useMentionList } from '../hooks/useMentionList';
import type { Mentions } from '../utils/mention-people';

import { ComposerImage, hasHeldPictures, pastedPictures, withHeldPictures, withoutPastedEmbeddedPictures } from './composer-image';
import { QuotedMessage } from './composer-quote';
import { composerTable, withTableLines } from './composer-table';
import { LinkDialog } from './LinkDialog';
import { IconButton } from './Tooltip';

/**
 * The body a fresh composer opens with: ONE empty paragraph. TipTap's
 * placeholder only renders while the whole document is empty, so seeding extra
 * blank paragraphs for "typing space" hides it (the editor's min-height already
 * gives the room) and ships those blank lines in the sent mail.
 */
export const EMPTY_EDITOR_HTML = '<p></p>';

interface RichTextEditorProps {
  content: string;
  onChange: (html: string, text: string) => void;
  placeholder?: string;
  className?: string;
  autoFocus?: boolean;
  /** The text is what the user already wrote (a reopened reply): they go on at its end, not before it. */
  cursorAtEnd?: boolean;
  /** Pictures pasted as files. The text cannot hold them; left out, they are refused by saying nothing. */
  onPictures?: (files: File[]) => void;
  /** Whom an "@" in the text can name, and who is told. Left out, an "@" is only a character. */
  mentions?: Mentions;
}

/** One button of the format bar. `keys` is its shortcut's letter: TipTap binds them all with the platform's modifier. */
function ToolbarButton({ onClick, isActive = false, disabled = false, children, title, keys }: {
  onClick: () => void;
  isActive?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
  title: string;
  keys?: string;
}) {
  return (
    <IconButton
      tooltip={title}
      shortcut={keys && `${MOD_KEY}+${keys}`}
      icon={children}
      onClick={onClick}
      disabled={disabled}
      pressed={isActive}
      size="sm"
      variant="bare"
      className={`rounded transition-colors ${
        isActive
          ? 'bg-primary text-primary-foreground'
          : 'hover:bg-accent text-muted-foreground hover:text-foreground'
      } ${disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
    />
  );
}

// Toolbar Divider
function ToolbarDivider() {
  return <div className="w-px h-6 bg-border mx-1" />;
}

// Main Toolbar Component
function Toolbar({ editor, barRef }: { editor: Editor | null; barRef: RefObject<HTMLDivElement | null> }) {
  /** The address of the link the cursor is in, while the dialog asks for a new one; '' for a new link. */
  const [linkAsked, setLinkAsked] = useState<string | null>(null);

  if (!editor) return null;

  const setLink = (href?: string | null) => {
    setLinkAsked(null);
    const change = editor.chain().focus();
    if (href === undefined) change.run();
    else if (href === null) change.extendMarkRange('link').unsetLink().run();
    // Nothing chosen that could become the link: the address is its text.
    else if (editor.state.selection.empty && !editor.isActive('link')) {
      change.insertContent({ type: 'text', text: href.replace(/^mailto:/, ''), marks: [{ type: 'link', attrs: { href } }] }).unsetMark('link').run();
    } else change.extendMarkRange('link').setLink({ href }).run();
  };

  return (
    // Stays in view while a long message scrolls under it, so it needs a ground of its own.
    // One pixel of that lies over the edge: on a screen scaled to 125 % or 175 % the bar
    // and the edge are rounded apart, and text showed between them.
    <div ref={barRef} className="sticky -top-px pt-px z-10 bg-background">
    <div className="flex items-center gap-0.5 px-2 py-1.5 border-b border-border bg-muted/30 flex-wrap">
      {/* Undo/Redo */}
      <ToolbarButton
        onClick={() => editor.chain().focus().undo().run()}
        disabled={!editor.can().undo()}
        title="Undo"
        keys="Z"
      >
        <Undo className="h-4 w-4" />
      </ToolbarButton>
      <ToolbarButton
        onClick={() => editor.chain().focus().redo().run()}
        disabled={!editor.can().redo()}
        title="Redo"
      >
        <Redo className="h-4 w-4" />
      </ToolbarButton>

      <ToolbarDivider />

      {/* Text Formatting */}
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleBold().run()}
        isActive={editor.isActive('bold')}
        title="Bold"
        keys="B"
      >
        <Bold className="h-4 w-4" />
      </ToolbarButton>
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleItalic().run()}
        isActive={editor.isActive('italic')}
        title="Italic"
        keys="I"
      >
        <Italic className="h-4 w-4" />
      </ToolbarButton>
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleUnderline().run()}
        isActive={editor.isActive('underline')}
        title="Underline"
        keys="U"
      >
        <UnderlineIcon className="h-4 w-4" />
      </ToolbarButton>
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleStrike().run()}
        isActive={editor.isActive('strike')}
        title="Strikethrough"
      >
        <Strikethrough className="h-4 w-4" />
      </ToolbarButton>

      <ToolbarDivider />

      {/* Alignment */}
      <ToolbarButton
        onClick={() => editor.chain().focus().setTextAlign('left').run()}
        isActive={editor.isActive({ textAlign: 'left' })}
        title="Align Left"
      >
        <AlignLeft className="h-4 w-4" />
      </ToolbarButton>
      <ToolbarButton
        onClick={() => editor.chain().focus().setTextAlign('center').run()}
        isActive={editor.isActive({ textAlign: 'center' })}
        title="Align Center"
      >
        <AlignCenter className="h-4 w-4" />
      </ToolbarButton>
      <ToolbarButton
        onClick={() => editor.chain().focus().setTextAlign('right').run()}
        isActive={editor.isActive({ textAlign: 'right' })}
        title="Align Right"
      >
        <AlignRight className="h-4 w-4" />
      </ToolbarButton>

      <ToolbarDivider />

      {/* Lists */}
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleBulletList().run()}
        isActive={editor.isActive('bulletList')}
        title="Bullet List"
      >
        <List className="h-4 w-4" />
      </ToolbarButton>
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleOrderedList().run()}
        isActive={editor.isActive('orderedList')}
        title="Numbered List"
      >
        <ListOrdered className="h-4 w-4" />
      </ToolbarButton>

      <ToolbarDivider />

      {/* Block Elements */}
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleBlockquote().run()}
        isActive={editor.isActive('blockquote')}
        title="Quote"
      >
        <Quote className="h-4 w-4" />
      </ToolbarButton>
      <ToolbarButton
        onClick={() => editor.chain().focus().toggleCodeBlock().run()}
        isActive={editor.isActive('codeBlock')}
        title="Code Block"
      >
        <Code className="h-4 w-4" />
      </ToolbarButton>
      <ToolbarButton
        onClick={() => editor.chain().focus().setHorizontalRule().run()}
        title="Horizontal Rule"
      >
        <Minus className="h-4 w-4" />
      </ToolbarButton>

      <ToolbarDivider />

      {/* Links */}
      <ToolbarButton
        onClick={() => setLinkAsked(editor.getAttributes('link').href ?? '')}
        isActive={editor.isActive('link')}
        title={editor.isActive('link') ? 'Edit Link' : 'Add Link'}
      >
        <LinkIcon className="h-4 w-4" />
      </ToolbarButton>
      {editor.isActive('link') && (
        <ToolbarButton
          onClick={() => editor.chain().focus().unsetLink().run()}
          title="Remove Link"
        >
          <Unlink className="h-4 w-4" />
        </ToolbarButton>
      )}
      {linkAsked !== null && <LinkDialog address={linkAsked} onDone={setLink} />}
    </div>
    </div>
  );
}

/** Room between the format bar and the line with the cursor. */
const ROOM_UNDER_BAR = 8;

/**
 * How far from each edge of the scrolling area the cursor's line has to stay. The
 * format bar lies over the top of that area, and the editor, which scrolls to its
 * very edge, put the line one writes in under it. Read when it scrolls, because the
 * bar takes a second row where the window is narrow.
 */
const clearOfBar = (bar: RefObject<HTMLDivElement | null>, others: number) => ({
  get top() { return (bar.current?.offsetHeight ?? 0) + ROOM_UNDER_BAR; },
  right: others,
  bottom: others,
  left: others,
});

export function RichTextEditor({
  content,
  onChange,
  placeholder = 'Compose your message...',
  className = '',
  autoFocus = false,
  cursorAtEnd = false,
  onPictures,
  mentions,
}: RichTextEditorProps) {
  const barRef = useRef<HTMLDivElement>(null);
  const takePictures = useRef(onPictures);
  takePictures.current = onPictures;

  // Force re-render when editor state changes (for toolbar active states)
  const [, forceUpdate] = useState(0);
  const [picturesHeld, setPicturesHeld] = useState(false);

  const { extension: mentionExtension, list: mentionList } = useMentionList(mentions);

  // Memoize extensions to prevent duplicate extension warnings
  const extensions = useMemo(() => [
    StarterKit.configure({
      heading: {
        levels: [1, 2, 3],
      },
      // Added below with our own settings; twice, each is warned about and handled twice.
      link: false,
      underline: false,
    }),
    Link.configure({
      openOnClick: false,
      HTMLAttributes: {
        class: 'text-primary underline',
      },
    }),
    ComposerImage,
    QuotedMessage,
    ...composerTable,
    TextAlign.configure({
      types: ['heading', 'paragraph'],
    }),
    Underline,
    TextStyle,
    Color,
    Placeholder.configure({
      placeholder,
    }),
    mentionExtension,
  ], [placeholder, mentionExtension]);

  const editor = useEditor({
    extensions,
    content,
    immediatelyRender: false, // Prevent SSR/double-render issues
    editorProps: {
      scrollThreshold: clearOfBar(barRef, 0),
      scrollMargin: clearOfBar(barRef, 5),
      transformPastedHTML: withoutPastedEmbeddedPictures,
      transformPasted: withTableLines,
      handlePaste: (_view, event) => {
        const pictures = takePictures.current ? pastedPictures(event.clipboardData) : [];
        if (pictures.length === 0) return false;
        takePictures.current?.(pictures);
        return true;
      },
      attributes: {
        class:
          'prose prose-sm max-w-none dark:prose-invert focus:outline-none min-h-[200px] px-4 py-3',
      },
    },
    onUpdate: ({ editor }) => {
      const html = editor.getHTML();
      const text = editor.getText();
      setPicturesHeld(hasHeldPictures(html));
      onChange(withHeldPictures(html), text);
    },
    onSelectionUpdate: () => {
      // Force toolbar re-render when selection changes
      forceUpdate((n) => n + 1);
    },
    onTransaction: () => {
      // Force toolbar re-render on any transaction (includes formatting changes)
      forceUpdate((n) => n + 1);
    },
  });

  // Update content when it changes externally
  const opened = useRef<Editor | null>(null);
  useEffect(() => {
    if (!editor) return;
    const opening = opened.current !== editor;
    opened.current = editor;
    const shown = editor.getHTML();
    setPicturesHeld(hasHeldPictures(shown));
    // No text at all and an empty paragraph are the same message.
    if ((content || EMPTY_EDITOR_HTML) === withHeldPictures(shown)) return;
    // What a message opens with is nothing to undo; a text put in its place later (Polish) is.
    const put = editor.chain().setContent(content);
    (opening ? put.setMeta('addToHistory', false) : put).run();
  }, [content, editor]);

  // Without the focus: whoever opens the composer decides where that goes.
  useEffect(() => {
    if (editor && cursorAtEnd) editor.commands.setTextSelection(editor.state.doc.content.size);
  }, [editor, cursorAtEnd]);

  // Auto-focus the editor when mounted
  useEffect(() => {
    if (!editor || !autoFocus) return;
    // Small delay to ensure DOM is ready. Clear on unmount so the callback
    // can't fire focus() against a torn-down editor if compose closes fast.
    const timer = setTimeout(() => {
      editor.commands.focus('start');
    }, 100);
    return () => clearTimeout(timer);
  }, [editor, autoFocus]);

  return (
    // `clip`, not `hidden`: a hidden overflow would be the box the format bar sticks to.
    <div className={`border border-border rounded-md overflow-clip bg-background ${className}`}>
      <Toolbar editor={editor} barRef={barRef} />
      {picturesHeld && (
        <p className="px-4 py-1.5 text-xs text-muted-foreground border-b border-border">
          Pictures in the quoted message are not loaded here, so its sender is not told. They are part of your message.
        </p>
      )}
      <EditorContent
        editor={editor}
        className="[&_img[data-remote-src]]:min-w-24 [&_img[data-remote-src]]:min-h-8 [&_img[data-remote-src]]:border [&_img[data-remote-src]]:border-dashed [&_img[data-remote-src]]:border-border"
      />
      {mentionList}
    </div>
  );
}

export default RichTextEditor;
