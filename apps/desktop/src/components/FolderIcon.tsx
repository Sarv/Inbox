import { Archive, Ban, ChevronRight, FileText, Folder, Inbox, Mail, Send, Star, Trash2 } from 'lucide-react';
import type { JSX } from 'react';

import { classifyFolder, type ClassifiableFolder, type StandardFolderType } from '../config/folder-mapping';

const ROLE_ICONS: Record<StandardFolderType, JSX.Element> = {
  inbox: <Inbox className="h-4 w-4" />,
  sent: <Send className="h-4 w-4" />,
  drafts: <FileText className="h-4 w-4" />,
  archive: <Archive className="h-4 w-4" />,
  trash: <Trash2 className="h-4 w-4" />,
  spam: <Ban className="h-4 w-4" />,
  starred: <Star className="h-4 w-4 text-yellow-500" />,
  important: <ChevronRight className="h-4 w-4 text-yellow-500 fill-yellow-500" />,
};

/**
 * A sidebar folder's icon, Gmail style. It goes by the folder's role, the same
 * rule that names it and that decides what opening it lists, never by a word in
 * its name: "Gesendet" is the Sent folder, and "Absent" and "Startups" are not.
 */
export function FolderIcon({ folder }: { folder: ClassifiableFolder }): JSX.Element {
  // Some servers put every folder under the inbox: "INBOX.Sent".
  const role = classifyFolder(folder) ?? classifyFolder({ path: folder.path.replace(/^inbox\./i, '') });
  // Gmail's archive is All Mail, which holds more than was archived.
  if (role === 'archive' && (folder.specialUse === '\\All' || /(^|\/)all mail$/i.test(folder.path))) return <Mail className="h-4 w-4" />;
  return role ? ROLE_ICONS[role] : <Folder className="h-4 w-4" />;
}
