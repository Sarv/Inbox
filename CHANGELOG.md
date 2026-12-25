# Changelog

All notable changes to Sarv Inbox are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Antivirus has its own place: Security → Antivirus.** It takes the place of
  the "Attachment scanning" tab and is shown while the antivirus extension is
  on. Choose a mailbox and **Sign in with Sarv**, the same browser sign-in as in
  onboarding, review the scanner's privacy terms and turn scanning on. The same
  tab lists the mailboxes that are scanned, changes them, tests the connection,
  shows why the last scan failed, brings back warnings you hid and turns
  scanning off. "Set up antivirus" on an attachment warning, and "Configure
  scanner" in the scan panel, open it. The old setup window, and its form for
  typing a scanner address and key, are gone; a scanner you already set up that
  way keeps working.
- **The antivirus extension comes switched on.** Every profile gets it once, but
  it sends nothing, warns about nothing and blocks nothing until you sign in
  under Security → Antivirus, so attachments open exactly as before until then.
  If you had switched it off, it stays off; if you remove it, it does not come
  back.
- **You can change a contact's name.** Open the contact and click the pencil
  next to the name. Your name for them is used in Contacts, in the To field and
  in search, exactly as you typed it, and no email can replace it. Empty the
  field to go back to the name from their email.
- **Search says where it looks, and you choose.** Beside the search box stands
  the place that is searched: the folder you have open, all your inboxes, or all
  mail. Pick **All mail** and the search runs there at once. When nothing is
  found, the list says where it looked and offers **Search all mail**.
- **"Search server" looks in all your mail.** With **All mail** chosen, the
  button goes through your folders on the mail server one after another, says
  which one it is at, and names the folder where it found something. Before, it
  asked only about the Inbox. The search the app starts by itself still asks
  about one folder, and says how many were not searched there. Drafts, Spam and
  Trash are left out, as in every search of all mail.
- **`in:`, `label:` and `from:me` find what they name.** `in:sent`, `in:trash`
  or the name of any folder searches that folder instead of the one that is
  open, whatever your mail provider calls it. `label:` finds a label or category
  in all your mail. A label or a folder inside another one is found by its own
  name; when several have that name, you see the mail of all of them, and the
  full name of a folder searches only that folder. `from:me` finds what you sent
  from any of your accounts' addresses. The folder menu in Advanced Search does
  the same. If no folder or label has that name, the search says so.
- **Sort by newest or by priority.** Settings → Inbox has a "Sort by" choice.
  While your list is in priority order, "Sorted by priority" is shown above it,
  with a button that puts the newest mail first.
- **"Hide signatures in messages"** is now a setting under Settings → Inbox. It
  is about List view; Chat view leaves signatures out by itself. If you had
  changed it before, your choice is kept. In plain-text mail, the text below the
  standard signature mark (two dashes and a space on a line of their own) is
  folded behind "Show signature". A plain "--" between two parts of a text hides
  nothing, and quoted mail keeps its own signatures.
- **Recipients see your name.** Mail from Sarv Inbox showed only your address,
  and each mail app made up a name from it. It now carries a name, and so does
  the copy in Sent. Set it for each account under Settings → Accounts, "Name
  shown to recipients". Left empty, a personal address uses your Full Name, a
  shared address such as support@ shows no name, and nothing is ever made up
  from the part before the @. Every writing box shows what recipients will see.
- **Removing an account says what is lost with it.** The question now names the
  scheduled, waiting and failed messages that will be deleted without being
  sent, those you have not finished writing, and the filters, labels, snoozed
  conversations and follow-ups that go too, with a button to open the Outbox
  first. If they cannot be counted, it says so.
- **See what the AI marked as read.** The AI dashboard has "Show the N mails AI
  marked as read", for the account on screen, so you can check them and open any
  you missed. It covers what the app recorded since version 1.5.0; a mail you
  marked unread again, deleted, reported as spam or snoozed is not listed.
- **"AI thinks this may be spam."** When the AI takes a mail in your Inbox for
  spam, the opened email now says so, in List view and in Chat view, with **Move
  to Spam** and **Not spam**. Your answer is remembered for that email.
- **Mail that looks like spam but stays where it is has a mark in the list.**
  For example mail you had starred or opened before its text was checked. Point
  at the mark to read what it means; the open mail says why.
- **Calendar reminders by default.** New events, meetings you accept, and
  meetings from a colleague or someone you have written to now remind you 10
  minutes before, also those that came with the first sync. Choose another time,
  or None, in Calendar → Working hours & preferences. An invitation from a
  stranger does not remind you until you accept it. Meetings you accepted before
  the update get the reminder once; a meeting you set to None stays silent.
- **Clicking an event shows it instead of opening a form.** The new view has the
  title, time, place, organizer, your answer, notes and an "Open email" button
  that goes to the invitation. "Edit" opens the form.
- **Join a meeting with one click.** An event or invitation with a Google Meet,
  Zoom, Microsoft Teams, Webex, Zoho Meeting, GoTo or Jitsi link has a Join
  button. The warning that names the site before a link opens stays.
- **Remind me again in 5 or 15 minutes**, in the event a reminder opens.
- **Private notes on a meeting someone else organizes.** They are never sent to
  the organizer, and they stay when the meeting changes. An exported calendar
  leaves them out, so you can share the file, and importing it again keeps the
  notes you have.
- **Pick a time zone from a list.** Type a city to find it. If no place or
  several fit what you typed, the form says so, and the event is not saved until
  you choose. Zones have their current names, so India is Asia/Kolkata.
- **Ctrl+A (⌘A on a Mac) ticks every conversation on the page.** Escape unticks
  them. In a text field, and inside an email, it selects text as before.
- **A key or button that has nothing to do says why.** "This mail is already in
  Trash", "A draft cannot be archived" and similar sentences appear at the
  bottom of the window for a few seconds, instead of nothing happening.
- **What you are writing survives quitting, updating and a crash.** Sarv Inbox
  now keeps every open message on this computer within seconds of a pause: the
  text, the people in To, Cc and Bcc, the subject, the account and your send
  options. If the app closes before you send or save it, the next start says
  "You have an unsent message" with **Restore** and **Discard**. A message that
  will be encrypted is kept locked with your system keychain, or not at all, and
  you are told. Attached files come back from the saved draft; if one, or a
  large picture inside the text, could not be kept, the app says so when you
  restore.
- **Send waits for encryption keys.** With "Encrypt automatically" on, a message
  sent right after you typed the address went out readable, because the key had
  not been found yet. Send now says "Checking encryption keys…" and goes out as
  soon as it knows. When there is no answer within ten seconds, or the lookup
  fails because you are offline or a key server is down, it asks: **Keep
  waiting** or **Send without encryption**. Without your answer it goes out
  unencrypted only when the lookup found that a recipient has no key. If you do
  not encrypt automatically, nothing changes.
- **A reply can have Bcc people.** Press Cmd/Ctrl+Shift+B in a reply box. A
  reply reopened from Drafts shows the ones it had.
- **Every folder is in the sidebar.** Folders such as "Archive" and "Important"
  were left out on servers other than Gmail, and only a search found the mail in
  them. Only a second name for a folder that is listed already is left out. A
  second folder of a kind, such as "Archives" beside "Archive" or "Sent Items"
  beside "Sent", is there from its first sync on, and has its own name in the
  sidebar, above its list, beside the search box and in Advanced Search.
- **Search by size counts attachments.** `larger:` and `smaller:` look at the
  whole message with its files, not only at its text.
- **The folder menu is quicker with the keyboard.** When you move or copy mail,
  type a few letters and press Enter to take the first match, or pick one with
  the arrow keys. Folders have the names the sidebar gives them.
- **"Later today" when you snooze.** The snooze menu now has the same choices
  and the same date and time fields as Send later. "Next week" brings the mail
  back on Monday morning.
- **Mail that comes back from a snooze tells you.** One notification says who it
  is from; when several come back together, it says how many.
- **Snoozed shows all your accounts** when you open it from All Inboxes, with
  the mail that comes back first at the top, and the newest first when several
  come back at the same time. From the Inbox of one account it shows that
  account's.
- **"Delete forever" in the open mail.** The toolbar and the menu of a mail that
  is in Trash offer it beside Restore, also when you opened it from a search in
  All Inboxes. It asks first, and leaves the rest of the conversation, the
  messages that are not in Trash, alone.
- **Pictures: once, or always from this sender.** "Load images" in an open mail
  now asks which you mean: **Only this time** or **Always from this sender**. In
  Chat view a note says when a sender was remembered, with Undo. Security keeps
  the list of senders you allowed.
- **See a picture at its real size.** "Actual size" in the attachment viewer now
  lets you scroll to every corner of a large picture.
- **The full date on hover.** Point at the date of a message to see the weekday,
  the date, the year and the time.
- **You can see what a reply or a forward will quote and sign.** The writing box
  shows the signature as it will be sent and the quoted message under it, in the
  dark theme too, and leaves the room to your own text.
- **Mails you answer or forward are marked on the server.** Webmail and your
  phone now show them as answered or forwarded, as they do for other mail apps.
  A mail you answer while offline is marked when the connection is back.
- **A question before a very large message goes.** Above 25 MB many mail
  services refuse a message, so the app asks first. If your own mail server says
  how much it takes and the message is larger, it is not sent at all: the
  writing box opens again with everything in it and tells you the limit.
- **A pasted picture becomes an attachment, and the writing box says so.** It
  used to vanish without a word.
- **Extensions hear of the mail you send.** Extensions that learn whom you write
  to, such as VIP Senders, now see mail sent from the app and older mail as your
  Sent folder comes in. Before, only mail you received was counted.
- **Set up sending from the Outbox.** A message that waits because its account
  has no sending settings now says so, with a **Set up sending** button. It used
  to promise that the message would be sent once the account was connected.
- **Color, All Inboxes and notifications for each account.** Open an account
  under Settings → Accounts to give it a color, leave its mail out of All
  Inboxes, or keep it from notifying you. All Inboxes always keeps at least one
  account: when you remove the last one in it, another takes its place.
- **Check sending.** An account's page now says whether mail can be sent:
  "Connected", "Not checked yet" or "Cannot send" with the reason in plain
  words. **Check sending** asks the outgoing server at once. Mail you send while
  the page says "Cannot send" waits in the Outbox and goes out once the sign-in
  works again. A message whose sign-in is refused while it is being sent is
  marked as failed there, and **Retry** sends it again.
- **Folders are grouped.** Settings → Folders lists the mail folders first, then
  your own folders, then the folders of the AI's categories.
- **Settings leads to the calendar's preferences.** A button under Settings →
  General opens them in the calendar, where they stay.
- **A click beside an open event closes it**, and so does Escape, wherever you
  clicked before. When you have changed something in the form, the app asks
  first. **Cancel** closes the form at once.
- **Add a category in its own window, with any name.** The window covers the
  app, closes with Escape and asks before it throws away what you typed. A name
  in Hindi, Chinese or any other script works. A name that is taken, or that
  belongs to a built-in category, is refused with a sentence, instead of
  replacing that category.
- **Restore a built-in category.** One you changed has "Restore original" in AI
  → Categorization.
- **An answer of Inbox Agent that names no source says so.** "Not from your
  mail: the AI wrote this without a source." stands under it, also beside a
  change it prepared.
- **An approval that waits is shown outside Inbox Agent.** While a change waits
  for your answer, a line at the foot of the window says "Awaiting your approval"
  in every view, until you answer or it expires. A click opens the chat it is in,
  at the change itself, and you can put the line away until there is something
  new. It has a place of its own and covers nothing. Under the answer it says
  that nothing has been changed yet, whatever the AI wrote.
- **An extension that keeps failing is marked.** After three failures since it
  started, its row on the Extensions page stops showing green and says how often
  it had problems, and when last.
- **"Move to Spam" under Security → Spam.** Mail that was marked as spam but
  still stands in your Inbox is counted by itself and can be moved there with
  one click. As with every "Spam" button, that also blocks the sender. Marked
  mail that is in Trash or another folder is counted apart.
- **A damaged accounts file no longer looks like a new installation.** Your
  accounts, saved sign-ins, settings, local calendars, Inbox Agent chats and
  OpenPGP keys are in one file. If it was damaged or gone, Sarv Inbox used to
  open as if you had never set it up. It now says so before anything else
  happens, names what the file holds, and offers the last backup, with its date
  and the number of accounts in it. An account you removed after that backup
  stays removed, and accounts whose sign-in is newer than the backup may ask you
  to sign in again. The damaged file is not deleted; the message says where it
  is.
- **Accounts that a restored backup does not have can be added again.** After
  you went back to a backup of your accounts, or started without one, Sarv Inbox
  names the accounts that are missing: above your mail, in the account switcher
  and under Settings → Accounts. **Add this account again** opens the form
  filled in; after your password the account is back with its mail on this
  computer, its name, color and notification choices. "Remove for good" deletes
  that copy instead. Before, the window went on listing such an account and
  showed the mail of another account under its name.
- **A damaged mailbox can be built again.** If the mail of one account cannot be
  read on this computer, Sarv Inbox names the account, lists what exists only
  here (labels and categories, snoozed conversations, filters, reminders,
  messages in the Outbox and drafts that are not on the server) and offers to
  download the mail again. Nothing happens until you agree, the other accounts
  keep working, and the damaged file is kept and shown to you; it is deleted
  when you remove the account. A message you are writing is asked about before
  the app restarts. If the problem is the key and not the file, it says that
  instead and offers no rebuild.
- **You are told when a mailbox was missing.** If the file with the mail of an
  account, or the contact list, was gone or empty, Sarv Inbox made a new one
  without a word. It now names the account, lists what was only in the old file
  (labels, filters, snoozed conversations, scheduled messages and so on) and
  says which folder to restore if you have a backup of your computer.
- **"Updating your mailbox".** When a new version has to change a large mailbox,
  a small window says so until every mailbox is done. Before, nothing was on
  screen, and clicking the icon again could stop the work and start it over.
- **Settings and New Message are in the menu.** **Cmd+,** (Ctrl+,) opens the
  settings and **Cmd+N** (Ctrl+N) a new message. On a Mac they also work when
  the window is closed.
- **Confirm somebody's OpenPGP key.** Settings → Encryption has a "Confirm…"
  button beside a key that only came with an email. It shows the whole
  fingerprint to compare with the person, by phone or face to face. After that
  their signature is shown as "Signed".
- **"Install again" for an extension that is damaged.** An extension whose files
  are missing looked switched on and did nothing, also one with a panel. Its row
  now says that a part is missing, and one click puts it back; your settings for
  it are kept. The antivirus extension comes with the app, so the app mends that
  one itself when it starts.

### Changed
- **The `r` key follows "Default reply behavior".** `r` replied to everyone,
  whatever you had chosen under Settings → General. With the setting on Reply,
  which is the default, it now answers only the sender; with Reply all it
  answers everyone. Shift+R does the same in a window. `a` and Shift+A always
  answer everyone, `1` only the sender, and the Reply and Reply all buttons do
  what they say. The key hints on the buttons change with the setting. If you
  gave `r` or Shift+R a meaning of your own, it keeps it.
- **Deleting a conversation leaves your unsent answer in Drafts.** It went to
  Trash with the conversation. To delete the answer too, delete it in Drafts.
- **A draft is now also saved every 30 seconds while you keep typing.** It was
  saved only after a pause of ten seconds. A message with files is saved at most
  every two minutes, as before.
- **All Inboxes looks and works like Inbox.** It has the sections of your inbox
  type (Important and unread, Starred, Everything else, or the ones you chose),
  with the same order, counters, "Show up to", folding, full-page view and quick
  filters. Only two things differ: All Inboxes holds the mail of all your
  accounts, and each row carries its account's colour.
- **Without sections, both inboxes are one list with pages of whole
  conversations**, as many on a page as you set in Settings. All Inboxes used to
  show 100 whatever you had set, and Inbox counted messages, not conversations.
- **Priority order only when you choose it.** Smart Prioritize was on by default
  in older versions and could put yesterday's mail above today's. It is now off
  until you choose Settings → Inbox → Sort by → Priority. If you had chosen it
  yourself, choose it once more. It then orders both inboxes, inside their
  sections too.
- **Move and Copy from All Inboxes take the messages in the Inbox**, as in
  Inbox, not the ones you sent or already filed in the same conversation.
- **AI Assist learns from your stored mail once a day.** What you did with your
  mail, and how you greet and sign off to each person, used to be worked out
  again at every start, after every sync and after every email you sent, and the
  app stood still for a second or more each time. It now happens once a day at
  most, for each of your accounts, in small pieces while you go on working.
  People you have not written to since are left as they are, and nothing it
  learned before is lost.
- **Contact categories follow new mail, not every opening of Contacts.** New
  mail is taken into account within a minute, as before. Mail you moved or
  deleted is taken into account within a day, or at once with "Review
  categories" or Scan.
- **The app asks your own mail server whether it is connected, and nobody
  else.** Before each reconnect it used to contact `www.google.com` first. That
  check is gone.
- **Refresh always does something.** Cmd/Ctrl+R, the refresh button and "Sync
  now" try to connect first when there is no connection, and say so when the
  server could not be reached. A sync you asked for that fails is shown at once.
- **New installations show the newest mail first.** They used to start in
  priority order. If you already use Sarv Inbox, your order stays as it is.
- **Search never asks the AI.** Dates, sizes and words such as `is:unread` are
  read on your computer. A word with a colon that is no filter, such as "Re:
  invoice", used to go to your AI provider; it is now searched for as text.
- **No more signature check by AI.** After every sync and for every new email,
  the app sent recent mail to your AI provider to find its signature, and used
  nothing of the answer. Both checks are gone, and so is the Signatures tab in
  the AI settings.
- **A message that cannot reach the mail server waits instead of failing.** With
  no network, or a server that does not answer, a message used to be given up on
  after about eight minutes. It now stays in the Outbox, which says why it
  waits. While the app runs it is tried again at least every 15 minutes, as soon
  as its account is connected again, also when you are looking at another one,
  and about a minute after your network is back. It stops only after 3 days,
  also when Sarv Inbox could not connect to the server at all. When a scheduled
  or waiting message is given up on, a system notification tells you. Retry in
  the Outbox starts again with all its tries. A message whose connection broke
  while it was being sent keeps the old limit, so it is not sent over and over.
- **Send later says when it works.** The menu and the Scheduled list now say
  that Sarv Inbox must be running and the computer awake at that time, and that
  otherwise the message is sent when you next open the app. After you choose a
  time, the app says when the message will go, and Undo is offered only while it
  can still take the message back.
- **A space in the To field no longer ends a name.** Type "Priya Rao" to look
  her up; a space, comma or semicolon adds an address only once it is complete.
- **Nothing appears on your mail server unless you ask for it.** Showing your AI
  categories in other mail apps ("Mirror AI categories to my mailbox" in
  Settings → General) is now off for a new installation. If you already use it,
  it stays as you set it. When it is on, a label or folder is created with the
  first mail filed into it; no empty "Sarv Inbox" folders are created any more.
  Choosing a category by hand never makes a folder there; on Gmail that email
  still gets its label. While AI Assist is off, nothing is mirrored; switching
  it on or off counts at once.
- **The security shield confirms a sender only when DMARC does.** A message
  whose SPF and DKIM checks passed, from a domain with no DMARC result, was
  shown as confirmed, although both checks can pass for a domain that is not the
  sender's. The shield now says "Unverified" there, and names DMARC only when
  your mail server recorded a DMARC result. Real warnings are unchanged.
- **"Download message" saves the original email, attachments included.** The
  saved .eml used to be rebuilt from the text on screen, without its
  attachments. It is now the message exactly as your mail server has it, so it
  opens in any other mail app. The account must be connected; if it is not, Sarv
  Inbox says so and offers to try again. The file gets the same "downloaded from
  the internet" mark as an attachment, and when attachment scanning is on, every
  file inside is scanned first, the pictures in the text included. The text of
  the message is not sent to the scanner. If a file cannot be scanned, or the
  message is encrypted with OpenPGP, the message is not saved.
- **"Show original" shows the original or says why it cannot.** It no longer
  shows a rebuilt imitation, and it works for messages of every account in All
  Inboxes.
- **"Report phishing" is gone from the message menu.** It never did anything.
  Use "Report spam".
- **The AI no longer marks mail as read by itself.** "Auto-mark as read" was on
  from the start, and it learned from you reading mail, so it hid exactly the
  mail you read most. It is now off for everybody, once; you can switch it on
  again under AI → Email Agent. It then learns only from mail you
  archive or delete without opening, never from mail you read, here or on
  another device, and never from what it did itself.
- **The AI needs more evidence before it does anything by itself.** An automatic
  action now needs at least five different emails you handled that way, and
  never touches mail that is starred, has an attachment or comes from a VIP, a
  colleague or a conversation you just answered. It no longer deletes mail or
  files it as spam on its own at all.
- **Auto-send answers only the sender, and only people you have written to
  before.** For somebody you never wrote to, or only forwarded mail to, for a
  reply to everybody, and for a reply that would go to another address than the
  sender's, you always get a draft to check, however sure the AI is. Mail that
  failed sender authentication normally gets no AI draft at all. An answer the
  app sent by itself does not count as you having written to somebody.
- **Auto-send answers only mail that arrives after you switch it on.** Within
  seconds of switching it on, it answered mail that had been lying there for
  days. Older mail, and mail that is more than a day old when it reaches the
  app, gets a draft at most. The text beside the switch says so.
- **"Important only" notifications work without AI.** With AI Assist off, no AI
  provider, a filter that keeps the AI away, or an AI that gave no answer, new
  unread mail in your Inbox now notifies you. Mail that is already read, or that
  your own filter marked as read or moved out of the Inbox, never does.
- **Filters leave mail in Sent, Drafts, Trash and Spam alone.** A filter such as
  "From contains sarv, move to Work" also moved your own sent mail out of Sent,
  and could bring deleted mail or spam back. Filters now act on mail you
  received, both when it arrives and when you apply a filter to existing mail,
  and the number of matching emails counts only that mail.
- **A filter with a Body condition says what it can do.** New mail arrives
  without its text, so such a filter could move or mark mail it knew nothing
  about, for example with "Body does not contain unsubscribe". It now waits: if
  all conditions must match, it does nothing to new mail; if any may match, new
  mail is judged by the other conditions. The form says so. "Skip AI checks"
  works as before, and so does applying the filter to existing mail whose text
  is on this computer.
- **"Delete forever" is asked only for mail that is in Trash.** Everywhere else
  Delete moves mail to Trash.
- **Calendar times are in your own time zone everywhere**: in the event, the
  form and the reminder. When the organizer's clock reads differently, the event
  also says "Organizer time: 10:30 Europe/Vilnius". That line is left out when
  the invitation is written in UTC, as most are wherever the organizer is.
- **For a meeting from an invitation you change only what is yours**: the
  reminder, the calendar, "Show as busy" and your private notes. The title, time
  and place are the organizer's.
- **A new event starts at the next free half hour** instead of 9:00. When you
  move its start, the end moves along, so the event keeps its length.
- **Month view shows more of each title.** The time comes first, long titles use
  the free lines of the day, and pointing at an event shows all of it. The grey
  half hour under the pointer in day and week view now says what a click does:
  "+ New event" with the time.
- Deleting an event that does not repeat asks "Delete this event?".
- **Mail keys work only in Mail.** `d`, `e`, `r` and the other keys that change
  mail did so in every section: with an email open behind it, `d` in Calendar
  deleted that email instead of showing the day. They now act only in Mail, or
  on an email you opened from an Inbox Agent answer, and never while a dialog or
  the Advanced Search window is in front, while a menu is open, or while you are
  in a message you are writing. `?`, `c` and `g` followed by a letter work in
  every section except the Inbox Agent, where what you type belongs to the chat
  until you open an email from an answer.
- **Archive and Report spam take only the mail you received,** and take it where
  it is filed. Your own replies stay in Sent and an unfinished reply stays in
  Drafts. In a folder they take what is in that folder. In All Email, Starred, a
  label or a search they take what is in the Inbox, and when nothing of the
  conversation is there, what you filed in another folder; before, they answered
  that nothing there can be archived. If only some of the ticked conversations
  could be taken, you are told how many. Delete still takes your sent copies
  along. In Trash and in Spam, every action takes only the messages that are
  there.
- **Archived mail stays in All Email, Starred, labels and searches of all
  mail,** because it still belongs there. It used to vanish from the list and
  come back later. A short message says that it was archived. The same goes for
  mail you move to another folder.
- **After you archive, delete or move mail, the highlight goes to the next
  conversation** instead of disappearing.
- **Move and Copy in an open conversation take the whole conversation,** not
  only its oldest message, and removing a label takes it off every message of
  it.
- **`g` cannot be chosen as a shortcut,** because it starts the "g then i" keys.
  Settings says so when you try. Keys you chose before are kept.
- **Closing the window no longer ends anything.** On a Mac, closing the window
  keeps the message you were writing, and new mail goes on arriving until the
  computer goes to sleep. After that it arrives once you open the window again.
- **Quitting sends what you already sent.** A message still in its Undo time
  when you quit goes out before the app closes, and one being sent gets up to
  two seconds to finish. If you are offline it goes out at the next start.
  Quitting still takes no longer than about three seconds. The app asks before
  it quits only when a message you are writing could not be kept.
- **A message keeps the account it was started in.** Switching account while you
  write no longer changes who it is from, its signature or its text. With
  several accounts the window for a new message shows the sending account.
- **A forward no longer counts as a reply.** Forwarding used to remove the
  unsent reply draft of that conversation and mark the mail as answered.
- **Closing a mail takes you back to its place in the list**, with that mail
  highlighted. Escape closes the mail first, and the search only after that.
- **"Mark as unread" marks one message**, the newest one you received. That is
  enough to make the conversation unread; before, every message of it was
  marked, your own replies too.
- **A quick filter never narrows a search.** If "Unread" was on when you
  searched, the results left out read mail without saying so.
- **The search box shows the search you see.** It keeps the text when you come
  back from another page, and a suggestion finishes the word you are typing.
- **The quick filter "Unlabelled" is now called "Not sorted by AI"**, which is
  what it always meant.
- **Deleting a label is complete.** The label is taken off your emails, so a new
  label of the same name starts empty, and out of the filters that use it. The
  question names those filters; one that does nothing else is switched off. No
  email is deleted. If you were looking at the label, the Inbox opens.
- **Snoozed mail is out of the way until its time.** It is left out of Inbox,
  All Inboxes, the inbox sections, categories, Starred, folders and every count,
  after a restart too. Search and Snoozed still show it. If someone replies
  before then, the whole conversation comes back at once, and only once.
- **A mail that comes back is unread, on the server too, and on top of the
  list** at the time it came back, not weeks down at its old date. Its "Snoozed"
  mark goes when you open it.
- **Some names can no longer be given to a label**: those the app uses itself
  (such as Read or Starred), the usual names of Trash, Spam, Sent, Drafts and
  Archive in many languages (such as "Papierkorb" or "Corbeille"), the name of a
  category (such as "Needs Response"), or a folder you have. Such a label could
  hide your mail, mark it as read, or even take the place of your Trash on the
  mail server. A label that already has such a name stays, the Inbox Agent can
  still use it, and you can rename it.
- **The menu of an open conversation says what it acts on.** The items on the
  first message always worked on the whole conversation; now they say so:
  "Delete conversation", "Archive conversation", "Mark conversation as unread",
  "Report conversation as spam".
- **The time is shown for mail that is not from today.** An opened message reads
  "Dec 15, 4:05 PM (9 days ago)" for the last 30 days, and a mail from late
  yesterday says so in hours instead of "1 day ago". In a narrow window the part
  in brackets is left out, so that the name of the sender can be read; the full
  date is shown when you point at it.
- **The place of the open mail in its list is right.** "26 of 266" counts the
  whole folder, section or search, not only the page that is loaded, and is not
  shown for a mail that was not opened from the list. **Older** and **Newer**,
  and their keys, go on to the next page, and finish a section of the inbox
  before they go on to the next one. When the mail you are reading leaves the
  list, for example because you moved it on another device, they go on from its
  place. Before, the right arrow jumped to the first conversation of the list
  and marked it as read.
- **Beside the list, a mail you read with Older or Newer keeps its place** in
  its section until you pick another mail in the list, press Refresh or close
  the mail. A mail you pick in the list still leaves "Unread" when you pick the
  next.
- **The notice of new mail is below the toolbar**, so it no longer covers the
  buttons of the open mail just as you click them.
- **Discarding asks first in every writing box** once you have written or
  attached something. The bin of a reply deleted the text and its saved draft at
  once.
- **Send tells you why it cannot send.** The button, its menu and Cmd/Ctrl+Enter
  follow one rule: a recipient is missing, there is nothing to send yet, or
  "john" is not an email address. A message with only Cc or Bcc people, or with
  only a file, can be sent. A wrong address no longer closes the box and ends as
  a failed message in the Outbox.
- **Messages about sending appear inside the app,** at the lower right, with a
  button to the Outbox, in place of a system dialog. They go away when you open
  the Outbox.
- **The notes "Sending email..." and "Email deleted" stand beside the bar of
  icons.** They covered Settings and Security for as long as you could undo.
  When there are both, one stands above the other, and "u" takes back what you
  did last. What became of a message stands above the cards of the extensions,
  such as a sign-in code, which covered it.
- **Deleting a signature with text in it asks first**, and the accounts that
  used it go back to your default signature. They were left with none.
- **"No signature" as the default now means none.** Your first signature was
  added all the same.
- **The number beside Drafts is the number of your drafts**, and it is right as
  soon as one is saved or deleted. A draft no longer counts as unread mail.
- **The numbers beside the folders are counted again after an update**, so none
  is left over from the version before.
- **"Use Inbox by default" waits** until you have answered the card that gives
  you back an unsent message.
- **Restore puts mail back where it belongs.** A restored draft returns to
  Drafts and a restored sent email to Sent, instead of the Inbox. The button now
  says **Restore from Trash**. That also holds for mail you sent some time ago.
  Received mail goes back to the Inbox as before, and so does a scan or notice
  that a device sent you from your own address.
- **You can choose a category by hand on every account.** On an ordinary IMAP
  account, which has no place for categories on its server, your choice is kept
  on this computer, also while you are offline. It used to be refused with an
  error. Only Gmail with an app password still cannot: Google lets the app
  change categories only after a sign-in with Google, and the app now says so.
- **An action the server could not do is shown.** If a delete, a move or a star
  cannot be done because the email cannot be found, it is listed in the Outbox
  under "Failed actions" instead of ending without a word. Each entry names the
  action in plain words, the subject, the sender and the folder, and appears at
  once. The list has the failed actions of all your accounts, each with its
  address, and the number beside Outbox counts them. "Retry all" and "Discard
  all" reach every account.
- **A change you were told did not work is not kept for later.** When the server
  refuses a change to selected emails, the emails go back to how they were and
  nothing waits under "Failed actions" that "Retry all" would do later.
- **Discarding a failed action puts the email back as it is on the server.** The
  app kept showing the change the server had refused: a deleted email stayed in
  Trash here and in the Inbox everywhere else. This also works when you discard
  while offline; the email is put right when the server can be reached.
- **An email that answers two conversations joins them.** When a reply names
  emails of two conversations with the same subject, they become one, as long as
  the result has no more than 100 emails.
- **The Inbox always syncs.** "Don't sync" is no longer offered for it under
  Settings → Folders. If yours is switched off, you can still switch it back on.
  The page now also says that "Don't sync" takes a folder off your mail server's
  list, so that other mail apps can hide it too, and it says so when a choice
  could not be saved.
- **Setup errors name what to check.** While you set up an account or change its
  server, the app says when no server has that name, when nothing answered on
  that port, or when the port does not use SSL/TLS. These used to be put down to
  your internet connection or a server that "took too long".
- **Skipped setup steps are marked as skipped.** "Set up AI later" used to show
  them with a tick, as if they were done.
- **A choice in Settings counts at once**, with a short "Saved". Only text you
  type, such as your name or a signature, waits for **Save Changes**. Leaving
  with "Discard" no longer turns "Mirror AI categories to my mailbox" back on at
  the next start. If a choice cannot be stored, Settings says so and shows what
  is still in use.
- **"Mark conversation as read" is now one switch: "Mark mail as read when I
  open it".** The old choice of seconds never had an effect: mail was always
  marked at once, and it still is unless you turn this off. With the switch off,
  mail you open stays unread, here and on the mail server. If you had chosen
  "Never", it is off for you, so that choice now works.
- **How much mail is fetched first is now under Settings → Advanced**, and says
  what it does: these numbers decide what comes first, and older mail follows in
  the background.
- **Plainer words in Settings.** Long grey paragraphs are short, explanations
  stand beside the choice they explain, and the help for notifications names
  your own system's settings, on macOS, Windows and Linux. The Encryption page
  begins by saying that most people do not need it. "Emails per page" says which
  lists it is for.
- **Settings offers only the sign-ins that work.** A provider this version
  cannot sign in with is no longer listed with a grey button.
- **"Accounts and Import" is now "Accounts"**: there is no import. "About you"
  says what your details are used for, and can fill in your name and address
  from your account when you press a button.
- **The sections of an inbox type are kept.** Try another type under Settings →
  Inbox and come back, and your own sections are as you left them.
- **Times are written one way in the whole app**: the mail list, the calendar,
  reminders, invitations, send later, the Outbox, and the date in a reply, a
  forward or a print. AM/PM and 24 hours used to stand side by side. On a Mac it
  is the way of your computer's clock, its 24-hour switch included. On Windows
  and Linux it is the usual way of your region; a clock you changed by hand there
  is not followed. A setting you change is picked up the next time the window
  opens.
- **Day and week view open where something is**: at the current time today, and
  at the first event on other days. They always opened at 8:00 and hid what came
  before.
- **Your own addresses are left out when signatures are reviewed.** What you
  wrote is no longer sent to the AI provider to fill in a contact.
- **"Approve for me" changes mail only when you ask for a change.** After a mere
  question the agent could still move or mark mail at once, for example when the
  text of an email misled it. Now the change waits on its card, and the card
  says that your message did not plainly ask for it. A question that only names
  the Archive, the Trash or a label ("Look in archive and trash for the offer")
  asks for no change. When your wording leaves a doubt, the card waits too.
- **A reply that uses other mail is always a draft.** When a draft answers from
  earlier mail that the AI looked up, it is never sent by itself, also with
  Auto-send on. The text beside Auto-send in Settings says when it does not
  send.
- **The question before AI is switched on names everything that is sent:** also
  the recent unread mail already in your Inbox, the earlier mail a reply needs,
  and senders' signatures.
- **The AI dashboard counts only what the AI really did.** Mail the AI never
  read is no longer "finished by the AI", "Disagreement rate" counts only your
  own decisions, you are not in your own "Most interaction" list, and "Drafts
  ready" shows how many wait.
- **The question box stays open while Inbox Agent works.** You can type the next
  question; a line under the box says that you can send it when the answer is
  ready.
- **Offered meeting times never overlap,** and are spread over the day or the
  days you asked about. When your instructions ask for times ("Offer him two
  slots"), the draft offers free times from your calendar, in German and Hindi
  too; if you name days in those languages, it asks you to choose them in the
  form. Any other draft with a time of day that is neither in the conversation
  nor in your instructions is not used, and the message says why.
- **India's time zone is Asia/Kolkata** in Inbox Agent, in meeting drafts and in
  the mail that is sent.
- **Two busy or failed requests in a row, not one, show "AI is inactive".**
- **Switching AI Conversation Mode off keeps the two choices below it.** They
  are back when you switch it on.
- **A new OpenPGP key's passphrase is asked twice and needs 12 characters.** So
  is the passphrase of a backup. A slip in the only field used to make the key,
  or the backup meant to save it, useless. Keys and passphrases you already have
  work as before.
- **An extension's update question says what is new.** It names the version you
  have and the one you get, and marks the permissions it did not have before.
- **The window opens where you left it.** Its size, its place, and whether it
  was maximized or full screen are remembered. If that screen is not connected
  any more, the window moves to one that is.
- **Mailbox files stop holding what nothing uses.** Pictures inside emails you
  deleted, and a log of synced mail that nothing in the app read, stayed in the
  file for good. Sarv Inbox now removes them little by little while it is open.
  The file does not get smaller at once; the space is used for new mail.
- **Mail of a sender you reported is moved to Spam only when it arrives.** Mail
  of that sender that you, or your phone, filed in a folder stays there. Mail in
  Trash, Sent and Drafts is never moved to Spam.
- **The categories stand on one line.** Those that do not fit are reached with
  an arrow at the end of the line.
- **Previews in the list end with a whole word and "…",** and fill the line in a
  wide window.
- **A failed action is reported at the bottom of the window,** not in a system
  box that stops everything until you click it. Removing the category labels,
  clearing the saved AI splits and uninstalling an extension ask in the app's
  own dialog too.
- **An open menu lies above the Attachments panel.** Print, Download message and
  Show original could be hidden behind it. The windows for the original message
  and for a detected signature lie above it as well.
- **The app stays usable during the first sync of a large mailbox.** Storing the
  mail of a folder, closing old mail the AI never sorts, and reading several
  large messages that arrive together were done in one go, up to a second in
  which nothing else could happen. All three now stop in between for whatever
  else is waiting. A single message with several megabytes of text can still
  hold the app for a moment. An email you archive or delete while its folder is
  still coming in stays where you put it.
- **The list fills up at once after a change to many emails.** When you move,
  archive or report a whole page and the mail server is slow, the next emails
  and the numbers beside the folders are there right away. The page could stay
  empty until the server was done.
- **The small Inbox Agent panel stays open until you close it.** It used to
  vanish when the answer arrived, and what you were typing then went to the open
  mail as shortcuts: letters archived, starred or deleted it. If you closed the
  panel yourself, a line at the foot of the window says how the work ended:
  "Answer ready", "Request failed" or "Stopped", and a click opens that chat. The
  panel then opens again by itself only for new work or for a change that newly
  needs your approval, not for one that was waiting before or when the app
  started.
- **"Allow AI to process my email" switches AI Assist on** when you connect a
  provider in Settings, as it does in the first setup. It stayed off without a
  word.
- **While mail is downloaded, the status bar says "1,680 emails · 1/2".** The
  longer text was cut off. Point at it for the full sentence: how many emails
  are downloaded and how many folders are done.
- **Contacts and the AI page say "No account connected"** when there is none,
  with a way to add one. They said that something could not be loaded, although
  nothing had failed.
- **Mail in Spam makes nobody a contact.** Senders of spam stood in Contacts and
  among the suggestions in the To field. Somebody you report disappears from
  there, and "Not spam" brings them back. Deleting the spam does not, wherever
  you delete it: here, on your phone or in webmail. A contact you named, starred
  or wrote a note about always stays.
- **Contacts gets phone numbers without a click on Scan.** They are looked for
  whenever signatures are reviewed. Scan also says how many it found: "Phone
  numbers found for 12 contacts."
- **The composer says when an encryption key is not confirmed.** The lock then
  reads "nothing confirms that the key … is theirs". The message is still
  encrypted.

### Fixed
- **The Important mark stays.** On servers other than Gmail, an email that also
  has a copy in a label or category folder could lose its Important mark about a
  minute after a start, whether you or the AI had set it. In the same way a mark
  or a star you had taken off could come back. The copy no longer decides; the
  email itself does, also when you change it in another mail app.
- **A filter word typed again keeps its filter.** Typing `has:attachment`,
  `is:unread`, `is:read`, `is:starred` or `is:uncategorized` a second time, also
  after another search, listed the whole Inbox under an empty search box. A click
  on the quick filter that is on still takes it off.
- **Vertical split can be used in a small window.** The list kept its full width
  and the open email got what was left, down to a column of buttons. Now the list
  gives way first, and where both no longer fit you see one at a time: the list,
  or the email you opened, with Back leading to the list.
- **All Inboxes shows the newest mail first.** Its rows were sorted a second
  time by AI score, so mail of 5:39 PM could stand at the end, below mail of
  12:10 PM.
- **A page of a section holds the right mail.** Pages were cut in one order and
  shown in another, so with priority order on, or after a reply you sent, a
  conversation could be on the wrong page.
- **Nothing of one inbox shows in another.** Switching between Inbox and All
  Inboxes or between accounts, and adding or removing an account, no longer
  leave rows or counts of the one before on screen, also not for a moment. The
  same goes for the numbers on the category buttons, and for a category that is
  open.
- **A folder that is only called "Inbox" is not taken for your inbox.** With a
  folder such as "Archive/Inbox", All Inboxes and the unread badge could show
  that one.
- **A conversation is in the section its mail in the inbox puts it in.** One
  whose only unread message you had archived jumped to "Important and unread"
  after a click, and the numbers beside the sections were wrong until the next
  refresh.
- **Archived, deleted, reported or moved mail does not come back for a moment**
  when the list is read while the server is still busy. If the action fails, the
  mail is put back.
- **After archiving, deleting, reporting or snoozing, the next email on screen
  opens**, also across sections and accounts. Archiving one message of a
  conversation that is still in the list keeps you in it. Emptying the last page
  shows the page before it. In Snoozed and in search results the next email, and
  "3 of 40" in the open one, now follow the order of the list too. On the last
  mail that was loaded of a section, the next ones of that section are loaded
  first, so none of them is passed over.
- **Counters count conversations** right after an archive or a delete too, not
  messages.
- **The email you are reading keeps its place** when a full-page section or the
  unread mail is read again, so "Next" goes on from there. That is also true far
  down a long section, when new mail arrives above it.
- **New mail shows up in every section** even if you act on a mail while it
  comes in, and Inbox and All Inboxes now follow the same changes, your sent
  replies included.
- **Choosing Inbox or All Inboxes again** leaves a search or a quick filter, and
  does nothing when it is on screen already. A click on a row right after
  opening the inbox opens the whole conversation.
- **Adding an account keeps All Inboxes on screen.** It said "No messages" until
  the new account had loaded. An account added under Settings → Accounts is the
  one Mail shows when you leave Settings, or All Inboxes if that was open.
  Removing one there leaves All Inboxes open too, as long as you have more than
  one.
- **An account that cannot be read is named.** Its mail was missing from All
  Inboxes without a word. Now a line says which account could not be loaded,
  with **Try again**, and the mail of the others stays. When nothing can be
  read, the view says so instead of "No emails", and a refresh that fails leaves
  your list as it was.
- **A star that could not be set puts back only the star.** It used to put the
  whole list back as it was, which could remove mail that had arrived meanwhile.
  A star on a single message is put back too when the app could not pass it on.
- **The app no longer freezes while the AI sorts your mail.** After each email
  the AI sorted, Sarv Inbox went through your whole mailbox again to learn what
  you usually do with that kind of mail, and every window stood still for up to
  a second. It now looks up only the mail in that email's own categories, which
  takes a few thousandths of a second. The AI dashboard opens faster for the
  same reason.
- **Inbox Agent finds the mail about a meeting by the meeting's date.** "What
  time was the meeting with Anthropic yesterday?" searched only for mail that
  arrived yesterday, so an invitation or reminder sent earlier was missed. It
  now searches the weeks around the meeting and counts a chat, call, booking or
  video link as a meeting. "The last meeting" goes by when meetings took place,
  not by when their mail arrived, and a time written like "3:30 – 3:50pm" is no
  longer refused as unverified. When your mail could not be searched in full,
  the agent says it did not find the mail so far, not that there is none.
- **Inbox Agent looks on the mail server for mail that is not on this computer
  yet.** When it does not find what you asked about, it now searches the server,
  downloads the matching emails and reads them, instead of answering that older
  mail is still synchronizing. An answer that found what you asked no longer
  adds remarks about which mail was searched. "The last email from…" now goes by
  date instead of by best match.
- **Inbox Agent reads your calendar for questions about meetings.** "When is my
  next meeting?" or "Which meetings did they invite me to in September?" is
  answered from the meetings in your calendar that came from mail invitations,
  with their date and time, and it knows which were cancelled. Entries you typed
  into the calendar yourself are not read. While searching, the agent also no
  longer stops to ask permission for an unscanned attachment it merely came
  across; it asks only for a file the answer needs.
- **Meeting invitations no longer go missing from the calendar.** Invitations
  from Outlook and Teams, which name the time zone the Windows way ("India
  Standard Time", or "(UTC+05:30) Chennai, Kolkata, Mumbai, New Delhi" as in
  Outlook's list) or only describe it, were refused or shown at a wrong time and
  now appear at the right one. When a time is not certain, the email says so. An
  invitation whose calendar data arrived base64-encoded but labelled as plain
  text was treated as having none; it is now read, and a damaged copy no longer
  hides the good one in the same email. Invitations refused for these reasons
  are added after the update.
- **Your own address no longer takes a name from an email.** Anyone can send a
  message that claims to come from you under another name, and Sarv Inbox kept
  the first name it saw, so your own address could be suggested in the To field
  as, for example, "American Express". Your addresses, in every account you have
  added, now carry the name you set for that account, or your Full Name, or no
  name if you have not entered one. A wrong name already saved is corrected by
  itself.
- **An email that fails the sender check no longer names a contact.** When the
  checks (SPF, DKIM, DMARC) show that a message may not come from the address it
  claims, its sender name, and the name and phone numbers in its signature, are
  no longer saved to that contact.
- **A contact no longer gets your own company's details.** When someone outside
  your company answered with your signature in the quoted text, their contact
  could show your company, office number and website. Company, title, phone and
  website are now taken only from a signature that is the sender's own, never
  from another person on the same email. For somebody at a free mail provider,
  such as Gmail, Yahoo, Hotmail or GMX in any country, the signature must also
  hold their own address or name, for a title or a phone number too. A shared
  mailbox like support@ or info@ no longer gets one person's title or direct
  number. Contacts that already have such details are corrected once after the
  update, without asking an AI provider and without touching anything you typed.
  A colleague's private address keeps their own name and details.
- **Email counts of contacts are right.** One email could be counted two or
  three times, for example after you moved it on your phone. Each is now counted
  once, and email you send from Sarv Inbox is counted too. The counts of all
  your contacts are corrected after the update, so many of them will be lower
  than before, and they are checked again once a day. Deleted mail, and mail of
  an account you removed, leaves the counts within a few minutes.
- **"Received" on a contact's page agrees with "opened of … received".** With
  several accounts, the second number covered only the account on screen.
- **Senders like "Shop News" are shown by that name.** Automatic senders were
  shown as their domain, "shop.com", although the email gives a name. Names that
  a mail server had damaged ("Aukasz" for "Łukasz") are corrected as well, once
  that account's older mail has been read again. A name you typed always stays.
- **Contacts lists people and finds what you type.** Company entries with an
  invented address, such as company@acme.com, are no longer listed, counted or
  suggested in the To field. Search looks for every word you type in the name,
  address, company, title and phone number, so "priya acme" finds Priya at Acme,
  and a phone number is found with or without spaces. "Jose" finds José, here
  and in the To field.
- **The Contacts page stays still.** It flashed a loading screen and jumped each
  time a contact was updated in the background. Now only that contact changes,
  and a loading screen is shown only the first time. If a search cannot be done,
  the page says so instead of showing the earlier list as its result.
- **Opening Contacts and typing in the To field no longer wait for your mail to
  be read.** Both used to read through every mailbox first.
- **Less work while the app is idle.** Contacts with nothing new to read were
  checked again every few seconds, the photos of the same people were looked up
  every five minutes, and the category counts above the mail list read the whole
  mailbox once per category every 30 seconds, also while the window was hidden.
  A contact is now checked again when they write, or after about six hours; a
  missing photo is looked up once a month; and all categories are counted in one
  go, only while you can see them.
- **Newer installations are as fast as older ones.** The mailbox on screen was
  given only a quarter of the memory it was meant to have if Sarv Inbox was
  installed after support for several accounts arrived. The account you are
  looking at now gets it, and gives it back when you switch.
- **AI drafts use your greeting on every mail server.** If your Sent folder is
  not called "Sent", for example "Gesendet", your drafts never learned how you
  write to people.
- **Mail comes back by itself after sleep or a network change.** When the first
  try after waking up failed, because the Wi-Fi was not ready yet, the app could
  stay disconnected until you clicked something, and on a network that blocks
  google.com it did not connect at all. It now tries several times in the first
  minute and then every two minutes, says "Waiting for the network" meanwhile,
  and checks regularly that it is still connected, with one account as with
  several. On a Mac this needs the window: if you closed it, open it again after
  sleep.
- **Mail that arrived while the connection was down is fetched when it
  returns.** After a reconnect the app started listening for new mail without
  first looking for what it had missed, so that mail could stay unseen until the
  next full check.
- **A connection that could not be restored is tried again.** After several
  failed attempts the app stopped trying until something else woke it. It now
  pauses, longer each time up to about a quarter of an hour, and goes on.
- **A rejected password says so, for every account.** The account list, Settings
  → Accounts and the status bar show "Password rejected", or "Sign in again" for
  an account that signs in through the browser, with the way to fix it. The app
  no longer sends the same rejected password every two minutes, which could lock
  the mailbox: it waits a quarter of an hour, then longer each time. Saving the
  right password, or Reconnect, connects at once.
- **Switching accounts shows the right connection.** An account that is not
  connected no longer shows "Live" from the account before it, and a slow
  connection that finishes after you switched away no longer takes over the
  screen.
- **"Connected" is shown only when there is a connection.** Pressing Reconnect,
  or opening an account, while the app was already trying that account could say
  "Connected" although the try then failed. The app now waits for that try and
  shows how it ended; after Reconnect it tries once more if it failed.
- **"Too many connections" gets its full pause.** After that answer from the
  mail server the app now waits five minutes before it tries again by itself, so
  the server can free the old connections.
- **An account first connected in the background reports its state too.** After
  you switched to it, a dropped connection, a recovery or a changed password
  could go unnoticed.
- **A full disk no longer freezes the app or keeps it from quitting.** When the
  log file cannot be written, Sarv Inbox goes on without it, and a notice tells
  you when the disk is full.
- **Search finds names and words in every script.** Accents and non-Latin
  letters were dropped from what you typed, so "Müller" and Hindi words found
  nothing. A name is now found with and without its accents.
- **Dates in a search are whole days on your computer's clock.** `after:` and
  `before:` include the day you type, and `newer_than:7d` and `older_than:2w`
  work, also without an AI provider. The date fields in Advanced Search could be
  a day off, and choosing only a period or only a date was ignored without a
  word; the form now says what is missing.
- **Search results are always newest first, with one total.** With priority
  order on, results jumped between dates, an "Important and unread" block stood
  above them, and up to three different totals were shown.
- **Searching the mail server uses your whole search and says what happened.**
  It now carries the subject, dates, size and other filters you typed, names the
  folder it looks in, and tells you when it failed instead of only showing the
  button again.
- **What the mail server finds is listed.** Mail the server found by a word in
  its text was counted as found, but stayed out of the results until that text
  had been downloaded. It is now listed at once, and searching the server again
  looks for older matches.
- **A search that fails says so.** It used to look like a search that found
  nothing. If only one of your accounts could not be searched from All Inboxes,
  that account is named.
- **Sizes such as 1.5 MB work in a search.** `larger:1.5m` was not read as 1.5
  MB. Advanced Search now says so when the size is not a number.
- **The newest important mail is on the first page.** With newest first chosen,
  the Important sections and the Important folder still picked their pages by AI
  score, so new mail could wait on page two.
- **New mail is at the top in priority order too.** Until the AI had scored it,
  it was sorted as if it were unimportant. New, unread mail now waits at the top
  for its score.
- **Opening a folder or section page is faster in a large mailbox.** Loading one
  page read through every email; it now reads only the page's own conversations.
- **Suggested search words are words.** Random codes and ids are no longer
  offered under the search box.
- **The address you type is the address you get.** Pressing Enter or Tab after a
  complete address could add the first suggestion instead, someone else whose
  address or name merely looked like it. A typed address is now used as typed,
  unless you move to a suggestion with the arrow keys or click it, and a list
  that answers an earlier text is used only for a person whose name or address
  still fits.
- **Pasting addresses keeps names and loses nothing.** A pasted list like "Rao,
  Priya" <priya@example.com>; raj@example.com is read as two people, with their
  names, also when commas and semicolons are mixed. What is not an address stays
  in the field for you to correct.
- **People with a dot in their name can be mailed.** A recipient shown as J. Doe
  or Acme Inc. was refused as an invalid address. Encryption also finds the key
  of a recipient whose name is written beside the address; it stayed off without
  a word.
- **Reply goes where the message asks for replies.** Mail from ticket systems,
  mailing lists and web forms names the address that reads the answers; Reply
  went to the sender's address instead, often one nobody reads. The reply box,
  and the separate writing window, say when a reply goes to another address than
  the sender's, and the line stands out when that address is at another domain.
  The AI's reply drafts follow the same rule.
- **Mail scheduled in the first session after installing is sent on time.** The
  Outbox clock started only if a mailbox was already open when the app started.
- **Your send-as addresses count as yours everywhere.** They were known to the
  window only. They are now kept with the account, so an email can no longer
  give one of them a name, the AI and the Inbox Agent know them as you, mail
  sent to one of them can get "Needs response", your greetings in mail you send
  as one of them are learned for AI drafts, and they are deleted when the
  account is removed.
- **Removing the "Sarv Inbox" labels no longer loses mail.** On accounts that
  use folders, "Remove all labels" could delete a folder that held the only copy
  of an email, for example after "move" filing. It is now called "Remove labels
  and stop mirroring" and is always there, also when mirroring is off. It turns
  mirroring off first, puts mail that is only in one of these folders back in
  your Inbox, removes extra copies, and deletes a folder only once the server
  says it is empty. A folder that cannot be emptied safely is kept, and you can
  try again. In the end it says what was removed, what was kept, and which
  accounts were not connected or could not be done.
- **Subjects and names are shown correctly.** On some mail servers, Sarv's among
  them, a subject with a curly apostrophe, a long dash, an emoji or Hindi text
  arrived with letters missing or replaced ("Season s Greetings"), and names had
  the same damage. Sarv Inbox now reads them from the email itself. Mail you
  already have on such a server is corrected in the background, newest first, in
  the message list, in conversations and in search. For a large mailbox this can
  take days: it waits while you work in the app and continues after a restart.
- **Invisible characters in a subject or name can no longer change how it
  reads.** Characters that turn the direction of text around, and other control
  characters, are removed before a subject or name is shown.
- **Older mail is no longer skipped when a server refuses to list a folder.** A
  mail server that was too busy to list the messages of a folder was taken to
  have none, so the rest of that folder was not downloaded until the next start.
  Sarv Inbox now asks another way, or tries again later.
- **An extension you removed stays removed.** The extensions that come with Sarv
  Inbox were installed again at the next start after you removed them. An
  extension you removed before this update can come back once more.
- **Files placed inside a message are listed as attachments.** A PDF that Apple
  Mail had placed in the text, or a photo the message did not show, was missing
  from the attachments, so you could not tell it was there. A file that came
  without a name is listed too, as "Attachment 2.pdf". Mail you already have is
  checked in the background, newest first, while the account is connected. In a
  large mailbox this takes a while and continues after a restart.
- **A message without any text says so.** A scan or photo sent without a word
  opened as its technical headers and a long block of characters, and the list
  previewed the same. It now shows "This message has no text" above its
  attachments. Messages already stored that way are downloaded again.
- **Plain-text mail keeps its lines and has links you can click.** In chat view
  and in print, all lines ran together into one paragraph, and addresses in
  angle brackets disappeared. In the reader, links were not clickable. Links
  still open through the usual link warning.
- **Your correspondent's answers below or between quoted lines are shown.** With
  the quoted text hidden, everything after the first quote was hidden too. Only
  the quote is hidden now, and a message that is nothing but a quote is shown
  whole.
- **"Load images" no longer cuts off a long message.** The message area kept the
  height it had before the pictures arrived. It is now measured again when
  pictures load and when the theme changes.
- **A message whose text failed to load can be tried again in every view.** The
  button existed only in chat view.
- **A message no longer looks blank with only a "Show signature" button.** Some
  Outlook replies are sent with the whole text marked as a signature.
- **Forwarded mail is no longer marked "Be careful" when DMARC confirmed the
  sender.** Forwarding often makes the SPF check fail softly. That is now a note
  in the shield's details, not a warning.
- **"Not spam" also clears the spam filter's warning on the message itself.**
  Before, the shield and the banner kept repeating that the spam filter had
  flagged it. Warnings about a forged sender or a misleading link stay.
- **The message list shows words, never code.** Some senders put their web page
  in the text part of the email too, and the preview showed its HTML.
- **A message moved while its star arrives stays where you put it.** A star set
  in another mail app could put a message you had just moved back in its old
  folder.
- **Switching AI Assist off now lasts.** It could be back on after a restart,
  and with it off, the Inbox Agent lost its AI provider at the next launch. Off
  now means that nothing is sent to the AI by itself, for sorting, drafts, the
  first emails of a conversation or contact details, while the Inbox Agent,
  Polish and summaries keep working when you start them. Mail that arrives while
  the app starts or reconnects waits, instead of never being sorted.
- **A problem with the AI provider no longer leaves mail unsorted.** With an
  expired key, no credit left or no connection, each email used up its tries and
  was given up. The same happened when the computer was offline or asleep, or a
  sign-in could not be renewed. The mail now waits, you are told the reason
  once, and it is sorted when the provider works again. Recent mail that earlier
  versions gave up on is tried again.
- **The app no longer asks for the same missing email every 30 seconds.** When
  an email was moved or deleted in another app before its category could be
  shown on the mail server, Sarv Inbox tried again twice a minute for as long as
  it ran. It now stops at once when the server no longer has the email, and
  waits longer after every other failure, up to an hour.
- **Each account is judged by its own address and name.** With several accounts,
  mail to the second one was compared with the address in your profile, so it
  hardly ever got "Needs response".
- **Strangers at Gmail or Yahoo are no longer taken for your colleagues.** If
  your own address is at a public mail provider, everybody else there counted as
  somebody from your company when your mail was sorted.
- **Automatic actions happen in the right mailbox and on the server.** With
  several accounts, an automatic action on another account's mail was recorded
  as done although nothing had changed, and archiving could be undone by the
  next sync. Only what really happened is recorded now.
- **Undo in the AI Activity log reaches the server.** An automatic action you
  took back was changed on this computer only, so the next sync could bring it
  back. Undo now changes the email on the server too, and says so when it cannot
  be done yet.
- **Replies the AI proposed for another account get their draft.** They stayed
  under "Needs your review" as "draft is being prepared" for good. The draft is
  now written once you open that account, for mail of the last seven days that
  is still in the Inbox. Such a draft is never sent by itself.
- **People at mail.com, mail.ru and similar addresses are people again.** They
  were taken for automatic senders and never got "Needs response" or a drafted
  reply. The same goes for info@, hello@ and billing@ addresses you have written
  to.
- **Clicking a notification opens the email in its own account.** With several
  accounts it could look for the email in another one. On a Mac this works while
  the Sarv Inbox window is open.
- **Opening the Email Agent settings no longer changes anything by itself.**
- **A deleted email stays deleted when you close the app right away.** For the
  five seconds in which you can press Undo, the delete existed only in the open
  window: quit, or lose the connection, and the email was back in the Inbox. It
  is now written down at once and sent when the time is over, also after a
  restart, offline, or before the account has first connected. Undo works in all
  of these cases.
- **An email you take back out of Trash stays out.** Moving an email back right
  after deleting it, or at any time while you were offline, was shown as done
  here, but the mail server still put it in Trash. The move now follows the
  delete, "Restore from Trash" works at once, and an email you move away in the
  moment after "Delete forever" is kept.
- **The last thing you did to an email counts.** After working offline, or when
  the mail server had to be asked twice, two changes to one email, such as a
  star and its removal, or Archive and then Delete, could reach the server in
  the wrong order.
- **Search results can be deleted and moved while Trash is open.** With Trash
  open behind it, "Search mail" on a contact listed mail from all folders, but
  Delete, Archive, Report spam and Move did nothing to it and gave no reason.
  With Starred open, only starred mail was listed. A search that names a folder,
  such as `in:trash`, follows that folder wherever you start it.
- **Actions reach the account the email belongs to.** With "All Inboxes" or
  search results from several accounts, a delete, archive, move, snooze or read
  mark could go to the account you looked at last instead of the email's own.
  When the same newsletter is in two accounts, a star on one no longer marks the
  other. Every action now carries its account. Move and Copy are offered for one
  account at a time and list that account's folders.
- **Reporting spam blocks the spammer, and nobody else.** Reporting a
  conversation you had replied to blocked every sender in it, your own address
  included, and moved your replies to Spam. Now only the outside sender who
  started it is blocked, also when you had archived or deleted that first mail
  and report the answer of somebody who was copied on it. If you wrote to
  whoever started it, trust them or said that their mail is not spam, nobody is
  blocked then. A forged email in the name of somebody you know is filed as
  spam, and the person it was forged after stays unblocked and trusted. Your
  replies stay in Sent, and your own addresses cannot be blocked, here or in
  Settings. A sender you had marked as trusted is no longer trusted once you
  report their own mail. "Not spam" takes the block back, and "Report spam" in
  the menu of one message is about its own sender. Accounts in which your own
  address had been blocked are corrected by themselves, once.
- **"Not spam" brings mail back everywhere.** Mail rescued from Spam kept a
  hidden mark that left it out of the category views, the calendar and the AI.
- **Archive and Report spam say when they cannot work.** When an account has no
  Archive or Spam folder, or an action was refused, the emails stay where they
  are and a message says why, instead of the emails vanishing until the next
  sync. A star that was refused for several emails is put back as it was, too.
- **"Apply to existing emails" reaches all your mail, and the server.** Only the
  newest 5,000 emails were looked at, changes made while offline were undone at
  the next sync, and failures were not mentioned. All received mail is now read,
  every change is kept until the server has it, and the page says how many
  emails were changed and whether some could not be. The number of matching
  emails is counted once, for what you typed last, so the app does not stutter
  while you type.
- **The Filters page tells you when something did not work.** A filter that
  could not be saved, switched, deleted or reordered now says so, and the list
  shows what is really stored. Filters that could not be read are no longer
  shown as "No filters yet". A filter cannot be saved without the folder or
  label it needs, and saved ones that lack it are marked.
- **A half-written filter is not lost to a stray click.** Clicking beside the
  form, selecting text with the mouse past its edge, or pressing Escape threw it
  away. The form now asks first, and Escape no longer jumps to the Inbox.
- **The on/off switch of a filter is visible again.**
- **Repeating meetings from people whose week starts on Sunday are no longer
  refused.** Google and Outlook often send them that way. Those invitations are
  read again after the update and added, except meetings you deleted yourself.
  Two kinds of series are still not added: those on a day such as "the second
  Tuesday of the month", and those that repeat every year.
- **When the organizer moves one meeting of a series, that meeting moves.** It
  used to stay at the old time without a word. It makes no difference in which
  order the emails are read. If you had accepted the old time, the moved meeting
  is shown as tentative and says that the time changed after you accepted; reply
  to the email to answer. A change the app cannot read is marked on the meeting,
  "The organizer changed one meeting of this series", with a link to the email,
  so an old time never looks certain.
- **Dates the organizer left out of a series are left out of your calendar
  too**, also in series that were there before the update.
- **"View in calendar" finds a series whose first meeting was moved, cancelled
  or deleted.** It used to say that the event is no longer available.
- **An update from the organizer keeps what you decided.** It used to remove
  your reminder and bring back single meetings you had deleted.
- **A calendar file with one unsupported or cancelled event is imported without
  it.** Before, nothing was imported. The app lists each event it left out with
  its date and the reason. The size limit is now 1 MB everywhere; a file you
  opened from another app was limited to 256 KB.
- **A reminder missed while the app was closed or the computer slept is shown
  once, as long as the event has not started.** It says how long is left:
  "Starts in 4 minutes". Where the app shows reminders in its own window, the
  first ones were sent before the page was ready, and were lost.
- **A key you hold down acts once.** Holding Delete, `e` or `!` for half a
  second took one conversation after another, because the next one is
  highlighted or opened after each. Only `j`, `k` and the up and down arrows
  repeat now.
- **Deleting one draft leaves its conversation in the list.** The email you were
  answering stays in the Inbox, and a second draft of the same conversation
  stays in Drafts.
- **Deleting a draft deletes the draft.** With an unfinished reply open, Delete
  could move the email it answers to Trash as well, or instead. A draft you
  deleted no longer comes back when its reply box closes after it. If you press
  Undo, or the server refuses, what you had typed since the last save is offered
  back as an unsent message.
- **Keys act on the conversations you ticked.** With three rows ticked, `e`
  archived the highlighted row and left the three. Archive, delete, report spam,
  read, unread, star, important and snooze now take the ticked rows. Ticks end
  when you change the mailbox, folder, search, filter or page, so a tick made in
  one place can no longer delete mail from another.
- **Shift+F, Shift+R and Shift+A open the whole message.** From the list, a
  forward had only the first lines of the email and none of its attachments, and
  in All Inboxes the answer could go out from the wrong mailbox. The email is
  now loaded first, a forward with its files. If it cannot be loaded, nothing
  opens and the app says so. A reply to an email whose text is already here
  opens at once, offline too.
- **The AI settings can be used with a screen reader.** The switches, sliders
  and fields under AI → Email Agent now say what they are.
- **Every button on a row of the list has a name.** The tick box, the star,
  Archive, Delete, the envelope and Snooze say what they do when you point at
  them and to a screen reader. In Trash a row now offers **Restore from Trash**
  and **Delete forever**, as the bar above the list does.
- **Messages about the AI name the right page.** They sent you to "Settings →
  AI", which does not exist. It is AI → Providers.
- **Enter on a button or link presses only that.** It also opened the
  highlighted conversation.
- **Escape closes one thing at a time.** Pressed in a dialog, the search box or
  a message you are writing, or with a menu open (Categories, View mode, labels,
  Move to folder, Snooze, an Inbox section, the account list), it also closed
  the open email or jumped to the Inbox. In a message you are writing it closes
  an open list or menu before the writing box.
- **A `g` you did not finish is forgotten after a second.** After `g` and a
  change of section, a `d` pressed much later could still open Drafts.
- **The tooltip on Drafts no longer says to press `d`,** which is Delete. A key
  is offered on its own only when no other shortcut uses it, also after you
  change your keys; otherwise the app shows "g then d", in tooltips and in
  Settings.
- **`g` then `t` opens Sent, and `g` then `d` opens Drafts, whatever your mail
  server calls them,** for example "Gesendet". Where there is no such folder,
  the app says so instead of doing nothing.
- **A shortcut you change works.** "Mark as Read" set to `m` did nothing,
  because the app still waited for Shift. Capital letters are shown as
  "Shift+M", and `/` and `1` work on keyboards that need Shift for them.
- **The shortcuts window (`?`) shows your own keys,** and `?` closes it again.
- **Only the message you are in is sent.** Cmd/Ctrl+Enter sent every message on
  screen, also a reply the AI had drafted and nobody had read. The shortcut now
  acts on the message with the cursor in it, and with the cursor elsewhere
  nothing is sent. Escape closes only the message with the cursor in it, and
  asks first when there is something to lose. Pressed in the mail list, it no
  longer closes a message you are writing.
- **Starting another message no longer overwrites the one you are writing.** The
  open one is saved as a draft first.
- **A draft reopens as you left it.** Bold text, links, lists and pictures were
  lost, Bcc people were missing, a reply was addressed to the last sender again
  instead of the people you chose, and a reply could lose its subject. The Bcc
  people are in the saved draft only, never in the mail that is sent. Opening a
  draft to look at it no longer counts as changing it. In a forward you reopen,
  pictures from the internet stay in the message but are not loaded while you
  write, so their sender is not told; the app says so above the text. If you
  always show such pictures, you see them.
- **A draft names the right sender.** A draft written from a second account said
  it was from the account that happened to be active, a reply the AI drafted
  there was from the address in your profile, and an encrypted draft could fail
  to save. A draft now carries the address of its own account, or the send-as
  address you picked for it, and the AI's drafts show the same name as mail you
  send from there: none for a shared address such as support@.
- **A reply written in the separate window stays in its conversation.** When you
  started it from the list, a search or All Inboxes, it could leave without
  saying which email it answers, so other mail apps showed it as a new one.
- **Replying to your own sent mail keeps the people you wrote to**, in the reply
  box and in the separate window. Reply all in the separate window no longer
  copies your own send-as addresses either.
- **A message that could not be put in the Outbox comes back.** The writing
  window reopens with the text instead of closing on it. A message sent while
  its draft was still being saved no longer leaves that draft behind.
- **After an update or logging off from Windows, extensions are no longer
  switched off as if the app had crashed.**
- **Folders and labels show the right numbers.** Their pages are counted in
  conversations, like the rows, so "1-25 of 60" is true and no conversation is
  on two pages. All Email, Starred, Important, Snoozed and labels show the same
  kind of number and pages.
- **A list that could not be read says so** and keeps what it showed, instead of
  looking empty.
- **Menus stay inside the window.** The menus for snoozing, folders, labels and
  sections were cut off near the edge of the list. They now open upwards when
  there is no room below, and close with Escape or a click elsewhere.
- **Every menu closes when you click beside it**, also in the text of the open
  mail. The view menu stayed open, and the menus of the account list, the
  categories and the selection bar did after a click in a mail. So did the
  Options of a section in Settings → Inbox, which now close with Escape as well.
- **A mail deleted or a draft discarded moves the number above the list at
  once**, and a discarded draft no longer returns when only the list could not
  be read.
- **The buttons of a row stay visible while its snooze menu is open**, also when
  you opened the menu with the keyboard.
- **The envelope button does what it shows.** On a bold conversation it always
  marks as read, also when the last message is your own reply.
- **Undo after a delete no longer marks the mail as read.** A mail deleted from
  the list only comes back to the list. It is opened again if you were reading
  it.
- **Your selection stays when you press Cancel** in the "Delete forever"
  question.
- **"Search mail" on a contact shows the results** when the Outbox or Follow-ups
  was open.
- **Follow-ups are listed at once** when you set a reminder.
- **Changes in another account's mail show in All Inboxes** without opening the
  list again, and the unread number of All Inboxes and the mark on that account
  follow at once.
- **Keyboard shortcuts: a key cannot be added twice**, and a key together with
  Cmd, Ctrl or Alt is refused with a reason instead of being taken as the
  letter.
- **System folders have their icons in every language**, and a folder of yours
  no longer looks like one because of a few letters in its name.
- **Small things in the lists.** The word "Draft" stands beside the name without
  a loose comma, unread mail in Spam and Trash is bold, Chat view writes the
  time as the rest of the app does, and the Calendar has the app's colors in the
  dark theme.
- **Renaming a label keeps its mail.** The mail, the labels under it and the
  filters that use it now get the new name together. Before, the renamed label
  was empty and its filter went on using the old name. If the name is taken, the
  app says so and changes nothing. A label you also made on the mail server is
  renamed in the app only, and the app tells you that the folder there keeps its
  name.
- **Trash, Spam, Sent and Drafts are recognised whatever your provider calls
  them** ("Papierkorb", "Deleted Items", "INBOX.Trash"). On such accounts,
  deleted mail and spam could stay in the Inbox and in counts, searching all
  mail listed them and drafts too, and they were sent to the AI to be sorted.
- **Snoozing works from everywhere.** From a search or a category a snooze now
  covers the whole conversation, not only the messages shown there. Snoozing a
  mail that was not in the open list no longer fails. When a snooze cannot be
  saved, the mail comes back to the list and the app says why, and a time that
  has passed is refused.
- **Mail you move to Trash or Spam is no longer snoozed**, so it does not come
  back later as unread. Undo puts the snooze back too.
- **A conversation goes when its last message is gone**, and it stands in the
  list at the date of its newest message that still exists. Old conversations
  are put right once, in the background.
- **A star or a change you make while the app repairs old conversations is
  kept.** The repair now works in small steps, with the app usable in between.
- **A very large mail no longer freezes the window.** Mail with several
  megabytes of HTML and thousands of pictures opens and scrolls.
- **Every invitation can be answered where you read it.** The answer buttons
  were missing when the invitation was a later message of a conversation, in
  Chat view, and with a single account. Its files and Unsubscribe use the
  account the mail is in.
- **Encrypted mail can be read in Chat view**, and a mail that waits for your
  key opens as soon as you unlock the key anywhere, also from a reply.
- **Allowing a sender no longer loads pictures in Spam or in mail that failed
  its sender check.** There, "Always from this sender" is not offered, and a
  sender you allowed before does not count.
- **Pictures load right after "I trust this sender"** and after "Not spam",
  without opening the mail again.
- **A blocked link is called that.** A mail that passed its sender checks but
  has a link you blocked says "This message contains a link you blocked", not
  that it may not be from who it claims to be.
- **Wide tables can be read.** In List view they keep their words whole and
  scroll sideways instead of being squeezed into columns of single letters.
- **The attachment viewer stays open at a file it may not show**, says why, and
  the arrow keys go on to the next one. Closing it leaves no panel behind.
- **Text attachments with older Western European encodings show the right
  letters.**
- **The buttons of a mail you opened from a search fit that mail**, not the
  folder you had open before the search. In a search for `in:trash` or
  `in:spam`, also one in All Inboxes and for ticked mail, they are those of
  Trash and Spam: Restore, Delete forever and Not spam.
- **Labels in All Inboxes.** A mail of another account shows its labels with
  their own names and colours, and they can be taken off.
- **The Label menu changes only the labels you click.** What happened to the
  mail while the menu was open (read on your phone, archived elsewhere) stays.
- **Red text can be read in the dark theme**, and long messages in the bars at
  the top, such as "AI is inactive", wrap instead of being cut off.
- **The reading font and size apply to plain-text mail too.**
- **"forwarded a conversation" is shown for forwarded mail only**, not above
  every reply that quotes the mail before it.
- **"Show original" closes with Escape**, and says you are offline when the
  connection was lost while it was loading. Tab stays inside its window, and the
  mail has the keys again when it closes.
- **Space, Page Down and End scroll a mail as soon as it is open,** also when
  you opened it with a click, and in the split views when you click the mail
  that is open already.
- **Small things in an open mail:** a click on the shield or the date no longer
  closes the message, people in Cc are counted in "+2 more", a lone "--" at the
  end is not shown, and opening the next mail after a delete tells the server
  once that it was read.
- **A new message no longer appears in the conversation you happen to have
  open.** A Reply there went to the wrong person.
- **Answers in an encrypted conversation stay encrypted.** A second message
  after your own was offered without encryption.
- **A sent reply no longer comes back as a draft that is ready to send again**,
  and the text of a forward no longer opens in the reply box.
- **You learn which recipients were refused.** When the mail server took a
  message for some people and refused others, the app said "Sent". It now names
  them, and the Outbox keeps a message for them alone.
- **You are told when a message that was to go out by itself is refused**, also
  when you closed the window or the app right after Send. It ended in the Outbox
  without a word.
- **A message you sent a moment ago can be forwarded with its files at once.**
  The forward said that they could not be loaded.
- **Forwarding or answering an encrypted message passes on what you read.** The
  recipient got the words "Encrypted message", without the text and the files.
  If the message cannot be opened, a forward waits until your key is unlocked,
  and a reply says that it goes without the quoted text. Before its words leave
  without encryption, you are asked.
- **Tables stay tables**, pasted from a spreadsheet, in a quoted message or in a
  draft from another device. They became one line of text. A pasted table that
  says nothing about lines gets thin lines and some space around the text, and
  is sent like that. Its own lines, colours and widths stay, and a table made
  without lines, such as a signature, stays without them.
- **Text messages are quoted as they were written.** Their line breaks and links
  were lost, and code in them became part of your own mail.
- **The plain-text version of your mail is complete.** It has its lines, your
  signature and the quoted message.
- **Signature logos and forwarded pictures show in Gmail and Outlook.**
- **Bcc people stay hidden in encrypted mail.** The keys a message was encrypted
  to were listed in it, those of the Bcc people too.
- **A message being sent can no longer be "discarded".** The Outbox said it
  would not go out, and it was delivered.
- **A message goes out once, even if the app ends or the connection breaks at
  the last moment.** When the mail server had the whole message but had not
  confirmed it, the app sent it a second time. Such a message now waits in the
  Outbox as "May have been sent", and only you can send it again (Retry) or
  remove it (Discard). "Retry all" leaves it alone. A message that had not been
  handed over is still sent by itself, as before. If you do send it again, it
  has the same Message-ID, by which most mail systems recognise and drop a
  second copy.
- **Other mail going out does not use up the tries of a large message** that is
  slow to send.
- **Encrypting to somebody who has no key is no longer a dead end.** The app
  names the address and lets you take it out or send without encryption. Looking
  for a key also ends when the address has a mail domain without a website.
- **Room to write in the separate writing window** when you have a signature.
  The format bar stays in view, and full screen, minimize and back keep your
  undo history and a half-typed address.
- **Names stay with the addresses** in To and Cc of a reply, in a forward's
  header and in a reopened draft.
- **Names with a comma stay whole.** "Singh, Neha" keeps her name when you
  answer everybody, type such a name or open a draft from another device. On
  some mail servers she was called "Neha" in the email and in your reply. Chat
  view and the AI gave the names after hers to the wrong people. Two messages
  with the same subject that you sent to different people of one surname are no
  longer taken for one conversation because of it.
- **A reminder keeps the time you chose**, even a time soon after sending. It
  was moved to one hour later without a word.
- **Forwarded files and the files of a reopened draft keep their type**, so the
  recipient's app opens them with the right program.
- **The Outbox lists everybody a message goes to**, Cc and Bcc included, says
  when it tries again, keeps date and order when you press Retry, and says so
  when it or the list of failed actions could not be read.
- **"Edit Recipients" puts the cursor into the To field.**
- Tooltips of the format bar name the keys of a Mac on a Mac, and every button
  of the writing box has a name for screen readers.
- **Encryption keys are no longer learned from forged mail.** A key that comes
  in an email that failed its sender check, or that is spam, is ignored, and a
  key from an email that nobody vouched for never takes the place of a better
  one.
- **A forged email can no longer look signed.** An email could bring its own
  OpenPGP key along and was then shown with a green "Signed". Green now needs a
  key that you imported or confirmed, that a key directory knows, or that came
  with an email the sender's own domain vouched for. That has to be written by
  your own mail server: a result the sender typed into the email counts for
  nothing. Otherwise the mark is grey and says "Signed, unverified". Keys the
  app learned from email before this update turn green again when you open an
  email that passes the check.
- **Archive, delete, spam, star and read marks reach mail that was moved
  elsewhere.** When a phone or another program had moved an email, what you did
  here was lost. It is now done where the email is, also for an email whose
  number on the server is not known yet, in a folder you have just made on the
  phone, or in a Gmail account that hides All Mail. An email that is gone from
  the server leaves the list.
- **An action waits while the server is busy or the line drops.** It used to be
  given up and shown as failed, or to count as done although the server never
  made it. Repeating it no longer leaves a second copy in Archive, Trash or
  Spam, also on mail servers that can only copy and delete, and when only one
  email of a selection is refused, the others still go through.
- **A mailbox the server numbers anew keeps everything.** Labels, snooze times
  and waiting actions stay, old mail is not judged for spam again, and the open
  list refreshes by itself.
- **What you do offline is sent when the server is back,** also if the app was
  started while the server could not be reached. The account then gets all its
  connections, so mail is not slow for the rest of the day.
- **A filter that marks and moves does both on the server.** Actions on one
  email now arrive in the order they were made.
- **The first sync of a large mailbox is faster and complete.** The newest mail
  comes in without gaps, a long first sync is no longer stopped after two
  minutes, and the status says "Sync issue", not "Live", while mail is still
  missing: some of the newest, older mail the app found missing, or a whole
  folder that could not be fetched.
- **New mail in your other accounts shows up at once,** also when one of their
  folders is empty or cannot be opened.
- **Mail that arrives shortly after another email or an action shows at once,**
  not up to a quarter of a minute later. On some mail servers the last of
  several emails could stay unseen for up to five minutes while the status bar
  said "Live". A new email that could not be downloaded at once is tried again
  within half a minute.
- **The email you are reading is marked as read,** also when another email of
  the conversation was selected or the email had only just arrived. An email and
  its answer that arrived together and were opened at once are both read on the
  server too; one of them often was bold again later.
- **New mail gets its text and its preview line by itself,** also when several
  emails arrive together or another email changes at the same moment. Some stood
  in the list without their first words until you refreshed it, and the AI
  sorted them later than it could. The Inbox of an account you just added shows
  its preview lines as the emails are downloaded.
- **Deleting a conversation takes a late reply with it.** A reply you sent from
  another device just before the delete, and that comes in after it, follows to
  Trash instead of bringing the conversation back.
- **Mail deleted on another device leaves the list within seconds** on servers
  that do not say which email is gone.
- **A reply no longer stands above the email it answers** when both came in the
  same second.
- **The tooltip of the category button no longer covers its menu.**
- **A wrong server setting no longer stops your mail.** New incoming or sending
  settings are tried first, beside the connection you have. If they do not work,
  the account goes on with the settings that did, and what you typed stays in
  the form. Before, one wrong port stopped the account until you pressed
  Reconnect. This also holds for a server with its own certificate: the
  certificate you approved for the settings that work stays approved until new
  ones have worked.
- **Mail comes back within seconds after an outage.** When the server was down
  while the app started, or while you refreshed or switched accounts, the app
  could wait up to two minutes before it tried again.
- **The status bar tells the truth.** It said "Live" while the server was gone,
  "Reconnecting…" after the server had refused the password, and "1/1 folders"
  for a sync that was not running. A break is now shown after eight seconds, a
  refusal at once. Opening a folder no longer leaves "syncing" there for
  minutes, and an account's page under Settings says "Reconnecting…" too, with a
  **Reconnect** button.
- **Selecting text no longer closes a window.** Letting go of the mouse beside a
  window closed it, and what you had typed was lost: in Add account, the account
  details, the sending settings, Add AI provider, New label and Add Custom
  Category. While a server or provider form is half filled in, or a name is
  typed for a new label, a click beside the window does not close it either.
- **Setup remembers your sending settings.** When sending could not be checked,
  the form came back empty after a restart, and "Retry sending check" could
  never work. The server, port and security you typed are now filled in again,
  never the password, and the retry is offered only when it can work.
- **You can leave the sending password blank to keep it**, as the form says, as
  long as the server stays the same. For another server it asks for the
  password.
- **"Set up sending" belongs to one account.** If you open another account while
  the form is open, it starts over with that account's settings. If you close it
  while the check runs, and the check succeeds, the account is set up all the
  same.
- **Choosing a security setting keeps the port you typed.** Only a usual port
  changes with it.
- **An error in Add account or in the AI setup is shown next to the button you
  pressed**, not at the top, out of sight.
- **Setup shows that receiving works as soon as it does.** It said "currently
  offline" after the account had connected.
- **An error of one account no longer shows under another**, neither an old one
  nor one about sending, and Escape closes the windows of the account settings
  one at a time, the front one first. Escape in "Set up sending" leaves the
  message under it open.
- **Adding an account from Mail takes you back to where you were**, not to
  Settings, also when you cancel.
- **"Test model and save provider" says what is missing** while it is grey: a
  model, or your permission for AI to process your email.
- **One short break no longer pauses the download of older mail** for a minute
  and a half.
- **Settings opens each tab at its top.** A tab opened as far down as the last
  one had been scrolled, with its first choices out of sight.
- **Links to a Settings tab work while Settings is open.** "Manage Inbox
  settings" and the buttons of the warnings at the top did nothing then.
- **Text you typed in Settings is not lost to a notification.** Clicking a
  new-mail notification or a warning's button asks first, as every other way out
  does, opening another tab of the page included. That holds for every form
  under Settings and AI: accounts, filters, blocked senders, addresses,
  encryption keys, categories and prompts. If you stay, no mail is opened behind
  the page. The app also asks when you close an account's window with X or
  Escape, when you go from Filters to Blocked senders, and when you close the
  window or quit while a form is half filled in. When the system itself ends the
  app (`kill`, Ctrl+C in a terminal, a Linux session that closes), it ends at
  once.
- **A notification clicked on an account's page opens its mail.** With another
  account open under Settings → Accounts, the mail could close again at once, or
  the wrong inbox was shown.
- **Damaged settings are repaired.** If the stored settings cannot be read when
  Sarv Inbox starts, it puts its second copy back instead of losing both. If
  there is no good copy, Settings says so and offers **Start with fresh
  settings**; until then no change could be kept.
- **"Remove" on a disconnected account asks the same question as the bin**, and
  removes the account. It asked nothing and left the account in the list. A
  disconnected account also has a **Reconnect** button.
- **A folder nobody chose anything for shows "Default"** instead of a choice
  nobody made, and folders that cannot be read are no longer shown as "No
  folders found".
- **A sign-in that ended is told in one plain sentence** instead of the mail
  provider's own error text.
- **A meeting says "Accepted" only when your answer was sent.** The calendar
  took your answer as given the moment you clicked, also when the email with it
  was still waiting in the Outbox, had failed or was discarded, so the organizer
  could wait for an answer you believed you had given. The meeting and the
  invitation now say that your answer has not been sent yet, and the calendar
  changes when it leaves.
- **Signatures in plain-text emails are read.** Name, title and phone of people
  who write without formatting were missing.
- **A repeating event with a changed meeting can be edited as a whole.** Ending
  it earlier, moving it or putting it into another calendar was refused.
  Meetings you had changed yourself move along; when a change would lose them,
  the app asks first.
- **A meeting you declined says "You declined this meeting."**, not that it was
  cancelled, also in Agenda and in the list of a day. One you have not answered
  says "not answered".
- **A meeting that moved after you accepted it says so**, on the invitation and
  in the calendar, so you can answer again. An answer you discarded in the
  Outbox is not counted.
- **An invitation the calendar cannot take says why** and what to do, instead of
  one sentence for everything. A long title or description is shortened, not
  refused; a damaged calendar entry is mentioned; and a cancelled meeting no
  longer offers "Add to calendar". An email that says a meeting is cancelled
  tells you so also when the app did not take its word, for example because it
  is in Spam or failed the sender check. A file with an unknown time zone and a
  repeating meeting with too many changes are explained too.
- **"Review signatures now" says how it ended**: what was saved, that there was
  nothing new, that the emails failed the sender check or are still being
  downloaded, or that saving failed. It could ask for an AI provider although
  details had just been saved. Emails in all your accounts are read.
- **Cancelled meetings in a calendar file are left out and listed**, also when
  the file holds nothing else. A meeting that is in your calendar already is
  crossed out, as before.
- **The calendar's keys work as soon as it is open.** `d`, `w`, `m`, `t` and `n`
  did nothing until you had clicked something in the calendar.
- **A monthly event on the 29th, 30th or 31st says that shorter months are
  skipped**, in the form and in the event.
- **Two calendars with the same name are pointed out** while you type the name.
- **Scan and "Review categories" in Contacts say how they ended**, for example
  "No new contacts found." or "Phone numbers found for 12 contacts." One contact
  is "1 contact", not "1 contacts". The frame around a field no longer covers
  its label in the calendar's forms.
- **Switching AI Assist off stops the work in progress.** A reply the AI was
  writing at that moment was finished, and with Auto-send on it was even sent.
  Now nothing more goes to the AI, no draft is saved and nothing is sent. "Draft
  replies" does the same.
- **Your web search key is no longer kept in plain text.** The Tavily key is in
  the protected store with the keys of your AI providers. A key you had saved is
  moved there. Where the computer cannot protect it, the app says so.
- **An AI provider's key from an older version is not lost** when the computer
  cannot protect it (a Linux computer without a keyring). It keeps working and
  is moved as soon as it can be.
- **Recent mail that arrived while AI Assist was off, or while no AI provider
  was connected, is sorted** once you switch it on or connect one.
- **"Process More" says why it stopped.** With a wrong key, no connection or an
  answer that could not be used, it stops with the reason, and that mail is
  sorted later instead of being marked as done. It says so also when you press
  it again after closing the banner.
- **Waiting mail is sorted as soon as the AI answers again,** whatever you used
  it for: Inbox Agent, "Process More", "Polish" or "Test". It could wait for
  another 15 minutes, and the "AI is inactive" banner stayed.
- **Inbox Agent gives the time of an email in your time zone.** It gave UTC as
  if it were your local time.
- **Inbox Agent no longer says it did what it did not do,** such as sending or
  deleting a mail, in English, German, Hindi or Hinglish, and it does not
  contradict the status of a meeting it just read.
- **Inbox Agent says why there is no answer:** that it ran out of steps, or that
  it could not verify the answer. It no longer sends you to sources that are not
  there, and it names the two unread numbers for what they are.
- **Only a request for a meeting becomes a meeting proposal.** After a question
  about meetings, every draft in that chat became one. The subject the AI wrote
  is kept, unless it names a time.
- **"Conversation usage" no longer pushes the question box out of the window,**
  and the header of a chat fits beside an open email.
- **Overview no longer says for ever that older mail is still being
  synchronized.** It waited for folders whose older mail is never fetched, such
  as Trash and Spam.
- **"Suggestion confidence" below 50 % works.**
- **AI drafts find the earlier mail they ask for.** The search never returned
  anything. It looks in the same account only, never in Trash or Spam, and
  leaves out mail your filters keep from the AI.
- **AI drafts have one "Re:" in the subject,** and a sign-off or greeting the
  app learned from you is used only when it is a real one, not a sentence cut in
  the middle.
- **Rows on the AI dashboard open the email.** They opened an empty reader. An
  action you undid, there or in the chat, is marked "Undone".
- **Deleting a category takes its mark off your mail,** and a category you
  switch off keeps its name on the mail that has it.
- **A changed category prompt is not lost without a question,** and "Remove"
  asks before it removes an AI provider.
- **A summary that could not be written again says so,** beside the button, and
  a late answer never shows on another conversation. A provider without credit,
  or an address that cannot be reached, is named in plain words.
- **AI dialogs cover the whole window,** close with Escape and keep the keyboard
  inside while they are open.
- **Extension panels are shown.** In the released app every panel was an empty
  area, and the page of a panel was left out when an extension was installed
  from the catalog. Such an extension is offered again as "Install again"; your
  settings for it are kept. A panel that cannot be opened now says so.
- **Phishing that only its text gives away no longer stays in the Inbox.** Such
  mail was marked as spam when its text arrived and listed as "filed as spam",
  but was never moved, here or on the server. It is now moved to Spam shortly
  after. Mail you have opened, read, starred or snoozed by then, mail from
  someone you trust and mail you put into the Inbox yourself (out of Spam or
  Trash, or with Undo) stays where it is. So does mail that was marked before
  this update: you find it under Security → Spam.
- **What you do with a message while its text loads is no longer undone.** A
  message found to be spam in that moment lost the star, or was unread again.
- **An extension that cannot start is not left behind as installed.** A first
  install is taken back when the extension's own code fails to start, and you
  are told why.
- **"Open the message" on an extension's card works for every account,** not
  only for the one on screen, and an extension's panel is given the message you
  are looking at whichever account it is in.
- **Cards an extension shows while the app is starting are no longer lost.** The
  antivirus renewal reminder was one of them. When there are more than fit, the
  others come up as you close the first ones, and one about an extension that
  does not work is on top.
- **Extension panels follow the dark theme** when they set no colours of their
  own, the cards of an extension no longer cover its open panel, and the
  antivirus icon can be seen in the dark theme.
- **Antivirus after the extension is turned off, or when its setup cannot be
  read.** The tab said that there were no accounts; it now says what is the
  matter and offers "Try again".
- **Messages name the right place.** Several pointed to "Settings → Extensions",
  which does not exist: it is the Extensions page. An extension that has
  settings no longer promises a place to change them.
- **Settings → Encryption says what came of a click where you clicked.** The
  result of an import, a backup or a removal appeared at the top of the page,
  out of sight.
- **The block list takes only email addresses.** Any text was accepted, and
  blocked nobody. An address pasted with its name is read as the address. A
  sender you blocked by name says "Blocked by you" instead of "Reported 1x", and
  a list that cannot be read no longer says "No blocked senders".
- **Security pages.** "Run now" says that it is checking and what came of it.
  "Checking older mail: 0 of 0" no longer stands there after every start. A tab
  opens at its top. The blocklists are dimmed while asking them is turned off,
  with your ticks kept. "Sender reputation" is listed as a protection only while
  it is on, and the page says why blocklists are not asked: switched off, or
  something is wrong. Spam from a sender you blocked by hand says "You blocked
  or reported this sender". Senders without a picture show their initials. A
  permission an extension asks for and was not given is marked "(not allowed)".
- **The backup of your accounts is only made from a file that was read and
  checked.** A damaged file could replace the good backup of the day before.
  Adding an account, setting up sending or entering a new password now makes a
  new backup a moment later, so a restored account can also send. An earlier
  backup with accounts is now kept for at least a day as well, is never replaced
  by one without accounts, and is deleted when you remove an account.
- **A mailbox is opened only once.** While a large mailbox was still opening, a
  second request could open the same file again and leave it open in the
  background.
- **A mailbox whose version could not be read is no longer upgraded from the
  beginning.** It is reported as unreadable, and left alone.
- **The window comes back after it crashed.** Opening Sarv Inbox again now
  replaces a crashed window instead of putting a second one beside it.
- **The log file says less about you, and less in all.** Some lines named a
  folder or a label you made, an account or the domain of your address, or held
  the mail server's own words. A folder now stands there as a short code, and an
  error as its kind. After an outage there is one line when the app waits and
  one when it goes on; there is no line for every email while AI is off or mail
  is being synchronized, and there are no errors while the first account is
  being set up. A warning or an error of an extension is written as its kind and
  its length, because it could hold your mail, and a spam blocklist that does
  not answer no longer fills the log.
- **Reading on with Older and Newer no longer skips mail.** In a section such as
  "Important and unread", each mail you opened left the section, the list moved
  up, and the next page began too far down: unread mail was never shown, and the
  section then said there was none. Reading on now goes through every
  conversation once, on to the next pages and the next section, and back, with
  the mail in the whole window or beside the list, where Older used to go round
  in a circle. When you close the mail, the list shows what is still unread, and
  new mail is on top again.
- **Delete on a mail that is already in Trash never touches the rest of its
  conversation,** also in a second account whose Trash has another name, such as
  "Papierkorb". It asked nothing and moved the living mails of the conversation
  to Trash. It now asks before it deletes the one mail for good.
- **A category you choose goes to the mail you received,** not to your own
  reply. With the button of a row, a conversation you had answered got no badge
  and was not in the category's list.
- **The tooltips of the buttons in the list can be seen.** They were cut off at
  the edge of the row.
- **Split views show the date.** Mail that was days old had only a clock time.
- **A list opens at its first mail.** With one folder scrolled down, the next
  folder, search or page opened as far down. Closing a mail still takes you back
  to where you were.
- **Mail you just deleted shows up in an open Trash by itself.**
- **Buttons of a row no longer lie over its text,** and the three dots are level
  with the buttons beside them.
- **Two different emails with the same message ID are both shown.** Some senders
  give several emails one ID. Only one of them was shown, a forged email could
  take the place of a real one, and deleting or archiving could reach the wrong
  one on the server. Each is now an email of its own, with its own sender and
  text, also when a program sends two alike within seconds, and every action
  goes to the one you see. An answer to such an email still joins the
  conversation in the other person's mail program. An email that was hidden this
  way appears after the update.
- **A folder that was renamed in webmail or on another device is renamed here
  too.** The old name stayed in the sidebar with all its mail, beside the new
  one, and archiving, starring or deleting that mail failed every time. The
  folder now takes its new name and keeps its labels, snoozed mail, settings and
  waiting actions, and filters that move mail there use the new name. What you
  do with its mail before the app has noticed the new name works too, and never
  reaches the mail of a new folder that was given the old name. A list that
  shows both names already is put right after the update. A folder with no mail
  in it cannot be recognised, and counts as a new one.
- **A folder that was deleted in webmail goes away here too,** with the mail
  that was in it. Mail that is also in another folder stays there. The folder
  goes only after your mail server left it out twice in a row and says itself
  that it does not exist: a lost connection never removes a folder.
- **Folder names that differ only in capital letters work.** After "Clients" was
  renamed to "clients", new mail in it did not arrive and actions on it failed.
  Two folders such as "Projects" and "projects" are now both shown, each with
  its own mail.
- **Mail you move on another device keeps its labels.** Moved in webmail or on
  your phone, it was treated as new mail: labels, categories and a snooze were
  lost, filters ran again, and you could be notified again.
- **A folder of yours that is called "All Mail" no longer stops the download of
  the others.** Older mail in all other folders was not downloaded, so search
  did not find it and the folders showed no unread counts.
- **Categories are no longer wiped by "Important".** An email with a category,
  such as Meetings, lost it a few seconds after you also marked it Important, or
  after another mail app did. The same happened to a category you had set by
  hand when you archived the email on a server that cannot move mail, and when
  the server numbered a folder anew. The category now stays, whether you or the
  AI chose it, and the list shows a change without being opened again, in All
  Inboxes for every account.
- **A second account gets all its mail at once.** After the first account had
  finished, an account you added got only its newest mail. Older mail and all
  other folders could wait for half an hour, and until then a search said that
  nothing was found.
- **Folder totals are right after a filter and after sending.** When a filter or
  the spam check moved new mail, or you sent an email, the total of the folder
  it went to stayed as it was, and Overview and Inbox Agent repeated the wrong
  number.
- **A deleted reply can be read in Trash.** When only one email of a
  conversation was in Trash or Spam, its row opened the emails that were not,
  under the wrong name, while "Delete forever" was about the one you could not
  see. Trash and Spam now open what is in them.
- **The last lines of some messages were cut off.** Mail that begins with a
  heading, or keeps a margin around itself, was shown in an area that was too
  short, every second time. Mail that asks to be as tall as the window no longer
  grows longer and longer while it is open.
- **In dark mode, some messages lost their own layout.** This happened to mail
  whose style sheet stands before its text without the usual frame around both.
- **A mail you mark as unread on another device stays unread** while it is open
  in Sarv Inbox. The app used to mark it as read again after a few seconds. It
  now marks a mail as read once each time you open it, not twice.
- **An encrypted answer looks right in Chat view.** Your own message showed its
  whole source, several screens of code, above its text.
- **A message you have just sent encrypted says so at once.** Its card has the
  "Encrypted" mark and names the files that went with it. Before, it looked like
  ordinary mail, without the files, until you opened the conversation again. In
  Chat view an encrypted forward shows your own words, without an empty
  "Forwarded Message" heading below them.
- **Reply on a very large mail opens at once.** The window stood still for five
  seconds.
- **The entries of a message's menu stand on one line**, with icons of one size.
- **Mail without a sender says "(no sender)"** in the list and in the mail,
  instead of nothing.
- **Folders have their own names in the left bar.** On some servers "Treasurer"
  was shown as "INBOX.Treasurer".
- **Enter opens the mail you moved to with j or k.** After a click on a folder
  it opened that folder again.
- **Moving many emails survives quitting.** When you moved, archived, deleted or
  reported many emails and closed the app a moment later, only some of them were
  moved, and the others came back without a word. All of them are now written
  down before the first one moves, from every folder you selected them in, and
  the app goes on at the next start.
- **New mail keeps coming after the server refused a change.** Four refused
  stars or read marks took up all connections of the account for minutes, and no
  sync could run in that time.
- **A refused change takes back only itself.** A label or a star you set while
  the mail server was still busy with a move, a copy or a read mark was lost
  when the server refused that change. It stays now, and so does a later move.
- **A refused copy says how many emails were not copied.**
- **New-mail notifications say "important" only for important mail.** Many
  ordinary emails at once were announced as "84 new important emails".
- **A label inside another one gets the right folder on the mail server.** With
  "Show in webmail", the folder name had a slash in it on servers that separate
  folders with a dot. A label that is also a folder is listed once in the
  sidebar.
- **"Check your connection" is said only when there is no connection.** When the
  server was reached and refused, the message now says so.
- **An AI server on your own computer can be connected.** Ollama, LM Studio and
  others under http://localhost were offered in the setup, but the installed app
  could never reach them. Plain http still works for this computer only.
- **"Skip AI checks" keeps the AI away from the mail everywhere in the
  background.** Mail of such a filter was still sent to your AI provider to
  split its first email into messages, also when you only opened it, and to read
  the sender's signature. What you start yourself, such as a summary, still
  works.
- **Testing an AI provider can be stopped,** and it ends by itself after a
  minute. The result stays until you test again. It used to vanish after five
  seconds.
- **Mail with a category you or your mail server gave it is no longer
  "pending"** on the AI dashboard. The number never reached zero.
- **Inbox Agent names the AI provider when the provider is the problem.** It
  blamed your internet connection. For a model on your own computer it now says
  to check that it is running, and so do "Test" and the provider setup. When
  your own provider has no credit left, "Polish" no longer speaks of a Sarv
  wallet.
- **The number on a tile of the AI dashboard matches the list it opens.** The
  tiles count your Inbox, and open it whatever folder you were in before.
- **The card for deleting a filter says what happens:** that it stops acting on
  new mail. A card you cancelled or undid no longer promises a lasting effect.
- **Small things in Inbox Agent.** An answer that was cut off says so. A refused
  answer to a mere question no longer says that nothing was changed. Approve and
  Cancel of a new card are in view at once. The approval button no longer covers
  the page buttons of the list, and the handle to resize the panel no longer
  covers the approval mode. A new chat keeps the accounts you chose. An account
  you add while the app is open can be asked about at once, and a label the agent
  makes stands in the sidebar and on the mail at once.
- **"Your active hours" shows its bars.** The chart was always empty. It and
  "Learned from" now describe only what you did, not what the AI did by itself.
  Replies the AI sent on its own are no longer taken for yours: three of them
  made their recipient a VIP, and their wording passed for your way of writing.
- **"Add link" works.** The button in the writing window and in the signature
  did nothing. It now asks for the address in a small window: "example.com" and
  "anna@example.com" are enough, and an address no mail app opens is refused.
- **Text you did not save is asked about in more places**: an event in the
  calendar, a name you change in Contacts, and the forms under Security. Another
  section, day or person, or a notification, took it away without a word.
- **A narrow list still shows the subject.** With two category badges in a row
  of the compact list there was no room left for it. The badges give way now.
- **Folding arrows and the menus of a filter have names** for screen readers.
- **Marking emails read in the list changes the numbers in the sidebar once.**
  The change was taken off twice: with three of five emails read, the Inbox
  showed no unread mail until the next sync.
- **A mail that quotes a whole web page can be found by its own words.** The
  list and the search knew only the quoted part. This is for mail that arrives
  from now on.
- **The signature of a saved forward stands above the forwarded message.** A
  forward finished from Drafts had it at the very end. The writing window says
  where it goes.
- **Undo is grey in a reply you have not written in.** It was offered, and did
  nothing.
- **An answer to a message you sent a moment ago quotes your name.** It said
  "asha wrote:", with the first part of your address.
- **A problem with the key file is named as one.** If `db-key.bin`, the file
  that unlocks your saved data, was empty, damaged, could not be read or came
  from another computer, the message blamed your keychain and gave steps that
  could not help. It now names the file and its folder, says what is wrong with
  it and what to do, also when your keychain was reset and the key in it is
  gone. Nothing is deleted or changed.
- **A file that may not be opened is named.** When the permissions of your
  accounts file or of a mailbox are wrong, or the disk refuses, the message says
  which file it is and where. The other accounts keep working, and a mailbox
  opens without a restart once its file can be opened again.
- **Reconnect works after the window lost its saved data.** The account on
  screen stayed "Disconnected", whatever you clicked.
- **A message cannot be sent without an account, and the window says so.** It
  asks you to add one. Your text stays, and the notice about the failed send
  goes when the message is sent.
- **The Add account window is above an open message**, and Escape closes it
  after a click beside its fields.
- **"Enter the current password" puts the cursor in the password field.**
- **A mailbox that could not be opened says so in the sidebar** instead of "No
  folders yet. Click sync below".
- **The dark background behind windows in Settings covers the whole window.** A
  bright strip was left at the top.
- **A key you import while writing is used at once.** An open message went on
  saying that there is no key, and offered to send without encryption. Send also
  looks once more before it asks. Settings → Encryption shows a new key without
  being opened again.
- **Phone numbers are no longer missed, or lost again.** When Scan ran before
  the text of an email was downloaded, the contact stayed without a number. A
  number known only from a signature that somebody else quoted was gone after
  the next Scan. And the number of a person who was quoted could stand as the
  office number of whoever quoted them. The first Scan after the update reads
  all email once more, so it takes longer than usual.
- **Deleting a contact asks inside the app.** A system message box stopped the
  whole window, and new mail with it.
- **A refused label name says why where you can see it.** At the bottom of a
  long list the reason was drawn out of sight.
- **"u" takes back a send or a delete wherever its message is shown.** The note
  "Press u to undo" also stands in Calendar, Contacts and Settings and over an
  open window or menu, but the key worked only in the mail list. The other mail
  keys still do nothing there. While the app asks you something ("Save this
  draft?"), answer first; u works again after that.
- **What you type while a draft is being saved is saved as well.** With a slow
  mail server or a large file, the text typed during the upload stayed out of
  Drafts until your next change, or until you closed the message.
- **Clicking the draft you are writing brings its window forward.** Its text was
  taken back to the last saved copy, and the rest became a second draft. A
  minimized window now opens too, also for an answer to a conversation, which
  then stays open behind it, and the cursor is in the text.
- **The send keys never answer a question.** Cmd/Ctrl+Enter pressed twice said
  "Send anyway" to "Send without an attachment?" before you could read it. Enter
  and the buttons still answer.
- **A quick Tab after a name takes that person.** The name stayed in the To
  field as text when you pressed Tab before the list had caught up. If the
  person on screen no longer fits what you typed, or nobody is on screen yet,
  nobody is added and the cursor waits in the field. A list no longer opens
  under To once you are in another field.
- **An unsent answer no longer takes your keys.** After a delete, or with Older
  and Newer, the next conversation could open with an answer you had not sent,
  and the cursor was in it: the "u" for Undo was typed into your answer. The
  answer still opens; press r or click it to write on. r leaves the people it is
  addressed to as they are.
- **Your saved drafts stay.** Sending or discarding one reply deleted every
  other draft you had saved in that conversation, here and on the mail server.
  So did an automatic reply. Now only the message you sent or discarded goes,
  and what the AI had drafted by itself.
- **A draft written or changed without a connection reaches the mail server.**
  It used to stay on this computer, and the older version on the server was
  deleted all the same. The app now uploads the draft soon after it is connected
  again, also after a restart, and only then removes the older version. The
  Drafts list no longer shows "Draft (2)" for one message.
- **Undo send brings everything back**: Encrypt, Sign, the read receipt and the
  reminder. Before, a message that was encrypted could go out readable the
  second time. "Restore" after a crash brings back whether the message was
  signed.
- **Undo works after you have moved on.** If you went to another folder,
  conversation, account or screen before you clicked Undo, a reply or forward
  written below its message did not come back, and its text was lost. Now its
  conversation opens again with the text in it.
- **A clicked draft opens.** After an answer was sent or a draft was closed, a
  click on another draft of that conversation, for example in Drafts, did nothing
  until the app was restarted.
- **A reply you began on your phone quotes the message once**, not twice. Your
  signature goes above the quoted text.
- **A conversation shows at once that Auto-send has answered**, and a line tells
  you if you are writing a reply yourself.
- **A reply being written stays in its box** when a new message is shown in the
  conversation or a deleted one is brought back.
- **Conversations open where you begin to read.** With the first message unread,
  they open at the top, also with Older and Newer. A message taller than the
  window shows its sender first.
- **Filters are made for the right account.** "Filter messages like this" on
  another account's mail in All Inboxes made the filter in the open account. The
  Filters page now names the account and changes with it.
- **After you choose a reminder time, you can go on typing**, and Cmd+Enter
  (Ctrl+Enter) sends.
- **Auto-send no longer answers mail that a program sent.** An out-of-office
  notice was answered, the answer to it was answered again, and two machines
  could go on writing to each other. Automatic replies and bounces now get no
  draft and no answer, also those of older out-of-office programs. Mail from a
  mailing list or a bulk sender, and mail that asks for no automatic answer,
  gets a draft at most. A conversation gets one automatic answer; the next one
  waits as a draft until you have written in it yourself. Every reply Auto-send
  sends now says that it is automatic, so other mail systems do not answer it.
- **Auto-send no longer answers mail you have just deleted or reported as
  spam**, nor mail that a filter moved to Trash, also when you do it while the
  reply is still being written.
- **Auto-send stays out while you are writing an answer yourself.** It used to
  notice only a saved draft, so a reply could go out while you were typing one.
  An answer of yours that still waits in the Outbox (while you can undo it,
  until the time you chose, or without a connection) counts too, so nobody gets
  two.
- **A reply that Auto-send was sending when the app ended is not offered again
  as an unsent draft.** Activity says "Drafted reply, may have been sent".
- **Polish with AI loads no pictures the AI wrote.** A note hidden in an email
  could make the AI add an invisible picture whose address carried text of your
  conversation; it was loaded in the preview and sent with your mail. Only
  pictures from your own draft are kept now, and the preview loads nothing from
  the web by itself.
- **The Inbox Agent reads amounts and times the way they are written in other
  countries.** "12.300 EUR", "1.200,50 EUR", "12 300 EUR", "1,25,000" and "14
  Uhr" are understood, and right answers about them are no longer refused. Wrong
  ones that used to pass as verified, such as 12.3 EUR for 12.300 EUR or 250 EUR
  for 1.250.000 EUR, are left out.
- **An empty line between two paragraphs reaches the recipient.** It had no
  height in the mail that was sent. The plain-text version has one empty line
  for each one you typed, no longer three.
- **The small Inbox Agent panel stays closed** after a visit to the full Inbox
  Agent page, until there is something new.
- **A change card of the Inbox Agent says "It no longer exists."** for an email
  that was deleted elsewhere in the moment you approved, instead of "Done".
- **New mail no longer waits unseen while the app says "Live".** An account that
  was not the open one at the start has one connection to its server. After the
  app had looked something up in another folder, that connection could wait
  there instead of in the Inbox, and new mail came minutes later. It now goes
  back to the Inbox after every job, also after something you do to an email in
  another folder.
- **Mail that another device or a rule on the server files into a folder is
  found.** It was in no list and no search until you opened that folder or
  started the app again. The app now looks for it every five minutes, without a
  notification, as it did not come into your Inbox.
- **Labels with "Show in webmail" keep their mail.**
  - A label you put on an email no longer comes off by itself after a few
    minutes.
  - Mail that another device moved into the label's folder is under the label
    when you open it, also on servers that keep every folder below "INBOX", and
    `label:` finds it.
  - Such an email lies in the label's folder on the server, so its label cannot
    be taken off. The app says so. Before, the email was in no list any more.
    Move it to another folder to take the label off.
  - After you rename or remove such a label, its old folder shows only the mail
    that is in it.
- **A label that could not be saved is taken back on screen, and the app says
  why.**
- **The keys no longer hide the email you are at.** Going up with `k` or the up
  arrow put the chosen row under the heading of its section, so `d` or `e` acted
  on an email you could not see. The same happened at the lower end of a list of
  more than 100 emails, where the bar with the page numbers covered the row.
- **Enter in the search box goes to the results.** The next `j` or down arrow
  walks through them instead of being typed into the box. The down arrow does
  the same, and searches first when the box holds something you have not
  searched for yet.
- **`u` says so when there is nothing to undo**: "Nothing to undo. Deleted mail
  is in Trash."
- **The folders of the AI's categories stay out of your folder list** on servers
  that keep every folder below "INBOX".
- **An email no longer leaves the Inbox list because one with the same number
  went from another folder.** This could happen on some servers when a draft was
  thrown away or a folder was emptied in an account that was not the open one at
  the start.
- **A meeting you deleted from the calendar can be answered again.** The
  invitation still said "Added to Inbox calendar" and every answer was refused.
  It now says that the meeting is not in your calendar. Accept and Tentative put
  it back; Decline only tells the organizer. An Accept that was still waiting to
  be sent when you deleted the meeting is not sent, and the invitation says so.
- **An invitation shows how the meeting repeats**, such as "Every week, 5
  times", before you answer for all of its dates.
- **The button that hands an invitation to another calendar app says so**: "Open
  in calendar app" instead of "Add to calendar", which read as if the meeting
  were not on your Inbox calendar or had been added for certain.
- **A weekly event follows its start date.** Moving the start to another day
  kept the old day ticked, and saving was refused. Days you ticked yourself
  stay.
- **Blocked senders and the Spam list say which account they belong to.**
- **Removing an account names drafts that exist only on this computer**, before
  they are deleted with it.
- **The mail connection comes back by itself after "Compress".**
- **A setting changed just before the app is killed or crashes is kept.**
- **The "Extensions did not start" notice** begins with what to do, and goes
  away once they are on again, also when you turn them on, off or remove them
  one by one. The next start then no longer holds them back.
- **Contacts**: sorting by name starts at A, also for names such as Łukasz, and
  the order button names the order it gives. After "Scan", the open contact
  shows what was found.
- **Uninstalling an extension asks with its name.**
- **General and Appearance settings fit the smallest window.**
- **Error messages no longer show technical text from a server or from your
  computer.** On the Security page, in the AI features and in what an extension
  is told, a failure is now described in a plain sentence or by a short code.
  This includes the reply of an AI server you run yourself.
- **The paperclip in the list is right as soon as the mail's text is there.** A
  file that is found only when the text is loaded now shows at once; before, the
  row stayed without a paperclip until the list was read again.
- **A picture with brackets in its name, such as "photo(1).png", is no longer
  listed as a file when the mail already shows it.**
- **A limit or a refusal by your AI provider is no longer blamed on Sarv.** With
  OpenAI, Gemini or your own server, the message now says what happened (too
  many requests, no credit left, key refused) without naming a Sarv account you
  may not have, and it no longer says that the app is still retrying when it has
  stopped.
- **A mail that writes about a picture inside it no longer shows a block of
  letters.** Its text stays as written, and a picture that the mail does not
  show is listed as a file. A mail downloaded by an older version keeps the old
  text.

## [1.5.4] - 2026-12-22

### Security
- **Error messages no longer show technical details.** When something fails,
  Sarv Inbox now says what went wrong in its own words — for example that it
  could not reach the server, that the server did not accept the sign-in, or
  that your filters could not be saved — instead of passing on the raw text of
  the error, which could include a mail server's reply, your address, a
  rejected recipient, a file's location on your computer, a database table or
  a server name. This covers the whole app: reading, moving, labelling and
  searching mail, attachments, connecting, syncing, sending, drafts, the spam
  filter, image loading, unsubscribing, folders, follow-ups, notifications,
  calendar, contacts, AI sorting, the Inbox Agent (whose chats no longer save
  such text either), accounts, sign-in, saved passwords, settings, OpenPGP,
  storage, data reset, default apps, crash reports, updates, extensions and
  the antivirus scanner. Messages written for you are still shown as before:
  why a scan blocked a download, that a label name is already in use, a time
  that does not exist because the clocks change, a cancelled sign-in, that the
  other app must be quit first. An AI provider's own reason (a bad key, no
  credits) is still named, read from a known error code and never from its
  error page. Sarv Inbox's own log still records what kind of failure it was,
  without that text.
- **The Outbox and the list of failed server actions no longer show the mail
  server's reply.** A message the server refused now says so in a fixed
  sentence with the server's reply code ("The server did not accept this
  message (reply code 550).") instead of the reply, which names the rejected
  recipient; a refused sign-in or a lost connection says that. A failed
  server action (a move, a delete, a flag) no longer shows the command Sarv
  Inbox sent, which named the folder and the message, or the server's answer:
  it says the server did not accept the change, naming the server's code for
  it when there is one. A meeting response the Outbox could not send says
  "Your response could not be sent."
- **A connection problem still tells you what went wrong, in plain words.**
  Adding or reconnecting an account now says whether the server did not accept
  the sign-in, the server could not be reached, it took too long to answer,
  its certificate is not trusted, or it would not encrypt the connection. The
  same goes for the outgoing mail server, so a wrong sending password reads as
  a refused sign-in rather than "could not connect". A Google, Microsoft,
  Yahoo or Sarv sign-in that Sarv Inbox refused to send to a server that is
  not that provider's own now says that nothing was contacted and to check the
  server name, instead of asking you to sign in again.
- **Extensions are told less.** An extension's panel is no longer handed the
  error text of a request Sarv Inbox could not complete, or of a failed
  attachment scan; it gets a fixed sentence, or Sarv Inbox's own reason when
  there is one (for example that a scan target changed, or that scanning a
  message's text needs your consent). When an extension cannot start or
  stop, Settings → Extensions shows a fixed sentence with a short code instead
  of the extension's own error text, which could name a file on your computer
  or say anything its author chose; development builds still show the full
  text. An extension registry that cannot be reached says so and keeps the
  last copy Sarv Inbox saved, and an install whose permissions changed or
  whose download does not match is refused with a sentence that says which,
  without quoting the registry's data.
- **A released Sarv Inbox no longer starts with certificate checks switched
  off.** If it is launched with an option that makes it accept any
  certificate (`--ignore-certificate-errors`, its
  `--ignore-certificate-errors-spki-list` form, or `--allow-insecure-localhost`),
  or with `--disable-web-security`, it refuses to start, says which option,
  and records it in its log, the same way it already refuses debugging
  options. Each release is now checked for this before it is published.
- **Error messages at startup no longer show technical details.** If Sarv
  Inbox cannot load the part it needs to open its databases, it now says so in
  plain words, that nothing was changed or deleted, and to install it again,
  instead of showing a developer command and the system's error. If a
  calendar file you open with Sarv Inbox cannot be read, it shows one plain
  sentence instead of the system's error, which could include the file's
  full location. If resetting Sarv Inbox's data fails, it says in plain words
  that it stopped before opening anything, to close other Sarv Inbox windows
  and try again, and that part of the data may already be erased, instead of
  the system's error, which could name a folder in your user profile. The
  details still go to Sarv Inbox's log for support.
- **One-click unsubscribe can no longer be aimed at your own network.** The
  address in a message's unsubscribe header is chosen by its sender. Sarv Inbox
  now sends the one-click request only to a public secure web address on the
  standard port, for the first address and for every redirect, and refuses a
  name that leads to your router, this computer or another private address
  before connecting. A refused link says so and nothing is sent.
- **Deleting a single email forever now needs Trash and your confirmation.**
  The app's internal request to permanently delete one message used to work on
  a message in any folder, with no confirmation attached. It now deletes
  forever only a message that is itself in Trash, after you confirmed "delete
  forever". A message shown in the Trash view but still filed elsewhere, such
  as another message of a conversation in Trash, is moved to Trash instead and
  Sarv Inbox tells you so, the same rule selecting several messages follows.
  If a delete cannot be done, the message comes back on screen and Sarv Inbox
  says why.
- **Saved mailbox passwords are kept only for accounts that are set up.** A
  saved mailbox password can only be saved, deleted or revealed for an account
  that is set up in Sarv Inbox (or the one you are adding right now); if the
  account list cannot be read, nothing is changed or revealed. Passwords an
  older version left in the window's own storage for an account that is no
  longer set up are now deleted when they are moved to secure storage, instead
  of being kept there. The Touch ID prompt for revealing a saved password now
  names the account and server it belongs to.
- **The app window can only store its own settings.** It can store them only
  as text, and settings Sarv Inbox keeps for itself can no longer be changed
  from the window.
- **AI keys are sent more carefully.** A saved AI key is never sent while Sarv
  Inbox cannot read the key store (for example, a locked keychain): background
  AI waits, says why and tries again by itself for a while, instead of sending
  mail to the provider without the key. The same goes for a key an older
  version saved that cannot be decrypted right now. A saved AI key is moved to
  a new address only when that address is the same server on https, and never
  to an address carrying a user name or password. The background AI and the
  Inbox Agent now reach your AI provider through the same network path as the
  rest of the app, so a company gateway that works in one place works in all
  of them.
- **Removing Sarv AI now signs you out of Sarv.** If you signed in with Sarv
  only to use its AI, removing that AI provider in Settings → AI now deletes
  the Sarv sign-in from this computer and ends it at Sarv, the same way
  removing a Sarv mailbox does. If Sarv can't confirm it, Sarv Inbox tells you.
  If Sarv Inbox cannot check whether a mailbox still uses that sign-in, it
  keeps the sign-in, says so, and offers to end it.
  A sign-in that one of your Sarv mailboxes still uses stays signed in, and so
  does one another AI provider still uses.
- **The app's log no longer contains your email address or your
  correspondents'.** The background AI wrote your own address when it started
  and after the first sync, a Gmail account's address when it fetched a token
  for its labels, the address of an AI provider sign-in that was removed, and
  (with detailed logging on) each sender's address as their mail was sorted;
  connecting an account or its sending wrote your user name, and finding an
  account again at startup wrote its address; account-related lines wrote
  account ids, which spell out your address. Those lines now name the account
  by a short code instead, so a log you attach to a bug report does not say
  whose mailbox it is.
- **The app's log records what kind of failure it was, not the error's text,**
  for calendar reminders and invitations, the antivirus scanner starting,
  saving a sender's encryption key from an incoming message, installing and
  updating extensions, an extension that could not start or stop, a spam
  report's server move, and a sent message's copy in the Sent folder that
  could not be saved yet. That text could quote an event, a file's location,
  a folder name or a mail server's reply.
- **Each sign-in now also logs the step that asks the provider which account
  signed in.** As every sign-in and refresh already writes one line saying
  what was asked and what the provider answered, that step now writes one
  too: the provider, its answer's status, the outcome and how long it took,
  never your address, the sign-in token or the provider's reply.
- **More saved secrets are recorded in the app log when they are opened.** The
  first time in each run that Sarv Inbox opens your OpenPGP private keys, an
  antivirus scanner's saved credential or the saved settings of the AI
  provider used for background sorting, its log now says which one and how it
  was protected — never the secret itself — as it already did for passwords,
  sign-in tokens, AI keys and the database key.

### Fixed
- **Sarv Inbox no longer refuses to start on a Mac whose keychain is open but
  turns down every request to unlock it.** This can happen when the Mac's
  keychain password has fallen out of step with its sign-in password: the
  keychain stays open and usable, yet each launch stopped with "Your operating
  system's secure storage is unavailable" (macOS Keychain status -25293). Sarv
  Inbox now first checks, without asking you anything, whether the keychain is
  already open, and if it is, goes straight to confirming that it can protect
  your saved data. It asks macOS to unlock the keychain only when it is
  locked. If secure storage still does not work with the keychain open, the
  message now says so, and Try again restarts Sarv Inbox to check again,
  instead of asking for your password or saying that macOS rejected access.
- **Correction to the 1.5.3 notes:** they said a certificate authority your
  administrator adds for the whole computer is honoured. That is not so for
  the `NODE_EXTRA_CA_CERTS` setting: released versions of Sarv Inbox,
  1.5.3 included, ignore it, so mail and sign-in connections trust only the
  standard public certificate authorities and any server certificate you
  approved yourself. Nothing about this changes in this release.
- **Sarv AI set up without a Sarv mailbox no longer disappears when Sarv Inbox
  restarts.** It was removed at every start because no mailbox used its
  sign-in, which also left that sign-in behind with no way to remove it.
- **A briefly locked keychain no longer makes Sarv Inbox forget your AI
  provider.** Only a provider address that is not allowed (not HTTPS, not a web
  address, or one with a password in it) makes the background AI forget the
  saved provider; any other refusal leaves it in place for the next start.
- **"Start Processing" in the AI dashboard no longer spins forever when the run
  cannot start.** The button now comes back with a short sentence saying why.
- **A refused password or revoked sign-in at startup still asks you to sign
  in again.** The app used to recognise it from the error's wording; it now
  goes by the reason the app records, so the prompt keeps appearing when it
  should (and not for a network blip).
- **A sign-in the mail server refuses in unusual words is now recognised.**
  When a server turns down the password or sign-in with a reply Sarv Inbox did
  not know, such as Microsoft 365's "AUTHENTICATE failed", Sarv Inbox now asks
  you to sign in again (for a Google, Microsoft, Yahoo or Sarv sign-in, after
  one try with a fresh token) instead of retrying it in the background
  forever. A server that is only briefly unable to check the password, or
  that is limiting connections for now, no longer makes Sarv Inbox ask you to
  sign in again.
- **Sarv Inbox tells you when it could not save a password you typed.** If the
  password cannot be saved (for example while the system keychain is locked),
  a notice says so and offers to try again; the account keeps working until
  you quit. Before, the password was silently not saved and Sarv Inbox asked
  for it again after the next restart. A password an older version saved that
  could not be moved to the keychain is no longer lost when you add or switch
  accounts.
- **Removing an account says when its sign-in is still active.** If Sarv Inbox
  could not check, right after removing a Google, Microsoft, Yahoo or Sarv
  account, whether another of your accounts still uses the same sign-in, it
  keeps that sign-in rather than guess. It used to say nothing; it now tells
  you the sign-in is still active on this computer and offers to end it.
- **Attachments that cannot be opened now say why.** Opening an attachment no
  app on this computer can open, or of a type Sarv Inbox never hands to
  another app, now says so instead of "The attachment could not be opened.
  Try again." Opening such a file from Downloads no longer claims it is
  gone.
- **"Discard" on a failed server action no longer removes one that is about
  to be retried.** If you pressed Retry (or the app retried on its own) and
  then Discard on the same action, for example from an Outbox tab opened
  earlier, the pending change (a move, a delete, a flag) was dropped for good
  and never reached the server. Discard now removes an action only while it
  is still failed.
- **A server search from a folder that no longer exists no longer searches
  your Inbox instead.** It now says the folder is not available for a server
  search, rather than pulling Inbox results into the local copy as if they
  belonged to that folder.
- **The update window's reason for a failed check reads as its own
  sentence.** It showed "The last check failed: The update server…", with a
  capital letter after the colon.

### Removed
- Unused internal functions removed. Nothing you use changes.

## [1.5.3] - 2026-12-19

> **1.5.3 is for macOS and Linux only.** The service that signs the Windows
> installer is moving, so this release has no Windows installer. Windows
> gets these same fixes in 1.5.4. Until then Windows stays on 1.5.2, and
> its update check may say it couldn't check for updates: that is expected
> and nothing needs doing. It updates itself once 1.5.4 is out.

### Security
- **A released Sarv Inbox no longer starts with debugging switched on.** If it
  is launched with a debugging or diagnostics switch (such as
  `--remote-debugging-port`, Chromium's logging, network log or tracing, or a
  TLS key log), it refuses to start, says which one, and records it in its log,
  instead of letting another program attach to its window or write its traffic
  and console to a file. If one of the matching environment variables is set on
  the computer, Sarv Inbox restarts once without it instead of refusing, so
  opening mail links and updates keep working. A setting that would turn off
  certificate checks is ignored, a certificate authority your administrator
  added for the whole computer is honoured like the system's own, and its log
  stays at the normal level whatever the environment asks for.
- **Releases no longer include source maps,** and each release is now checked
  for them before it is published.
- **Attachments must be what their names say before they open.** Before Sarv
  Inbox previews an attachment or opens it in another app, it now checks that
  the file's contents match its type — that a `.pdf` really is a PDF, a `.png`
  an image, a `.docx` a Word document. A file that does not match (for example
  a web page or a program named like a document) is not previewed or opened;
  the attachment panel says why and offers **Save a copy**, which still works.
  Some reports exported by older tools (an `.xls` that is really a web page or
  CSV, a `.doc` that is really RTF) are among these: save them and open them
  yourself.
- **SVG and XML attachments no longer open in another app.** On many
  computers they open in a web browser, which can run what is inside them.
  They are still shown in Sarv Inbox's own viewer, and you can save a copy.
- **Files you attach or forward are checked too.** A file whose contents do
  not match its name (for example a report that is really a web page but is
  named `.xls`), and a program or script (such as `.exe`, `.msi`, `.bat`,
  `.js`, `.jar`, `.dmg`, `.sh`), is attached or sent only after you confirm
  it: Sarv Inbox names the file and says what it really looks like, and Cancel
  is the default. A program named like a document is called a program.
- **Only accounts that signed in can be added.** Inbox now adds an account to
  its list of accounts only after it has seen that account sign in while you
  added it. The window alone can no longer list an account, which would have
  made Inbox create an empty mailbox for it. Renaming, reordering and changing
  the settings of your accounts work as before.
- **Older account ids are updated only to their own new form.** The one-time
  update of account ids from older versions now checks that the new id is the
  one that account's own address and server give, and that no other account
  already has it. Anything else is refused and nothing is moved, so one
  account's saved password, cached attachments or mail can never end up under
  another account.
- **An account connects only with its own saved password or sign-in.** With
  more than one mailbox set up, the settings an account connected with could
  name one of your other mailboxes, and Sarv Inbox would use that mailbox's
  saved password or Google, Microsoft, Yahoo or Sarv sign-in, so its mail
  could land in the wrong account or a message could be sent from the wrong
  one. Now each account's connection, background sync, sending and Inbox Agent
  download uses only that account's own saved password or sign-in, for its own
  address and server, and a password typed into an account's settings is used
  only for that account's own user and server. Anything else is refused with a
  message saying what to do.
- **Sending and saving drafts take only what you wrote and attached.** A
  message or draft whose text or attachment points at a file on your computer
  or at a web address, instead of carrying the content itself, is refused with
  a plain message, and the app never reads that file or opens that address to
  fill it in.
- **Unsubscribing acts only for the account the message belongs to.** If that
  account is not available, the unsubscribe is refused instead of being run
  from the account you have open.
- **Discarding a draft can only delete drafts.** It no longer removes an
  ordinary message that happens to share the draft's identifier.
- **An extension gets your mail only if you let it read mail.** Summarising a
  conversation with an extension now goes only to an extension you allowed to
  read your email. One that offers to summarise but was never given that
  permission is skipped: another summariser you allowed answers instead, or
  Inbox summarises the conversation itself.
- **A saved AI key goes only to the address it was saved for.** An API key is
  now always saved together with the provider address you entered it for. A key
  saved by an older version without one is used only at its provider's own
  address (OpenAI or Gemini); for any other provider Inbox asks you to enter the
  key again in Settings → AI.
- **Connection security "None" now works only for a mail server on this
  computer.** An account set to None (no encryption) connects only when its
  server is this computer, such as a local bridge on 127.0.0.1. For any other
  server Sarv Inbox no longer connects or sends, and says so: open
  **Settings → Accounts**, edit the account's server settings and choose
  **SSL/TLS** or **STARTTLS** (most providers offer SSL/TLS on port 993 for
  incoming and 465 for sending mail). The account forms offer None only for a
  server on this computer.
- **Short links always ask before they open.** Links through bit.ly,
  tinyurl.com and the other widely used link shorteners now always show the
  warning, without "Don't ask again", since a short link can lead anywhere. A
  shortener you chose "Don't ask again" for before asks again.
- **"Don't ask again" now covers only secure links.** A site you chose "Don't
  ask again" for opens without asking only for its secure (https) links on its
  usual port. A link to it that is not secure (http), or that goes to another
  port, shows the warning again.
- **Sign-in errors no longer copy the provider's reply into the log.** When a
  sign-in or a session refresh is refused, the log and the message keep only
  the error code (such as `invalid_grant`), and every sign-in and refresh writes
  one line saying what was asked and what the provider answered, without any
  code, password or token.
- **Opening saved secrets is now logged, and sign-in lines no longer write your
  address.** The first time in a session that Sarv Inbox opens your saved
  passwords, sign-ins, AI keys, mail settings or the key to its mail database,
  the log notes it and whether your system's secure storage was used, without
  anything secret. Sign-in lines for Google, Microsoft, Yahoo and Sarv
  (refreshes, sign-out, granted permissions) no longer write your email
  address.
- **A crafted message can no longer stall or close the app when it
  arrives.** An email whose HTML was built in an unusual, deeply tangled way
  made the app spend seconds (up to most of a minute) working through it as
  it came in, and some were then stored as unreadable source text instead of
  their message; a few shapes used up the app's memory, so it closed. Such
  mail is now read about as quickly as any other message of its size, and
  its words show in the list and in search as usual. Ordinary mail reads
  exactly as before.
- **A crafted email can no longer hold up Sarv Inbox while it prepares mail
  for AI sorting, reply drafts and summaries.** Malformed HTML, such as
  thousands of unclosed elements or long runs of non-breaking spaces, is now
  read in time proportional to its size.
- **An attachment with a very long name is opened and saved with its own file
  type.** Names too long for the disk are shortened in the middle, never at
  the extension, so a file checked as a `.txt` can never be written as a
  `.bat`.
- **Connection and send failures no longer write your address or the server's
  reply to the log.** The app log records only the kind of failure, and
  messages about an account that cannot be opened no longer include the
  account's address.

### Fixed
- **Long reply chains no longer freeze the reader.** Opening a long
  conversation in which every reply quotes everything before it (a 56-message
  thread was measured) could leave the window unresponsive for close to a
  minute. The chat view now splits each message without copying the whole
  conversation again, the link check reads each message once, and Inbox
  checks each message for suspicious links, finds its inline images, hides its
  quoted history and spots duplicate copies once, instead of again every time
  the conversation redraws or a message in it finishes downloading. That now
  holds however long the conversation is: in the very longest ones, switching
  to the List view or starring a message used to take two to three seconds
  every time. It also no longer prepares the List view's copy of a message
  behind the chat until you switch to the List. What each message shows,
  including its security shield and warnings, is unchanged.
- **The "Something went wrong" screen no longer says the crash was reported
  when it was not.** It says a report was sent only if you turned on crash
  reports and one was actually sent.
- **A setting or account change that could not be saved is no longer reported
  as saved.** When Inbox could not store your account list, the active account
  or a setting, it used to answer as if it had. It now reports the failure, and
  the window logs it and keeps its own copy, which is sent again later.
- **Editing an account's server no longer creates a second account.** Saving
  an account's incoming settings in Settings → Accounts (or in the reconnect
  window) with another IMAP server used to connect the open mailbox to that
  server and save the account again as a new one: after a restart the new one
  was empty and the old one was still listed. An account now keeps its
  incoming server, which is shown but can no longer be typed over; to use a
  different server, add the account again with the new server and remove the
  old one. Its port, connection security and password can still be changed.
- **Signing in with Google, Microsoft or Yahoo from Settings → Accounts with no
  account set up** now adds the account properly, with its own mailbox.
- **"Sent" and "Message sent." only appear when the message went out.** When
  the undo-send window ends, or you press **Send now** on a scheduled message,
  a message that went out always shows as sent, and one that could not be
  sent, is no longer in the Outbox, or whose account is not available says so
  and keeps its draft, instead of showing as sent. Undo send no longer lets a
  message go out before its countdown ends. A message still waiting for the
  connection says it will go out shortly.
- **Retry in the Outbox never sends a message twice,** and says so when the
  message is no longer there instead of reporting it as sent.
- **Undo, Send now and the Outbox act on the right account's message.**
  Switching accounts while the undo countdown runs, or using the Outbox after
  switching, could release, cancel, move, retry or discard a message of the
  other account instead. Each of these now acts only on the message of the
  account it was sent from.
- **A message is no longer sent twice.** When the Outbox of one account was
  being worked through from two places at once — for example a meeting reply
  going out while queued mail was being sent, or right after switching
  accounts — the same message could reach the recipient twice. Each queued
  message is now sent once, and a message interrupted by a crash is still sent
  after the restart.
- **Mail that is only on your computer survives a server renumbering a
  folder.** When a mail server resets a folder's message numbering (a
  rebuilt mailbox, a move to another provider), drafts not yet uploaded and
  sent messages not yet copied to the server were deleted from the app, and
  the folder's older mail was not downloaded again. They are kept now, and
  the folder's history downloads again.
- **Actions waiting to reach the server always land on the right message.**
  If you read, starred, moved, archived or deleted mail while offline and the
  server renumbered that folder before the app reconnected, the action could
  be applied to a different message, including permanently deleting it. The
  app now finds each message again before acting; one it cannot find is left
  as the server has it.
- **Permanently deleting a message, or discarding a draft, removes only that
  message.** It no longer also removes other messages in the folder that
  another email app had only marked for deletion. When the server refuses to
  delete a discarded draft, the app now tries again later instead of treating
  it as gone.
- **Searching a folder that is gone finds nothing.** A search limited to a
  folder the mailbox no longer has used to search every folder instead; it now
  returns no results and a count of zero.
- **Messages sent from an account that is not the one open now leave on time.**
  Scheduled, held or retrying messages of your other accounts are sent when
  they are due, and the Outbox shows them with the account they are from.
- **An account that can't connect securely says so even when it isn't on
  screen.** If another account's server presents an untrusted certificate,
  won't use encryption, or the account is set to connect without encryption,
  the account switcher marks it and a notice names it, with a link to
  Settings → Accounts. Before, it simply stopped receiving mail.
- **Actions you took offline in 1.5.2 are applied after the update.** For
  example archiving everything in the Inbox, marking a whole Spam folder as
  not spam, or emptying Trash, before the app could reconnect.
- **Discarding a Gmail draft while offline removes it from the server too,** so
  it no longer comes back, and discarding a draft right after the server
  renumbered the Drafts folder can no longer delete a different draft.
- **Deleting or moving mail on servers without MOVE or UIDPLUS no longer
  removes messages another email app had marked for deletion,** and a move,
  delete or flag change the server refused is reported as failed instead of
  silently undone.
- **A draft or a sent message's copy whose upload was cut off is no longer
  treated as saved.** The draft stays on this computer and is uploaded on the
  next save, and the Sent copy is retried until it reaches the server.
- **Updating an older account to the current format can no longer leave it
  with an empty mailbox** if the update is interrupted; it finishes at the next
  start.
- **Signing in again from Settings → Accounts for an account other than the
  open one no longer reports a failure.**
- **Removing an account while the app's settings database can't be read no
  longer deletes the account's local mail and then reports a failure.**
  Nothing is removed, and you can try again.
- **Pictures saved under another image format's name preview and open again**
  (a WebP named `.jpg`, a PNG named `.jpeg`), as do PDFs with a few bytes
  before their start and Unicode text files saved without a byte-order mark.
- **Very long reply chains no longer run words together** in their preview
  text, search and AI features, a style sheet inside one no longer appears as
  text, and the reader no longer keeps extra copies of their text in memory
  after you move on.

## [1.5.2] - 2026-12-03

### Added
- **"Filter messages like this" works.** On an email's menu it used to say the
  feature was coming; it now opens Settings → Filters with a new filter for
  that sender, ready to save.
- **Filters can keep the AI away from the mail they match.** A new **Skip AI
  checks** option on each filter stops the AI from sorting matching emails
  into categories, scoring their priority, judging them as spam, acting on them
  or drafting replies to them. It is ticked for every new filter, including
  one made with "Filter messages like this", and can be unticked. Filters you
  already have are unchanged until you tick it. A filter can do only this, and
  Inbox Agent can set it up when you ask.
- **Make a label without leaving a filter.** A filter's "Apply label" action
  now offers **Create new label**, which opens the New label window and picks
  the label you make, so you no longer have to go to Settings → Labels and come
  back.
- **Security → Attachment scanning.** While an antivirus scanner extension is
  turned on, the Security page has a tab for it. It shows whether scanning is
  set up, the scanner's address, which accounts it may scan, and whether its
  sign-in is kept in the system keychain or only until you quit (and when the
  saved one is locked). **Test connection** asks the scanner, with your saved
  setup, whether it still answers and accepts your sign-in, and says which
  ClamAV version it runs and how old its virus definitions are, or why not; it
  changes nothing. **Set up scanning** (or **Sign in again or change setup**)
  opens the scanner setup from there, and the tab shows when the last scan
  failed since Inbox started, and why. When the scanner no longer accepts your
  saved Sarv sign-in (for example once it has expired), setup now offers
  **Sign in with Sarv again**.

### Security
- **OpenPGP failures no longer say what went wrong inside.** When an
  encrypted message cannot be opened, a key cannot be imported, created,
  unlocked or backed up, or a message or draft cannot be encrypted or signed,
  the app now always says "The OpenPGP operation could not be completed."
  Before, the wording changed with the cause (a wrong passphrase, a missing
  key, a damaged or altered message, the system keychain), which could tell
  whoever sent a crafted message how far decryption got, and the encryption
  library's own explanation was written to the app's log file. The log now
  records only the kind of failure. A locked key still offers its passphrase
  prompt, and Settings → Encryption still asks for a passphrase when a key
  needs one and offers to unlock a key before backing it up. A message that
  cannot be opened now offers **Try again** and the same tip whatever the
  reason: if it was encrypted to a key you haven't added, import that key in
  Settings → Encryption. Recipients without a key are still named in the
  composer before you send.
- **Sending a signed message with a locked key asks for its passphrase.**
  When a message you sign needs a key that is still locked this session, the
  composer now comes back with your message and asks for the key's
  passphrase; once it is unlocked, press **Send** again. It comes back with
  the address you chose to send from, so the message is still encrypted and
  signed as that address. A message already waiting in the Outbox that needs
  a locked key (a scheduled send after you restarted the app) now says
  "Unlock your key in Settings → Encryption, then retry."; **Retry** sends it
  once the key is unlocked. Before, such a message failed with no way to tell
  what to do.
- **A link asks before it opens a site the app does not know.** Clicking a
  link in a message, a sender's unsubscribe page, a scanner provider's privacy
  policy or an extension's homepage now shows a warning first. It names the
  site on its own line (a look-alike name written in other alphabets shows in
  its `xn--` form), shows the address, and says when the link is not secure
  (`http`). Nothing opens unless you choose **Open link**; **Cancel** is the
  default. Tick **Don't ask again** for a site you trust and its links open
  without asking from then on; that site only, not other names under it.
  Security → Trusted & blocked links shows how many sites you allowed, and
  **Forget all** takes them back. Links that pass through a link-checking,
  redirect or tracking service (Microsoft Safe Links, Google redirects and
  Translate, t.co, lnkd.in, Proofpoint, Mailchimp, SendGrid, Mandrill) always
  ask and cannot be set to **Don't ask again**, because one such site forwards
  to any other; when the link says where it goes, the warning names that site
  too. The pages the app itself links to (sarv.com, the privacy policy, the
  account pages it points you to), the message menu's **Translate** command
  and email addresses open as before; other pages on Sarv's sites ask like any
  other link.
- **A mail server with its own certificate is trusted only for that exact
  certificate.** The "Allow self-signed / invalid certificates" box is gone: it
  made Sarv Inbox accept any certificate at all for that account. Now, when you
  add a password account, test it, or reconnect it or verify sending in
  Settings → Accounts, and its server presents a certificate your system does
  not trust (a self-signed certificate, or one from your company's own
  authority), Sarv Inbox shows it to you before sending anything: the server,
  who issued it, its dates and its SHA-256 fingerprint. Choose **Trust this
  certificate** only if it matches what your administrator gave you. From then
  on that account accepts exactly that certificate from that server and port,
  and refuses every other one, including a renewed certificate. An expired
  certificate cannot be approved. The account's settings show the trusted
  certificate's fingerprint and when you approved it, with **Remove**.
- **Sarv Inbox never asks about a certificate on its own.** A reconnect after
  waking, a change of network or background syncing that meets a certificate it
  does not trust stops before sending your password and shows a banner instead;
  you review the certificate by reconnecting the account in Settings →
  Accounts. So someone on a public network cannot make a trust question pop up
  for you to click. Accounts that signed in with Google, Microsoft or Sarv are
  not affected: their certificates are always checked as before.
- **Accounts set up with "allow self-signed" need one review.** After this
  update they stop connecting until you open Settings → Accounts and reconnect
  them; you then see the certificate their server presents, once. Approve it and
  they carry on as before.
- **Extensions are unpacked with an up-to-date archive reader.** Installing
  an extension from the marketplace, and the extensions that come with the app,
  now use tar 8. Version 7 had security problems published in December 2026:
  a link that could point outside the extension's folder, archive headers that
  could rename or resize a file, and small archives that could use up memory or
  stop an install from finishing. Extensions were already checked against their
  published checksum and could not include links, so this is an extra layer of
  protection.

### Fixed
- **macOS no longer asks to let "Electron" find devices on your local
  network.** On a network whose DNS server is a local device, such as an office
  router, the app looked up names by asking that server directly, so macOS
  asked for Local Network access, and named the request after a part of the app
  that was still called "Electron". Names are now looked up through macOS
  itself, which needs no such permission, and every part of the app carries the
  Sarv Inbox name. If macOS does ask, for the app's own checks of senders
  against spam blocklists, the request now says Sarv Inbox and why.
- **Inbox Agent remembers the conversation.** Every question in a chat now
  carries the earlier questions and answers of that chat. Before, it did so
  only when the question looked like a follow-up, so a reply such as "find it
  from the email signature" or "yes" lost track of who you were asking about.
  Answers that drew on accounts you have since deselected are still left out.
- **"Draft" shows on every conversation that has one.** A conversation with
  an unsent reply, including one the AI drafted, showed the red "Draft" label
  in the inbox list but not in search results or in category tabs such as
  Needs Response. It now shows in all of them, on every page of a tab, as does the star of a
  conversation starred on another copy. A draft kept in your provider's own
  Drafts folder (for example `INBOX.Drafts`) now counts too.
- **Inbox Agent's "reviewed" count includes the emails it sorted.** After
  sorting every email that matched a request, such as all your unread mail,
  the coverage line under the answer still said "0 of 389 matching messages
  reviewed", because it counted only the emails the agent opened in full. Each
  email the agent sorted now counts, once. An email it could not sort, because
  the AI provider did not answer for its batch, still does not.
- **A change you make for one mailbox never lands in another.** With more than
  one account, trusting a sender, removing a trusted sender, saving or
  discarding a draft, reopening a reply draft, creating or applying a label,
  and caching a conversation summary could, if that account was briefly
  unavailable (for example while it was being compacted), be applied to the
  mailbox you had open instead. A trusted sender's mail skips the spam filter,
  so that one could let a sender's mail through in the wrong account. These now
  stop with an error, and nothing changes in the other mailbox. Thread
  summaries are also kept per account now, so a summary made in All Inboxes is
  shown only on that account's copy of the conversation.
- **A removed account no longer comes back.** A late request for an account
  you had removed (a background check, a switch, a sending connection) could
  recreate a blank database for it, and a change saved while the removal was
  still finishing could put the account back in the list at the next start. The
  app now opens a mailbox only for an account that is set up on this computer,
  and a removed account stays removed until you add it again.
- **Switching accounts that cannot be opened keeps you where you were.** If the
  account you pick (or, after you remove the open account, the next one) cannot
  be opened right now, the app stays on a working mailbox, or shows no account,
  instead of showing one account's name over another account's mail.
- **Compressing the database of the account you have open** no longer leaves
  the app without a mailbox until you restart it.
- **A blocked attachment says why the scan failed.** Viewing, opening or saving
  an attachment that could not be scanned used to say only "scanning failed.
  Try again when the scanner is available.", whatever went wrong. It now says
  which: the scanner is busy with other files, its sign-in is no longer valid
  (sign in again under Security → Attachment scanning), its operator's policy
  refused the request, it could not be reached, its certificate or a redirect
  could not be trusted, it is not accepting files right now, it could not
  finish the file, the attachment could not be fetched from your mail server,
  the scanner changed its privacy terms or scan policy, its virus definitions
  are out of date, or the attachment is too large to scan. An attachment over
  the scanner's size limit no longer tells you to check your connection, and a
  saved scanner sign-in that cannot be opened (a locked keychain) now says so
  instead of a general error. A scan the scanner itself cancelled is no longer
  shown as cancelled by you. The app's log records the kind of failure, never
  the file or the message.

## [1.5.0] - 2026-11-25

### Added
- **Inbox Agent works through a request step by step.** It now decides for
  itself what to look up before it answers: it searches with exact filters
  (sender, date, unread, starred, folder, label, category), counts mail, reads
  whole conversations and attachments, sorts many emails against a question
  you ask ("which of these are about business?"), and looks up your contacts
  and how much mail a sender has sent you. Answers still link to the emails
  they come from. Requests it used to turn down, such as categorizing or
  archiving mail from the chat, now work. A very large clean-up can take more
  than one request.
- **Inbox Agent can change your mail when you ask.** It can mark mail read or
  unread, star or unstar it, archive it, move it to Trash or back, move it to a
  folder, add or remove a label or category, snooze it until a time or wake it,
  and report it as spam or not spam. Each change is a card under the answer
  that lists the emails, and why each was picked when the agent sorted them.
  With **Ask for approval** (every new conversation starts there), nothing
  changes until you choose **Approve**, **Approve selected** or **Cancel**; a
  card can be approved for 30 minutes after the answer arrives. Every applied
  change has **Undo** on its card for 24 hours, and Undo leaves alone any email
  that was changed again since. The agent can pick only emails it found for
  that request, in the accounts you selected, so text inside an email cannot
  point it at other mail. Approving a move to Trash asks you once more. A spam
  report (which also sends that sender's future mail to Spam) and a label that
  does not exist yet always wait for your approval. The agent never deletes
  mail permanently and never sends mail.
- **Protected emails stay as they are unless you tick them.** When a change
  would take mail out of sight (marking it read, archiving it, moving it to
  Trash, another folder or Spam, or snoozing it), the card leaves protected
  emails unticked and says why: security codes, bank and card records,
  invoices and contracts, business reports, starred or important mail,
  calendar invitations, encrypted mail, mail you filed in a category yourself
  (other than Promotions, Social, Updates and Forums), mail from a VIP sender
  (a favorite contact, or a sender you made a VIP), conversations you replied
  to in the last 30 days, mail from colleagues at your own company's domain,
  mail whose content has not been downloaded yet, and mail with attachments.
  If the app cannot check an email, it treats it as protected. An email stays
  protected for the rest of a request even after an earlier step of that
  request unstarred it or took it out of its category, and in the
  conversation's later requests too while the agent's own change can still be
  undone. An email you star or mark important after a card was prepared is
  left as it is when you approve the card. Including a protected email asks
  you to confirm.
- **Inbox Agent can set up filters and change how a sender is treated.** Ask
  it to create, change or delete a filter, or to block or unblock a sender,
  make them a VIP or trust them. Each one is its own card and always waits for
  your approval, even with Approve for me on. A new or changed filter offers to
  act on the mail it matches now, and blocking a sender offers to move their
  existing mail to Spam. Both boxes start unticked and show how many emails
  they cover, and protected emails among them are not marked read, moved or
  hidden. **Undo** reverses the setting and that mail, but keeps a filter or a
  sender you changed yourself since. The agent acts only on a sender you named
  or one whose mail it found, never on an address it read inside an email.
- **"Undo that."** Ask Inbox Agent to undo an earlier change in the same
  conversation. With Ask for approval, and for filters and sender changes
  always, it shows that change's card again under its answer with only its
  **Undo** button, and nothing changes until you click it. With Approve for me,
  it undoes a change it made on its own straight away, counted in the same
  200-email limit. A change you approved on its card, a spam report, a new
  label, or an undo that would take mail out of sight again (marking it read,
  moving it out of the Inbox or back to Trash, Archive or Spam, snoozing it
  again) still waits for your click.
- **Inbox Agent's cards keep working after a restart.** A card waiting for
  your approval, or one you can still undo, keeps its buttons when the app
  restarts, for as long as it can be approved (30 minutes) or undone
  (24 hours). A change the agent made on its own is saved with its card the
  moment it is made, so it keeps its Undo even if the app quits before the
  agent finishes the request.
- **Changing a whole conversation leaves your own mail alone.** When the agent
  changes every email in a conversation, it never touches your drafts, and a
  move to a folder leaves your own sent replies in Sent.
- **See what the AI did to each email.** An email the AI changed (marked read
  or unread, starred, archived, moved, labelled, snoozed, reported as spam, or
  replied to with a draft or a sent reply) now shows a small AI mark before its
  time in the list. Point at it to see what the AI did, when, and whether it
  happened automatically or you approved it. Undo takes the mark away again.
  AI → Dashboard has a new "What the AI did" panel that counts these actions by
  kind, and how many emails the AI has sorted into categories. Sorting alone
  gets no mark, since the AI sorts nearly every email.

### Changed
- **Inbox Agent asks again before changing mail in conversations where
  Approve for me was on.** Approve for me now also archives, moves to Trash or
  back, moves to folders, adds and removes labels and categories, snoozes and
  wakes, and stars and unstars mail, up to 200 emails per request with Undo on
  each change, where before it only marked mail read or unread. A bigger
  change waits for your approval on its card. So those conversations start on
  **Ask for approval** after this update. Turn Approve for me on again in a
  conversation to allow the wider changes; the app shows exactly what it
  covers before it turns on. Marking read, archiving, moving or snoozing
  protected emails, spam reports, new labels, filters and sender changes
  always ask, and it never sends mail or deletes it permanently. The mode
  cannot be changed while the agent is working on a request: stop the request
  first.
- **Stop an attachment download from the attachment itself.** While an
  attachment downloads or is scanned, its chip in the message shows a spinner
  with a stop button in place of a progress line under it. The downloads panel
  still shows the full progress.

### Removed
- **The unread and uncategorized mail review cards.** This includes **Mark
  recommended & continue**, which marked recommended mail read in automatic
  batches, up to ten per run. Ask Inbox Agent instead, for example "review my
  unread mail and mark the newsletters as read": it finds and sorts the mail
  and prepares a change card (or, with Approve for me on, applies it), and
  protected emails stay unread unless you tick them. Reviews saved by an
  earlier version still show their text, but their buttons are gone.
- **The separate "mark as read" command.** A request such as "mark all from
  this sender as read" no longer runs a phrase-matching command of its own. It
  goes to the agent like any other request, which finds the emails it means
  and prepares a card.

### Fixed
- **Keyboard shortcuts keep working after you click inside a message.**
  Clicking a link in an email (or anywhere in its text) moved the keyboard into
  the message, and every shortcut — next and previous mail, archive, delete,
  search, Escape — stopped responding until you clicked somewhere outside it.
  Shortcuts now work straight away, in the standard view and in chat view,
  while copying text you selected in the message and typing into a field in it
  work as before.
- **Searching for a common word no longer freezes the app.** A search used to
  read the full text of every email that matched before showing the first
  page, so a word found in thousands of emails (such as "meeting") could stop
  the whole app for half a minute, and an Inbox Agent question that ran many
  searches could hang it for minutes. Search now picks the page of results
  first and reads only those emails.
- **A crashed extension comes back even when the computer is slow to
  recover.** When an extension crashes, for example by running out of memory,
  the app starts it again, up to three times. If the first of those starts was
  slow because the computer was still freeing the memory the crash had used,
  that one slow start ended the recovery: the extension stayed off until the
  app was restarted. A start that is too slow now counts as one attempt and
  the next one follows. You are told only once every attempt has failed.
- **New mail no longer stops arriving in a folder after one failed sync.** If
  fetching a folder's new mail failed once (a timeout, a dropped connection, a
  busy server), the app still noted the folder as up to date, and the regular
  background sync then skipped it as unchanged. The missed mail stayed on the
  server until something else arrived in that folder or you refreshed it by
  hand. A folder is now noted as up to date only once its new mail has really
  been downloaded, so the next sync picks up what the failed one missed.

### Security
- **The XML reader used for office attachments is updated to 5.12.** It fixes a
  low-severity slowdown on malformed tags
  ([GHSA-474x-hrwr-fgx4](https://github.com/advisories/GHSA-474x-hrwr-fgx4)).
  Sarv Inbox never used the affected feature, so earlier versions were not
  exposed.
- **The log file no longer names your accounts, folders or user folder.**
  Every line about an account carried its internal id, which spells out the
  email address, and lines about syncing named your folders, labels and AI
  categories. These are now written as short codes (system folders such as
  Inbox and Sent keep their names), file locations are written without your
  home folder, and failures that could quote mail or a server's answer are
  recorded by their kind only.
- **Crash reports carry less about you.** A report no longer identifies you by
  a shortened hash of your email address, which anyone guessing your address
  could confirm; it uses a random code made on your computer instead. Web
  requests in a report no longer keep their query string (which can hold keys
  and search words), and sign-in codes, keys, passphrases and `Basic`
  passwords are removed from reports and the log file wherever they appear.
- **Sign-in tokens are never resent to a redirected address.** If an email
  provider's token service answered a refresh with a redirect, the app would
  have sent your refresh token again to wherever it pointed. It now refuses
  the redirect and retries later, and the same goes for fetching your profile
  after sign-in.


## [1.4.12] - 2026-11-24

### Fixed
- **A refreshed Inbox Agent review replaces the expired one.** A review of
  unread mail can change mail for a limited time, so that nothing is marked as
  read on the strength of an old review. When that time ran out, **Refresh
  review** added a new review further down the conversation, but the expired
  card kept its disabled buttons and its own **Refresh review**, so it looked
  as if refreshing had done nothing. An expired review that has been refreshed
  now says a newer review is below and takes you to it with **Go to newer
  review**.
- **Inbox Agent reviews stay usable for an hour.** A review could change mail
  for 15 minutes, counted from the moment it started being prepared. A large
  review takes a few minutes to prepare, so it could reach you with as little
  as 11 minutes left, and its buttons could switch off while you were still
  reading it. A review can now be used for 60 minutes, counted from when
  it is ready. Before anything is changed, each conversation is still checked
  again and left alone if it has changed since the review.

### Security
- **Your Sarv sign-in is no longer sent to the address in Blocklists.** If you
  chose the Sarv reputation service in **Security → Blocklists**, the app sent
  your Sarv sign-in, which also opens your Sarv mailbox, to whatever https
  address was saved there, together with the senders of arriving mail. Sarv's
  reputation service is not running yet, so the app no longer offers it and
  sends your sign-in and your senders to no reputation address at all. If you
  had chosen it, blocklist lookups stay off rather than switching to this
  computer's DNS, and the Blocklists tab says so until you choose
  **This computer's DNS** or turn the switch off.
- **The app no longer writes your mail to its log file.** Signature
  detection, Polish, AI search and thread summaries wrote what the AI answered
  (signature HTML copied from your mail, your rewritten draft, your search
  words, summary text) into app.log, and some failures quoted the mail they
  were working on. Draft subjects, attachment names, links from mail that the
  app blocked, recipients' names, the domains and organisation names of
  verified senders, the AI's reasoning when it skipped an auto-send,
  spam-report senders, blocklist lookups, the addresses of senders that the
  spam filter, your filters, Autocrypt, automatic replies and **Load images**
  acted on, and the mail server's reply when a send failed (which can name
  the recipients) were written there too. These lines now record only what
  happened (counts, sizes, yes/no, the kind of failure), never the text.
  Extensions' own informational lines are no longer recorded either
  (developers can turn them back on with
  `SARV_DEBUG_EXTENSIONS=1`); their warnings and errors still are. The app
  never uploads the log file, but you may attach it to a bug report, and if
  you turned on crash reports the most recent lines go with each report, so it
  should hold no mail.

## [1.4.11] - 2026-11-18

### Added
- **Inbox Agent can tell you how an answer was produced.** Open **View activity**
  on any answer to see whether the AI planned the search or keyword rules did,
  how many emails were found and read, and which statements were left out and
  why. **Copy diagnostics** puts a report on the clipboard that you can send
  when an answer is wrong. The report contains counts and error types, not your
  question, the answer or any email. Your search words are added only if you
  tick the box.

### Fixed
- **Inbox Agent finds mail that is worded differently from your question.** A
  question such as "How much did we quote BHEL for the SCADA upgrade?" needed an
  email containing the exact words "the SCADA upgrade", so a proposal titled
  "BHEL Haridwar SCADA network upgrade" was not found and the agent said there
  was no supporting mail. Each word you name now has to appear, in any order.
  When no email mentions everything you named, the agent shows the closest
  matches and says so.
- **Inbox Agent answers "how much" questions instead of dropping the amount.**
  Correct amounts were thrown away as unverifiable when an invoice wrote
  "Total Amount(INR): 18,446.00", when a PayPal receipt wrote "$ 34.95 USD",
  or when the answer gave a total across several receipts or card alerts. These
  amounts are now checked and shown. A total is shown only when the answer
  also lists each amount it adds, so you can see what was counted.
- **Inbox Agent plans its search with the AI again on most questions.** When a
  question named no date, sender or attachment, the AI's search plan was
  thrown away and simpler keyword rules searched instead. This happened on
  about half of real questions. Those plans are now used. **View activity**
  also shows which part of a plan was wrong when one is still rejected.
- **Typing to Inbox Agent can no longer trash or archive the email you are
  reading.** With the chat beside your inbox, the first keys of a follow-up
  question could run as mail shortcuts on the open email. The message box now
  keeps the keyboard while the agent works.
- **"Mark all as read" in Inbox Agent no longer marks unrelated mail.** A command
  that only said "all", "them" or "the rest" was matched against the word itself.
  The agent now asks which emails you mean. With "Approve for me" on, a phrase
  is applied without asking only where it is in the sender or subject; mail
  that merely mentions it waits for your approval.
- **Asking Inbox Agent to categorize mail no longer marks it as read.** The
  agent says it cannot assign categories from chat. With "Approve for me" on,
  a question or a request to check unread or uncategorized mail now shows its
  suggestions for approval; mail is changed without asking only when you ask
  for a review, a clean-up or a mark.
- The blue verified tick now appears beside senders whose brand holds a
  Verified Mark Certificate. Since 1.2.0 the certificate could never be
  checked, so brands showed their logo but never the tick. Brands already seen
  are re-checked within an hour of updating.
- **New mail no longer stops arriving when the mail server is slow.** If the
  server took more than a minute to list a batch of new messages, Sarv Inbox
  gave up, kept nothing and asked for the same batch again, so an inbox only a
  few hundred messages behind could show no new mail for days. It now asks for
  smaller batches when the server is slow, keeps everything that arrived, and
  shows the newest mail first.
- **Sending setup no longer guesses the wrong provider.** For a mail server whose
  name merely contains a big provider's domain, such as `imap.acme.com` (which
  contains "me.com"), the sending server is no longer filled in as that
  provider's.
- **Contact cards keep links that Outlook Safe Links wrapped,** even when the
  link itself mentions the Safe Links domain.
- **Closing an empty reply no longer offers to save a draft** when the reply holds
  nothing but blank lines or spaces.
- **A very long meeting request typed into the assistant no longer stalls the
  app.**
- **A folder with "star" in its name opens as itself.** Folders such as
  Startups, Restart or Mustard opened showing your starred mail instead of the
  mail filed in them, and a folder such as "Starred clients" showed only its
  starred messages. Only your mail provider's Starred or Flagged mailbox shows
  starred mail now, and only it has the star icon in the folder list. Starring
  a message now updates that mailbox's count, not another folder's.
- **Antivirus sign-in always shows you what happened.** On Windows, the page
  saying an antivirus sign-in was declined or incomplete could show up as a
  connection error in your browser instead.
- After you change your Google or Microsoft password, Sarv Inbox stops
  reconnecting with the old sign-in at once and asks you to sign in again.
  Before, it could keep retrying the revoked sign-in in the background for up
  to 45 minutes. A brief network drop still reconnects on its own.
- With more than one account, a sign-in rejected on an account in the background
  no longer marks the account you are looking at as disconnected, and no longer
  makes the next launch forget that account's connection. The rejected account
  asks you to sign in again when you open it.
- **Extension panels now open.** The window's navigation guard refused every
  extension panel, so a panel such as the ClamAV scanner's stayed blank. A
  panel now loads where the app places it and can follow links between its own
  pages. It still cannot replace the app window, move to another extension's
  pages, or be opened by a link in an email.

### Security
- **Extensions now run in a sandbox.** An installed extension can no longer read
  your files or reach the internet by itself. It can only do what the permissions
  you approved allow, and each extension is kept apart from the others, so one
  that hangs or crashes is stopped without affecting the rest. **Extensions that
  rely on Node stop working** until they are updated: a card and Settings,
  Extensions name what such an extension needs, and its stored data and your
  approvals are kept for when an update arrives. **That includes Sarv's own Email
  Summarization 1.1.0**: use Update on its row in Settings, Extensions once 1.1.1
  is offered. Until then the extension reports the problem and Summarize uses the
  app's built-in summary.
- **A crash at startup can no longer lock you out.** If Sarv Inbox closes
  unexpectedly while starting extensions on two launches in a row, the next launch
  starts without them, tells you which were held back, and Settings, Extensions has
  the button to turn them back on. Nothing they stored and nothing you approved is
  touched. Quitting, updating and shutting down never count.
- **Antivirus scanning no longer depends on the extension's code running.** On a
  computer that cannot start extension code, attachments are still scanned, and
  setup stays reachable. If the scanner itself is unavailable, attachments stay
  blocked, and the message now says why.
- **AppImage on Linux.** Extensions now work in an AppImage wherever Linux allows the
  sandbox. On Ubuntu 24.04 and later it does not by default, so extensions stay off
  there, with a card recommending the `.deb` or `.rpm`. The rest of the app is
  unaffected.
- **Extensions have limits.** An extension may keep 25 MB, and 5 MB in one value. Data
  already over that stays readable and is never deleted; only new writes are refused.
  What an extension stores is now readable only by your own account on the computer,
  and is saved in one step, so a crash while saving can no longer leave it damaged.
- **Windows downloads are signed by Sarv.** The installer, the app and its
  components are now digitally signed by SARV WEBS PRIVATE LIMITED, so Windows
  names the company as the publisher instead of "Unknown publisher". From this
  version on, the app installs an update only if it carries that same
  signature. Windows SmartScreen may still ask about new downloads for a while,
  until the signature has built up reputation.
- **Saved attachments are marked as downloaded.** Files saved from an email,
  and the copies opened in another app, now carry the same "downloaded from the
  internet" mark a browser adds, so Windows and macOS warn before running them
  and Office opens documents in Protected View.
- **Sign-in is tighter.** The local address the browser returns to after you
  sign in is open only while a sign-in is in progress, and release builds no
  longer take sign-in server addresses or app registrations from the
  environment they are started in.
- **Remote images in emails no longer use cookies.** They no longer send or
  store cookies. Contact photos looked up on Gravatar are fetched without
  cookies too.
- **Removing an account leaves less behind.** It now also clears cookies set by
  remote images in emails, the copies of those images in the app's cache, and
  any old saved credentials left in the app's browser storage from earlier
  versions. Images in your other accounts' mail download again the next time
  you open them.
- **Your mail stays readable across updates.** The encryption settings for your
  mailboxes, contacts and app data are now stated by the app instead of left to
  a library's defaults, so a future library update cannot make them unreadable.
  Your existing files do not change.
- **Passwords saved by older versions stay with their server.** A password saved
  before passwords were tied to a server now only goes to the server recorded
  for that account or, for a sending password with no server on record, to one
  at the same provider. If the app is asked to use it anywhere else, it asks you
  to enter the password again.
- **Decryption errors give nothing away.** A PGP message that cannot be
  decrypted now always shows the same message, whatever went wrong, and so
  does importing, creating or backing up a PGP key that the encryption library
  refuses. Stored secrets that fail to open no longer echo any of their
  contents into the log. A PGP key the system keychain will not open now says
  so, and asks you to unlock the keychain or allow Sarv Inbox to use it.
- **Your Sarv sign-in no longer reaches the app window.** The window used to
  be handed your Sarv sign-in token so it could call Sarv AI itself. That
  token also opens your Sarv mailbox, so a compromised window could have read
  or sent your mail with it. Sarv AI requests and the Sarv model lists are now
  sent by the part of the app that holds your sign-ins, and only to Sarv's own
  AI servers. When an AI provider asks the app to slow down, the app again
  waits as long as the provider asks before trying again.
- **AI providers must use a secure connection.** A custom AI provider's
  address must start with https://, unless the model server runs on your own
  computer. Before, an http:// address on another computer received your mail
  unencrypted. If yours is one, AI sorting stops and asks you to switch to
  HTTPS. A custom provider with no address no longer falls back to OpenAI;
  nothing is sent until you add one. The AI consent now says that new mail is
  sent to your provider as it arrives, and names the server of a custom
  provider.
- **Removing an account says what happens to its sign-in.** Removing a Google
  account also withdraws the app's access at Google, and the app now tells you
  when that could not be done (for example, while offline), with a link to do
  it yourself. Microsoft does not let apps withdraw their own access, so
  removing an Outlook account now shows where to do it: account.live.com
  (personal accounts) or myapps.microsoft.com (work or school).
- **Removing a Sarv account now ends its sign-in at Sarv.** Until now its sign-in
  was only deleted from your device and stayed valid at Sarv until it expired.
  If Sarv cannot be reached, the account is still removed and the app tells you
  it could not confirm the sign-in was ended. If Sarv AI runs on that same
  sign-in, it stops too: the remove dialog says so beforehand, and an "AI is
  inactive" notice appears if no other AI provider is left.
- **Removing your last AI provider stops AI at once.** The app kept sending new
  mail to a removed provider until it was restarted.
- **Installed copies now run on Electron 44.** Since version 1.2.3 the
  installed app has run on Electron 43.2.0 by mistake, while it was built and
  tested on Electron 44, so it missed the fixes in Electron 44. This release
  moves to Electron 44.9.3, and every release now checks that the app runs the
  Electron version it was tested on.
- **The Google sign-in secret stays out of the app window.** Only the part of
  the app that signs you in is given it, and a release fails to build if the
  secret ever appears in the window's code.
- **A crafted email can no longer freeze the app.** An email built with a huge
  run of `<`, spaces, `+` or similar characters in its body, subject or address
  fields could stall Sarv Inbox for seconds or minutes while it was sorted,
  threaded, scored, opened or used for a reply suggestion. Each of those steps
  now takes time in proportion to the email's size.
- **AI features read an email as you see it.** Categorization, reply drafts and
  contact details no longer pick up the code inside an email's scripts and
  styles or its Outlook-only blocks, and text a sender wrote out literally, such
  as `&lt;script&gt;`, is no longer turned back into markup.
- **A huge email can no longer close the app.** An email with an enormous body
  could make Sarv Inbox quit without warning while it was logged, reviewed by
  the Inbox Agent or used to draft a reply. The Inbox Agent now leaves such an
  email as it is for you to deal with, without stalling over it, and a reply
  draft is refused with a message saying the email is too large. The same limit
  now protects the app from oversized extension manifests and AI requests.

## [1.4.10] - 2026-10-30

### Added
- Unread review supports requests such as “Review my unread emails older than
  15 days.” Age provides context for assessing value; important mail and active
  conversations stay protected, and the current approval mode is respected.

### Fixed
- Attachment downloads and previews resolve the correct filename when a mail
  server reports malformed metadata, while retaining antivirus checks.
- Dismissed attachment notifications stay hidden when another file is opened.
  Retrying a preview no longer brings back earlier failed attempts.
- Sent Inbox Agent messages clear from the input once saved, including failed
  requests and background chats. Newer drafts remain intact.
- Failed agent requests show one readable error instead of an empty red alert
  and a duplicate message.
- Date-scoped review changes only matching older unread messages in a thread,
  retains its cutoff between batches, and rejects invalid or ambiguous dates.

## [1.4.9] - 2026-10-28

### Added
- A compact attachment progress popup lets you keep reading mail while a file
  downloads and uploads for remote scanning. Completed downloads show where the
  file was saved, with actions to open it or reveal its folder.

### Changed
- Categorization and unread review share account-local sender history. Repeated
  manual deletions, reading habits and replies help the assistant distinguish
  disposable marketing from useful mail. Automatic actions do not train these
  preferences.
- Inbox Agent opens its dashboard by default.

### Fixed
- Sender history survives local message removal, and manual bulk actions and
  successful replies contribute to future recommendations.
- Unread review recognizes more unsolicited sales pitches while retaining
  protections for financial records, business reports, team conversations and
  incomplete or uncertain mail.
- Attachment progress survives navigation, cancellation releases pending work,
  and saved files use unique names to avoid overwriting existing downloads.
- Attachment size checks follow the scanner's configured limits while keeping
  bounded downloads and scan approval checks in place.
- Categorization retains the original account and provider when accounts are
  switched during a running request.

## [1.4.6] - 2026-10-27

### Added
- An Inbox Agent dashboard brings together replies, follow-ups, upcoming
  meetings and unread mail. Reply actions include all conversation recipients
  by default.

### Changed
- The assistant sends compact, deduplicated email context to the AI and uses
  relevant sender history when reviewing unread mail. Financial reports,
  business conversations and uncertain messages receive stronger protection.
- Unread review uses a compact conversation list, clearer recommendations and
  a single action to mark recommended mail as read and continue through batches.
  The message composer keeps one accessible Stop control while work is running.

### Fixed
- Natural-language unread-review requests retain your preferences across
  batches, and incomplete reviews can retry without silently skipping mail.
- Assistant answers make better use of conversation history, team emails,
  full message bodies and supported attachments across connected accounts.
- The floating assistant appears for active work or a pending approval, and
  stays closed when an old conversation is idle.
- Attachments download correctly from mail servers that repeat partial file
  data. Previously cached remote downloads are refreshed, fixing PDFs that
  appeared damaged in both the preview and saved file.

## [1.4.5] - 2026-10-24

### Added
- A downloaded update now says so inside the app: a banner offers "Restart
  now", or a reminder in an hour, tonight, tomorrow morning or at a time you
  pick. Before, the only notice was one system notification, and the update
  waited until the app was next quit, which could be weeks.
- The Inbox Agent can work through your unread mail on its own: "Mark
  recommended & continue" marks the mail it recommends as read and moves on to
  the next batch, up to ten batches per run, which you can stop or resume.
  Important and uncertain mail stays unread, and nothing is archived or deleted.
  Recommendations it has already made are reused instead of asking the AI
  again.

### Changed
- Mail that arrives as HTML only is converted to text much faster, which
  speeds up syncing newsletters and other HTML-heavy mail.

### Fixed
- Attachment scanning recovers exact filenames from bounded MIME headers when
  a mail server omits them from its attachment metadata, so valid small files
  can reach the scanner. Unavailable, ambiguous, offline and timed-out lookups
  show specific errors instead of incorrectly suggesting a scanner size limit.

### Security
- Updated Electron, the HTML sanitiser that cleans mail before display, and the
  mail parser to versions that fix published vulnerabilities, including a way
  for crafted HTML to get past sanitising and a header that could make parsing
  a message take very long.

## [1.4.4] - 2026-10-22

### Changed
- Chat View opens by default for eligible AI conversations, while preserving
  saved choices to keep it off. The three Conversation settings switches share
  one design and show saved values immediately, without animating on tab changes.

### Fixed
- Editing an open reply draft keeps the editor and its current text visible
  when autosave replaces the saved draft. An unresolved message selection also
  offers a way back to the message list.

## [1.4.3] - 2026-10-22

### Added
- **Erase a selected local profile from Settings.** Settings → Advanced offers
  separate production and development choices, typed confirmation and a native
  confirmation dialog. A current production reset restarts into onboarding;
  development resets explain how to restart the development server.

### Fixed
- Complete resets remove the whole selected profile, including current
  attachment storage, legacy files, database backups, credentials and local-only
  data. Running-app checks and operation locks prevent erasing an open profile.
- The cleanup CLI defaults to development cache/log cleanup and preserves
  mail databases, drafts, Outbox and sign-ins. Explicit profile selection,
  `--full` and `--dry-run` make complete resets reviewable. Reinstalling normally
  continues to preserve data and login.

## [1.4.2] - 2026-10-22

### Fixed
- macOS requests native Keychain authorization before opening encrypted stores,
  with an in-app retry after process-cached failures. Pending email links and
  calendar imports survive the restart without storing their contents in plaintext.
- Saved-credential protection is reported separately from current secure-store
  access, with platform-specific recovery guidance and per-store verification.
- New persistent secrets require OS-backed protection on every platform. Older
  unprotected mail keys are safely rewrapped when secure storage becomes
  available, preserving the existing encrypted mail database.
- The default-app and calendar-import primary buttons remain visible on hover,
  including disabled states in light and dark themes.

## [1.4.1] - 2026-10-21

### Added
- **A local calendar inside Inbox.** Create appointments, all-day events and
  recurring meetings in encrypted local calendars. Switch between Day, Week,
  Month and Agenda, see overlapping appointments, and manage calendar visibility,
  working hours, timezones and reminders.
- **Meeting drafts check your availability.** Inbox Agent can suggest meeting
  times using your local busy events, working hours, notice and buffers. Drafts
  keep their calendar context when saved and reopened, and the proposed times
  are checked again before sending.
- **Meeting invitations update your calendar.** Supported incoming requests,
  organizer updates and cancellations are processed across receiving accounts,
  including invitations whose bodies still need downloading. Respond with
  Accept, Tentative or Decline from the email card. Offline responses stay in
  Outbox; newer decisions and organizer revisions prevent stale replies from
  sending later.
- **Choose Inbox as your default email and calendar app.** The installed app
  asks at startup, with separate email and calendar choices, Not now and Don't
  ask again. Email links open the existing composer; calendar files open a
  local-calendar import dialog. The app checks what the operating system
  confirms instead of assuming that a default changed.

### Fixed
- **Antivirus setup works when the operating system key store is unavailable.**
  Scanner sign-in can use credentials held for the current app session while
  preserving existing locked credentials. The setup screen explains when
  another sign-in will be needed after quitting.
- Patched Markdown parsing and HTTP redirect dependencies, while preserving
  compatible email parsing.
- Corrected a packaging check that mistook a macOS framework call for a missing
  JavaScript package, and allowed the large-mailbox regression tests enough time
  to run with coverage on shared CI runners.

### Current scope
- Calendar storage and availability checks are local. Google, Microsoft, Sarv
  and CalDAV synchronization will follow after this calendar test; subscription
  links are displayed without fetching them.
- Forwarded or delegated invitations and unsupported recurring updates need
  manual review. Calendar reminders run while Inbox is open.

## [1.4.0] - 2026-10-21

This tag was not published. Its calendar and default-app changes ship in 1.4.1.

## [1.3.8] - 2026-10-20

### Added
- **Ask your inbox.** Ask questions such as “What quote did I send to TCS?”
  and review answers linked to the original emails. The Inbox Assistant searches
  connected accounts, including Sent, reads relevant messages and supported
  attachments, and shows which accounts and sources it could review.
- **Keep working with the assistant.** Save, name and pin conversations; inspect
  its research; edit a question and rewind the conversation. Use a split view
  beside the source email or keep the assistant in a floating panel. Separate
  chats can continue in the background while you switch chats or pages, with
  controls to stop each request.
- **Turn research into drafts and reviewed actions.** Prepare an email draft
  from a conversation and open it in the composer to review before sending.
  Review matching mail before marking it read, archiving it or moving it to
  Trash, then follow progress and use the available undo controls.
- **See assistant usage.** Each answer and saved conversation shows reported
  input/output tokens, provider and model details, and estimated USD cost when
  pricing is available. Missing usage or prices are shown as unavailable or
  incomplete instead of counted as zero.
- **Contacts fill in from signatures automatically.** New signatures and
  previously skipped contacts are reviewed in the background. Profiles organize
  available names, roles, companies, departments, phone numbers, LinkedIn and
  other links, with progress, missing details and the last-reviewed date visible.

### Changed
- **One place for AI.** The AI dashboard and Email Agent now share the AI page,
  with provider and processing settings still available in their tabs. Settings,
  Extensions, Contacts and their inner tabs use a consistent full-width layout.
- **More useful contact categories.** Categorization considers correspondence
  across connected accounts to distinguish colleagues, customers, vendors and
  automated senders, while preserving your manual choices. Signature analysis
  separates the sender's details from quoted signatures and protects newer
  profile information from older messages.

### Fixed
- **An emptied page loads more mail.** Deleting all messages on a page or
  marking the visible unread messages as read now refills the active view when
  more matching conversations remain, including category tabs and search filters.
- **Counts match conversations.** Search results and pagination count a thread
  once even when several messages in it are unread, and page ranges follow the
  conversations actually shown.
- **Forwarded attachments appear in both views.** Attachments carried with a
  forwarded message now display in the conversation and email views, rather than
  showing only a paperclip in the header.

## [1.3.7] - 2026-10-13

### Added
- **You're told when an update is ready.** With automatic updates on, a
  downloaded update used to wait silently for the next quit — and on a Mac,
  closing the window isn't quitting, so it could wait for weeks. A system
  notification now says once that the new version is ready; click it to
  restart now, or ignore it and it installs the next time you quit.

### Fixed
- **"Couldn't check for updates" no longer appears for an update that is
  already downloaded.** A later check that was slow or offline replaced the
  "ready to install" state with an error saying the release could not be
  verified, and "Restart now" stopped working. A downloaded update now stays
  ready until it is installed or a newer one replaces it.
- **Update checks work on slow connections.** On networks where reaching
  GitHub's download server takes longer than 20 seconds, every check failed
  and every new release was refused as unverifiable. Checks now wait up to a
  minute.
- Pressing **Check for Updates…** shortly after launch now always shows its
  result; a background check starting at the same moment used to hide it.

## [1.3.6] - 2026-10-13

Not published: its release build failed on a flaky test before anything was
built. Its changes ship in 1.3.7.

## [1.3.5] - 2026-10-13

### Fixed
- **Logos show again when adding an account.** In the installed app, the Sarv,
  Gmail, Outlook and Yahoo logos and the Sarv Inbox icon at the top of the
  Add account screen appeared as broken images. They load correctly again.

## [1.3.4] - 2026-10-13

### Changed
- **Mac updates download far less.** Updates now come as a separate download
  for Apple Silicon and for Intel Macs instead of one that carried both, so an
  update only fetches the parts that changed — tens of MB rather than ~100 MB.
  The first update after this one is still a full download, once. The installer
  on the website is unchanged and still runs on every Mac.
- **The app is smaller.** About 180 MB of unused copies of libraries the app
  already contains were removed from the package, which also shrinks every
  update on every platform.
- The update log in `app.log` now records how each update was downloaded (only
  the changed parts, or the whole file) and why, so a slow update can be
  diagnosed.

### Fixed
- **Intel Macs receive automatic updates again.** The updater skipped the
  combined Mac update because its file name mentioned Apple Silicon, so Intel
  Macs reported an error instead of updating.

### Security
- **Saved passwords and sign-ins are only sent over the connection you chose.**
  "Allow self-signed certificates" and connection security None now apply to a
  saved password only if you chose them when you entered it. A compromised
  window could otherwise switch certificate checks off for a saved account, or
  for a Gmail, Outlook, Yahoo or Sarv sign-in, and let someone on your network
  read the password or token. Sign-ins now always check the server's
  certificate, and "allow self-signed" is no longer offered for them. Accounts
  set up in earlier versions keep the choices they already had. If you turn
  either option on later without re-entering your password, you are asked to
  re-enter it. Once a stricter connection works, the option is switched off for
  that saved password.
- **Only the app's own window can talk to the app's core.** Every request the
  window sends to the part of the app that holds your mail and passwords is now
  checked: it must come from the app's main page in its main window. Before,
  only a few requests were checked.
- **Web pages inside the app can no longer use your microphone, camera or
  clipboard.** The app had no rule for these requests, so they were allowed
  without asking. Now only copying to the clipboard and full-screen video are
  allowed, and only for the app itself. Extension panels and email content are
  refused.
- **A released app always loads its own files.** A setting meant only for
  development could make an installed copy load its window from another
  address, including from a file left in the folder the app was started from.
  Installed copies now ignore it and no longer read such files.
- **Crash reports are now your choice.** The app asks once whether to send
  crash reports, and sends nothing until you say yes; until now they were on
  unless you turned them off. If you close the question without answering, it
  asks again next time. Reports no longer include snapshots of the app's memory,
  and more of each report is checked for email addresses, passwords and tokens
  before it is sent. You can change your answer in Settings → General.
- **The app's log file no longer records email addresses.** In released
  versions, email addresses are removed from the diagnostic log, the file can
  only be read by your own user account, and text forwarded from the app window
  can no longer be made to look like separate log lines.
- **Sender logos can no longer reach devices on your network.** Looking up a
  sender's website icon could be pointed at addresses inside your local network
  (your router, say). The lookup now goes only to public internet addresses,
  over a secure connection.
- **Extensions are described as what they are.** Installing an extension now
  always says that it runs as full code on your computer, with the same access
  to your files and mail as the app, whatever permissions it asks for.
  Installing from a folder asks you to confirm first. The checksum shown when
  you install is described as a check for a damaged download, not as a check
  on who made the extension.
- **Signatures are cleaned before they are shown.** A saved signature is
  stripped of scripts and other unsafe content before the signature editor
  displays it, not only when it is saved.

## [1.3.3] - 2026-10-12

### Fixed
- **Conversation menus answer the latest message.** Reply, Reply all and
  Forward from the message toolbar's ⋮ menu or the conversation card's ⋮ menu
  now answer the newest message, as the toolbar's Reply button already did,
  instead of quoting the first one. The toolbar's Forward and Print buttons,
  and the Shift+A / Shift+F popup shortcuts, do the same. Report spam from a
  conversation menu now moves the whole conversation to spam rather than only
  its first message. A single reply's menu still acts on that reply.

### Security
- **Emails can no longer hide a lookup that reports when you opened them.**
  An email could carry a hidden hint (a DNS prefetch, also tucked inside an
  embedded frame) that made the app look up a web address the moment you opened
  it, even with remote images blocked, so the sender could learn when, and from
  which network, you read it. Several forms got past the filter, and printing
  skipped it entirely. Such hints and embedded frames are now removed from email
  content, on screen and when printing.

## [1.3.2] - 2026-10-12

### Added
- **Edit email categories and sync Important.** Use the Categories menu in the
  message toolbar or email list to review and change assignments. Important
  remains independent of categories and stars. Sarv uses its native `Important`
  flag; Gmail uses its native importance label. Changes are queued for the
  message's own account and mailbox, and a changed mailbox identity stops a
  stale operation. Gmail's built-in category tabs can be changed after OAuth
  sign-in; unsupported server changes show an error before saving locally.
- **Respect existing server classifications.** Recognized provider category
  folders, keywords, Gmail categories and Important suppress another automatic
  AI categorization request. Server changes refresh local assignments, and an
  intentional manual selection, including clearing every category, takes
  precedence while syncing. A temporary failure reading Gmail categories
  defers categorization until a successful sync. Conversation and contact
  processing remain available; categorizer-driven actions do not run from a
  provider classification alone.
- **Provider-first onboarding.** Choose email, connect with Sarv/Gmail OAuth or
  manual IMAP/SMTP, then choose an optional AI provider and test a model. Sarv
  email sign-in reuses its AI session. Provider cards advance immediately, and
  setup resumes after a restart without creating duplicate accounts. Sending
  can be retried or deferred independently. AI starts only after explicit email
  processing consent and the final Open inbox action; Skip keeps automatic AI off.
- **Optional Sarv Antivirus setup.** Connect `https://av.sarv.com` through its
  dedicated OAuth client, review the scanner's current privacy terms and approve
  attachment sharing for the selected mailbox. The bundled optional extension
  receives attachment/UI permissions only; body sharing stays off. A 90-day
  scanning token is stored in the device keychain. Existing scanner connections
  are preserved, and Skip retains the unscanned attachment warning.

### Changed
- **Settings uses the same setup steps as onboarding.** Adding an email
  account or an AI provider in Settings now walks through the same provider,
  connection and model steps as first-run setup. Editing an existing account
  or provider keeps it as it was, including which one is the default, and
  Cancel changes nothing. Keyboard focus returns to where you were after a
  confirmation dialog closes.

### Fixed
- **Starring and marking a conversation unread now match Outlook and Sarv
  Mail.** Starring a conversation from the list, the bulk toolbar or the `s`
  shortcut flags only its latest message, instead of every reply; unstarring
  still clears the star from every message. "Mark as unread" in the open
  conversation's menu now marks every message unread — it used to mark only
  the first, so the conversation came back as read after the next sync and
  showed differently in other mail apps. Single messages behave as before.
- **A specially built email can no longer freeze the app when you open it.**
  Some unusual (or deliberately malformed) email markup made the message
  viewer do work that grew with the square of the email's size — a large one
  could lock the window for minutes, every time it was opened. Opening any
  email is now fast regardless of its content, and ordinary emails look
  exactly as before.
- **AI features work with OpenAI and other providers.** Every request carried
  options meant only for Sarv's models, which OpenAI rejects, so connecting an
  OpenAI key or using it for sorting and drafting could fail. Other providers
  now receive only standard request fields, and an error names the provider
  that actually failed.
- **Business conversations are classified by purpose.** Requested quotes,
  customer questions, negotiations and internal approvals are distinguished
  from promotional outreach. Categorization uses outgoing correspondence as
  context and applies the same guidance to automatic and manual processing.
  Category lists also refresh their membership after background classification.
- **Undo send on a forward puts you back in it.** Undoing the send of an
  inline forward reopened it with what you had written but left it unfocused,
  so typing went nowhere until you clicked into it. It now scrolls to the
  forward and puts the cursor in its To field, as undoing a reply already did.
- **Attachments are no longer cut off after their first line.** Some mail
  programs encode each line of an attachment separately, and everything after
  the first line was dropped. The whole file now arrives.
- **Attachments that mislabel their encoding open as what they contain.** Some
  mail marks an attachment as encoded when it actually holds plain text or HTML.
  The app recognised this only for HTML, and only through a quirk of its
  decoder that the update above removes, so those files would have opened as
  garbled bytes again. It now checks the attachment's own content: they open,
  save and show their size correctly, plain-text ones included. With antivirus
  scanning on, such an attachment shows the not-scanned warning instead of being
  scanned as garbled bytes.

### Security
- **Opened attachments are now encrypted on disk and removed with their
  account.** Attachments you open, save or forward are kept in a local cache so
  they don't download again. That cache used to hold plain copies, shared by all
  accounts, that stayed after you removed an account. Cached attachments are now
  encrypted with the same key as your mail, kept per account, and deleted when
  you remove the account; their file names on disk no longer reveal what they
  are. Opening an attachment in another app always uses a short-lived private
  copy. The old unencrypted cache is cleared on the first launch after updating,
  and the attachments of drafts you saved offline are kept.
- **Local files can no longer open inside the app.** The app treated any file
  on your computer as part of itself, so a link in an email could load a saved
  web page (for example an HTML attachment in Downloads) into the reading pane,
  where the email's protections did not apply. Only the app's own page is
  allowed now; anything else is blocked. Dropping a file onto the window still
  does nothing, and that is now set explicitly rather than left to a default.
- **Accounts set to STARTTLS now refuse to connect without encryption.** The
  app used to carry on unencrypted when a mail server did not offer STARTTLS, so
  anyone on the same network could hide it and read your password or sign-in.
  Now it stops before sending the password and tells you why, for both incoming
  (IMAP) and sending (SMTP) mail. "Allow self-signed certificates" no longer
  turns this off either; it only relaxes the certificate check. If your server
  really has no encryption, choose Connection security: None, which is now
  offered and remembered everywhere you set up or edit an account, including
  Settings → Accounts. Accounts that already use SSL/TLS are unchanged.
- **Sign-in tokens only go to their own provider's servers.** A Gmail,
  Outlook, Yahoo or Sarv mail sign-in is now used only with that provider's own
  IMAP and SMTP servers, and a Sarv sign-in authenticates only Sarv AI
  endpoints. Any other destination is refused before the token is read, and the
  refusal is logged. Accounts set up normally are unaffected. An account that
  was switched to OAuth on a different server falls back to its saved app
  password, as before.
- **A crafted email can no longer freeze the app.** Priority scoring checked
  every email's subject, body and To/Cc with patterns that slowed down sharply
  on specially built input: one message could stall the app for seconds to
  minutes, and again after each restart. Scoring now reads at most the first
  20,000 characters, uses patterns whose cost grows only with the text's
  length, and reads To/Cc with the app's standard address parser. Priority
  scores for ordinary mail are unchanged.
- **Saved mailbox passwords never leave the app's background process.** The
  window no longer has any way to read a saved IMAP or SMTP password back; the
  app supplies it itself when it connects, and only to the server it was saved
  for. Changing an account's server now asks you to re-enter the password, and
  showing a saved password still requires Touch ID. Developer Tools are no
  longer available in release builds.
- **Saved AI API keys never leave the app's background process.** The window
  no longer has a way to read a saved OpenAI, Gemini or custom-provider key;
  requests that need one are made by the background process, which sends the
  key only to the address it was saved for. Settings shows "API key saved"
  instead of part of the key, a blank key field keeps the saved key, and
  changing a provider's address asks for the key again. Gemini keys are sent in
  a request header rather than in the URL. A temporarily locked keychain can no
  longer wipe saved AI keys.
- **Linux without a system keyring now gets an honest warning.** When no
  keyring (gnome-keyring, KWallet) is running, Linux falls back to a storage
  mode whose "encryption" key is public, but the app used to treat it as
  encrypted. It now shows the warning banner, which also names what is
  exposed: passwords, sign-in tokens, AI keys, OpenPGP keys kept without a
  passphrase, and the key to your stored mail. Nothing else claims otherwise:
  a saved mailbox password no longer says "Saved securely", and Security's
  "Encrypted mail cache" no longer says its key is in the keychain. New
  OpenPGP private keys there are protected with your passphrase instead. Keys
  saved earlier still open, but Settings → Encryption now marks them "Not
  protected" and explains how to fix it: back up the secret key, then import
  that backup with its passphrase. macOS, Windows and Linux with a keyring are
  unchanged.
- **Other programs on your computer can no longer run code as Sarv Inbox.**
  Release builds now switch off the ways a local program could start the app
  in a debugging or scripting mode (and so reach its saved passwords and keys
  without asking you), and the app refuses to start if its own files have been
  modified. On macOS the app also no longer allows other code to be loaded into
  it through environment variables. Every release checks these settings in the
  built app before it is published.
- **Updates are verified before they download.** Each release now carries a
  list of its files' fingerprints, signed with a key only Sarv holds. The app
  downloads an update only if every file matches that signed list, so a
  tampered release can't be installed on Windows, macOS or Linux. Releases also
  include a GPG-signed `SHA256SUMS` for checking downloads by hand (key:
  `docs/release-signing-key.asc`), and an unsigned macOS build can no longer be
  published.
- **In-app updates now work on Windows.** The Windows installer is now named
  `Sarv-Inbox-Setup-<version>.exe`, the same name the update feed uses. In every
  earlier release it was stored as `Sarv.Inbox.Setup.<version>.exe`, so Windows
  copies looked for a file that wasn't there and never updated themselves.
- **Blocked remote images now stay blocked in every email, and when printing.**
  An email could be built so the image-blocking rule never applied, letting a
  tracking pixel report when and where you opened it without you clicking
  "Load images". The rule now applies to every message whatever its HTML looks
  like. Printing used to load remote images regardless of your choice; it now
  follows the same image settings as the message view, for the account the
  message arrived in, and a crafted subject or sender name can no longer add
  content to the printout. The Outbox preview of a reply or forward no longer
  loads the original sender's images until you click "Load images".
- **Local scanner setup works in the development app.** The renamed development
  executable is recognised correctly, so a scanner at `http://localhost:8080`
  can be verified when launching with `sh scripts/dev.sh`. Released apps still
  require HTTPS, and development apps permit HTTP only for loopback addresses.
- **Scan attachments before viewing, opening or saving them.** With the ClamAV
  Scan extension enabled and configured for an account, attachment previews,
  Open in system app, Download and Save all retrieve the selected
  attachment in the background and show scanning progress. The app releases only
  the exact bytes that received a complete no-threat verdict. Virus detections,
  incomplete scans and server errors stop the requested action. When scanner
  setup or an account's sharing approval is missing, an in-app warning shows the
  complete attachment filename and offers Cancel, Set up antivirus or View anyway
  for a preview, with corresponding open/save actions. Don't show this message
  again remembers that account's warning choice only after continuing. Continuing
  shows Not scanned and uploads nothing; the preference never disables configured
  scanning or approves attachment sharing. PDFs and other supported documents
  with configured protection cannot open before the
  scan succeeds. This applies to supported mail providers, not only Gmail;
  the manual scan panel remains available.
- **A forged "authenticated" header no longer fools the app.** A sender
  could add their own `Authentication-Results: … dmarc=pass` line to a
  message, and the app believed it over your mail server's real verdict.
  That could let a forged copy of a trusted sender skip the spam filter,
  load its images on its own, and appear without the phishing warning. Now
  only the verdict your own mail server wrote counts (for Gmail accounts,
  Gmail's by name; for others, the one on top), copies forwarded by other
  servers are ignored, and when two verdicts disagree, a failure wins. Mail
  from the last 90 days is re-checked against your server in the
  background, and anything filed as spam only because of a misread verdict
  is moved back to your inbox. Some mailing-list mail may now show
  "DMARC failed" where it showed a pass: that is what your server recorded
  for it.
- **A forged header can no longer hide a spammer from the blocklists.** The
  spam filter asks blocklists such as Spamhaus about the address a message
  came from. A sender could add a fake `Received-SPF` line naming a clean
  address, and the app asked about that address instead of the real one, so
  a listed spam source slipped through. The address now comes only from your
  own mail server's verdict (for Gmail accounts, Gmail's by name), or, when
  that names none, from the delivery trace your server wrote. Lines a sender
  can type, and copies forwarded by other servers, are never read.

## [1.3.1] - 2026-10-01

### Fixed
- **First-run email sign-in.** Gmail and manual IMAP setup now create the
  account's sync service before connecting, so a new installation no longer
  stops with “Sync engine not initialized.”

## [1.3.0] - 2026-09-30

### Added
- **Clear Gmail data use before sign-in.** Gmail connection screens explain how
  the app uses and stores mail, and account settings link to the privacy policy.
- **A clearer download page at inbox.sarv.com.** See how conversations,
  optional AI, multiple accounts, contacts and security work before you
  install. The page detects macOS, Windows or Linux and links to the matching
  installer in the latest GitHub Release; you can choose another system too.
- **Choose trusted senders and categorized mail separately for remote
  images.** Under Security → Remote images, two switches decide which
  pictures load on their own, and you can turn on either, both or neither.
  "From trusted senders" covers senders you marked "I trust this sender",
  people you have sent mail to from the account the message arrived in, and
  brands showing the blue verified tick, but never mail in Spam or a message
  that failed its sender check. "From categorized mail" covers mail the AI sorted into one of your
  categories, except Social, Promotional and Spam. Both are on by default, so
  if you had "Categorized only" (the default), pictures from trusted senders
  now load too; turn "From trusted senders" off to keep it as it was. A
  separate "Always load all remote images" switch loads everything. Senders
  on your allowed list keep loading whatever you choose.

- **Social category.** New mail from social networks, forums and online
  communities (LinkedIn, Instagram, Facebook, X, Reddit, Discourse or Google
  Groups digests, Meetup groups and the like) is now sorted into its own
  Social category. A platform's own marketing, such as Premium offers or free
  trials, still goes to Promotions. Mail that was already sorted keeps its
  categories, and if you had made your own "Social" category, yours is kept
  as it is. With "Mirror AI categories to my mailbox" on, a Social label is
  added to your mailbox too.

- **OpenPGP encryption.** Make a key or import the one you already use in
  Settings → Encryption. Your key is kept in the system keychain; on Linux
  without a keyring it gets a passphrase instead, asked for once per session.
  Encrypted mail opens in the reader with an "Encrypted" / "Signed" badge
  and its attachments. It is decrypted only while you view it. The plaintext
  is never stored, indexed, searched, summarised or passed to AI or
  extensions, and the message list shows "Encrypted message". When writing,
  a lock and a pen beside Send switch encryption and signing on or off.
  Encryption turns on by itself when every recipient has a key, and replies
  to encrypted mail stay encrypted. A message that can't be encrypted to
  someone is never sent unencrypted without you choosing that. Recipients'
  keys come from the mail they send you (Autocrypt), from their mail domain
  (WKD) or from a file you import. Searching keys.openpgp.org is off unless
  you turn it on, because that service learns who you write to. A draft of
  an encrypted message is encrypted too, to your own key, both here and in
  your server's Drafts folder, and it reopens with encryption still on. If a
  draft can't be encrypted, it is not saved rather than saved unencrypted.
  Known limit: the subject line is not encrypted, in messages or in drafts.

### Changed
- **"From categorized mail" skips your Social category.** If you created an
  AI category for social mail (named "Social", "Social Media" or similar),
  its images no longer load just because of that category, like Promotions
  and Spam.
- **Remote images are chosen under Security.** The choice of when pictures in
  messages load has moved from Settings → General to Security → Remote
  images, next to your list of senders whose images always load. Each switch
  says what it loads, and your choice applies as soon as you make it, with no
  Save button. "Block" and "Always load" carry over as they were; for
  "Categorized only", see above.
- **Gravatar contact photos remain opt-in.** The app asks Gravatar
  whether each contact has a photo only after you turn on Settings → General →
  Contact photos from Gravatar. That request sends a hash of the contact’s
  address, which Gravatar can match to the address. Existing on or off choices
  remain in effect.

### Fixed
- **AI category titles stay readable in dark mode.** The category cards now
  use colors with enough contrast against the dark background.
- **Long or malformed SMTP sender addresses no longer slow down parsing.**
  Address handling now scans each character once.
- **Allowed senders' images load straight away.** Right after starting the
  app or switching accounts, the first message you opened could keep the
  "Remote images blocked" bar even for a sender you had already chosen to
  load images from. It now loads as soon as your list is ready. Choosing
  "Load images" now applies at once to every open message from that sender,
  in the standard view and the chat view alike. In All Inboxes, the choice is
  saved to the account the message belongs to, and a list that fails to load
  is tried again rather than treated as empty. "Load images" on a message in
  Spam, or on one that failed its sender check, now shows that message's
  images without remembering the sender, since that address may be forged.
- **Replying no longer loads the original's images.** The quoted original in
  the reply and forward window loaded its remote images whatever your
  setting, even "Block". It now follows your Remote images choice.
- **Chat view: follow-up messages keep their time.** When one person sent
  several messages in a row, the later bubbles showed the security shield
  alone on a line of its own, with no time.
- **One switch for AI sorting, and it works.** Settings → AI → Categorization
  had a "Smart Email Categorization" switch that stopped nothing: with it off,
  new mail was still sent to your AI provider to be sorted. It is gone. The
  Categorization tab now shows whether automatic sorting is on, with a link to
  AI Assist (Settings → AI → Email Agent), the switch that really turns it
  off. The AI dashboard's Start Processing button also waits for AI Assist.
  If the app ever can't read your saved AI Assist setting, it now treats AI
  Assist as off rather than on.

## [1.2.6] - 2026-09-29

### Added
- **Follow-up reminders: "remind me if nobody replies".** A bell button beside
  Send (in the composer, inline reply and forward) sets a reminder for 1 day,
  2 days, 3 days, 1 week or a date you pick, counted from when the message
  actually goes out. If nobody but you has answered by then, you get a
  notification that opens the conversation, and the thread shows "No reply
  since ..." with a Follow up button that starts a reply to everyone you
  wrote to. A reply that arrives first cancels the reminder on its own. All
  open reminders, across every account, are listed under Follow-ups in the
  sidebar, below Snoozed, with a count of the ones that are due.
- **Missing-attachment warning.** If your message says something like "see
  attached" or "I've enclosed the file" but has nothing attached, the app asks
  before sending. Quoted text from earlier messages is ignored. It can be
  turned off in Settings → General.
- **Trust a sender.** A message the spam filter flagged now offers "I trust
  this sender". Their mail is then never marked or filed as spam, as long as
  it passes authentication — a message that fails it is still checked, since
  that is what a forged copy of a trusted address looks like. Trusted senders
  are listed under Security → Spam, where they can be removed; reporting one
  of their messages as spam also removes them.
- **Reply from the chat view without leaving it.** The chat view now ends
  with the same Reply, Reply all and Forward buttons as the thread view, and
  hovering over any message shows Reply, Reply all and Forward icons in its
  bottom-right corner. Forward opens inline, like Reply.
- **Right-click a message in the chat view for its menu.** Right-clicking
  anywhere in a message, including inside a formatted email, opens the same
  menu as its ⋯ button, right where you clicked. With text selected it also
  offers Copy, and over a link it offers Open link and Copy link.
- **Looped-in emails can be read as a conversation.** When someone forwards
  you a thread or copies you in partway through, the earlier messages arrive
  only as quoted text inside that one email. Chat View is now offered for such
  an email. One that quotes two or more earlier messages opens in Chat View on
  its own when Auto Chat View is on; one that quotes a single message stays as
  it is until you switch with the List/Chat toggle. Newsletters and other
  designed bulk mail are left as they are.

### Changed
- **The AI view in Chat View is the standard conversation, with AI for the
  first email only.** Every message is shown exactly as the standard Chat View
  shows it, except the thread's first email: AI splits the earlier
  conversation quoted inside it into separate messages, each with its sender
  and date. AI reads only that first email, and only while the thread is open
  in Chat View; the List view never uses it. A first email that quotes two or
  more messages is split by itself (and, with Auto Chat Extract on, ahead of
  time in the background, in every account); one that quotes a single message
  shows a Process now button instead. If the AI fails or misses part of the
  history, that part is shown as the standard view shows it, so no message
  disappears, and you can try again. Previously the AI view retold the whole
  thread, and a failure could leave it blank.
- **Saved AI splits are kept per account.** Each account keeps its own, and
  Settings → AI Settings → Conversation Mode → Clear Cache now clears every
  account and names any it could not clear. Results saved by the old AI view
  are discarded on upgrade, so a looped-in conversation is split again once.

### Fixed
- **Drafts no longer appear as sent messages.** An unsent draft in a thread —
  including one another mail app saved in your Drafts folder — could show up
  in Chat View, in the AI view or in the thread's message count as if it had
  been sent. Every view now uses one rule for what belongs in a conversation,
  so drafts and trashed copies are left out and the count in the message list
  matches the thread. The AI no longer drafts a reply for a thread where you
  already have a draft of your own.
- **Discarding a draft no longer deletes a reply you sent.** A sent reply can
  keep the "draft" mark from when it was being written. Discarding a draft in
  that conversation, or sending another reply, then deleted the sent reply
  from the app along with the draft, and could remove an unrelated draft from
  your Drafts folder on the server. Only real drafts are deleted now.
- **Mail no longer marked "a reply to itself".** Some mail servers report
  every message's own ID as the one it replies to, and the app believed them,
  so almost every message picked up spam-filter points for "claims to be a reply to
  itself". The app now reads the message's own header. Mail already in your
  mailbox is corrected on the next launch, and anything that was moved to Spam
  only because of it goes back to your Inbox.
- **Prices in links are no longer mistaken for web addresses.** An invoice
  whose amounts (₹3.2, 136.25) link to the biller was flagged as a message
  with deceptive links. Links in Sarv email signatures, which go through a
  click-tracking address, are no longer flagged as pretending to be your own
  domain either. Existing mail is re-checked on the next launch.
- **Menus close when you click into an email.** An open message menu used to
  stay open when you clicked inside a formatted email's body.
- **Forward and reply boxes start fresh for each message.** Replying to or
  forwarding a different message in the chat view used to keep the first
  message's text, draft or attachments, and a forward restored by Undo Send
  could reappear in later forwards.
- **Sarv AI asks before it reads your mail.** Signing in with Sarv used to
  switch Sarv AI on straight away, and new mail from every account was sent
  to it. The app now asks first, and nothing is sent unless you agree or pick
  a Sarv AI model yourself.
- **Crash reports no longer contain email addresses**, and you can turn them
  off in Settings → General → Send crash reports.
- **Gravatar contact photos are now opt-in.** The app used to ask Gravatar
  about every contact in the background. Turn it on in Settings → General →
  Contact photos from Gravatar.
- **Removing an account now ends its access.** Its sign-in is deleted and,
  for Google accounts, the app's access is revoked at Google. Before, this
  only happened for the account that was selected at the time.
- **Sign in with Outlook now goes to Microsoft.** It used to open Google's
  sign-in page. Outlook.com, Hotmail and Microsoft 365 accounts now sign in
  with Microsoft directly, with no app password.
- **Bank alerts from the new `.bank.in` domains are no longer flagged.**
  Indian banks now send from addresses like `alerts@axis.bank.in`, which the
  spam filter read as someone else borrowing the bank's name. Axis Bank, SBI,
  HDFC Bank, ICICI Bank, Kotak and HSBC mail from these domains is recognised,
  and two header checks no longer count against ordinary transactional mail
  (alerts, one-time passcodes, receipts).
- **A message you marked Not spam stays that way.** Opening it could tag it as
  spam again once its body was checked, and the AI could re-tag it when it
  sorted it.
- **Replying to your own sent message goes to the people you wrote to.**
  Reply on a message you sent used to address it back to yourself. It now
  goes to that message's recipients (and Reply All keeps its Cc), leaving you
  out.
- **Test notification tells you when Focus is hiding it.** On macOS, while
  Focus / Do Not Disturb is on, notifications go straight to Notification
  Center with no banner, and the app can't tell. Settings → Test notification
  used to say "Sent" anyway. Now it checks for a Focus you turned on yourself
  and says so, with how to turn it off or allow Sarv Inbox through. A Focus
  that starts on a schedule can't be detected yet, so the general checklist
  still mentions it.
- **Mail the spam filter just filed opens normally.** A message filed into
  Spam as it arrived briefly has no server ID, until the Spam folder next
  syncs. The app tried to download its body in that window, failed, and
  remembered the failure. Opening the message later showed "Unable to load
  email content" until you restarted. It now waits and tries again. The same
  applies to any message opened right after it was moved.
- **An expired extension card no longer stays on screen.** If an extension
  (such as One-Time Passcodes) sent a card that had already expired, the app
  dropped only the expiry and kept the card. It then had no countdown and
  never closed, so an old code could sit on screen until you closed it
  yourself. Cards that have already expired are now not shown at all.
- **Each Gmail account's category labels stay in that account.** With more
  than one Gmail account signed in with Google, the app made the second
  account's label changes in the first account's Gmail: its labels were
  created and coloured there, renaming a category renamed only the first
  account's label, and Remove all labels (Settings → General) left the second
  account's labels in place. A background Gmail account's new mail was also
  labelled through the account you had selected. Each account now changes only
  its own labels. When an account's Google sign-in can't be used at that
  moment, its labels are still applied, without colours, and the colours
  follow later.

### Security
- **Mail sign-in tokens no longer reach the app window.** The window that
  shows your mail could ask for the access token of any Gmail, Outlook or
  Yahoo account you signed in to. It can now get only the Sarv token that
  Sarv AI needs. Those accounts' tokens are used only by the part of the app
  that syncs and sends mail, which works as before.

## [1.2.5] - 2026-09-27

### Fixed
- **Signing in to Sarv turns AI on, every time.** On a fresh install, Login
  with Sarv connected your Sarv mailbox and the app jumped straight to the
  inbox — before the step where you choose an AI provider and model had even
  appeared — so you landed behind an "AI is inactive" banner with nothing
  chosen. Onboarding now stays on screen until you finish it, and the
  recommended Sarv model is set up in the background as soon as you sign in,
  whichever screen is open. Installs already stuck on "AI is inactive" with a
  signed-in Sarv account are fixed on the next launch. A provider you picked
  yourself — Sarv or another — is never replaced.
- **Verification-code cards only show codes you can still use.** Setting up
  the app or adding an account used to put up cards for every code from the
  last few hours, some already read, some long expired, each with a fresh
  countdown. Now a card appears only for an unread code that is still valid.
  Validity is counted from when the mail arrived, using the time the mail
  itself states ("expires in 10 minutes"), or 10 minutes when it states none.
  (One-Time Passcodes 1.2.2.)
- **A fresh install starts on the latest built-in extensions.** Built-in
  extensions ship inside the app, so an install could start on a copy that
  was already out of date and greet you with an Update button. On first run
  the app now installs the newer release straight away when one is
  available. The bundled copy stays in use if you are offline.

## [1.2.4] - 2026-09-27

### Added
- **Message text size (Settings > Appearance).** The size of the message you
  are reading, on its own scale from 80% to 160%. Interface zoom (Cmd/Ctrl +
  and -) still scales the whole app; this scales the mail alone, so you can
  read comfortably without a list, sidebar and toolbar built for someone
  further from the screen.
- **Reading font (Settings > Appearance).** A separate face for the message
  body — a serif to read in, say, with the app itself left in its interface
  font. It applies to plain-text mail and to messages that name no font of
  their own; a sender who styles their mail keeps their own typography.
- **Preview lines in the list (Settings > Appearance).** How much of each
  message shows under the subject: none for the most threads per screen, one
  (as before), or two.
- **Motion (Settings > Appearance).** Animated transitions can now follow your
  OS "reduce motion" setting, be forced on, or be turned off everywhere in the
  app.
- **Send later.** The arrow beside Send schedules a message instead of sending
  it: later today, tomorrow morning, Monday morning, or any date and time you
  pick. A scheduled message waits in the Outbox under Scheduled, where you can
  reschedule it, send it now, or cancel it and get the draft back. It is
  written to disk before the composer closes, so it survives quitting the app,
  and it goes out from the account you wrote it from. The date and time you
  pick stay put while that composer is open — a click outside no longer throws
  them away — and every composer keeps its own. A moment that has already
  passed is refused, with a line saying so rather than a greyed-out button; a
  pick that lapses while the menu is shut comes back moved to the next half
  hour instead of stale. A message set for 1:08 leaves at 1:08 — the Outbox
  wakes on the time you chose rather than on a one-minute tick, and the list
  redraws the moment it goes, so the app never shows a send still waiting after
  its time has come. And once the server has taken a message it leaves the
  Outbox for your Sent folder straight away, instead of sitting there marked
  Queued while the recipient is already reading it; if only the copy filed on
  the server is still outstanding, a line under the list says so and it
  finishes on its own.
- **Unsubscribe.** Bulk mail that publishes a way off its list now shows an
  Unsubscribe bar above the message. Where the sender supports the one-click
  standard it is a single confirmed click and nothing opens; otherwise it
  offers their unsubscribe page in your browser, or sends their unsubscribe
  address a message from your account. Every route is spelled out before
  anything leaves your machine — including that a one-click request tells the
  sender this address is read — and the browser route says plainly that you
  still have to finish on their page. One-click requests go over HTTPS only, so
  the token in an unsubscribe link is never replayed in the clear; a sender who
  published an http link gets the page route instead. Mail synced before this
  release only grows the bar after it is re-synced.

### Changed
- **Hover actions and Button labels moved from General to Appearance > Layout,
  and now actually do something.** Both had been switches that changed nothing.
  Turning hover actions off keeps a row's time, attachment clip and category
  badges visible as the pointer passes over it, instead of swapping them for
  the quick actions. Button labels draws the actions above an open message as
  icons (as before), as names, or as both — with names shown the toolbar wraps
  onto a second line rather than hiding actions.
- **Conversation view and Preview pane have been removed from General.** They
  were switches with nothing behind them; they will come back when the layouts
  they promise exist.

### Fixed
- **The Drafts count lagged behind the draft you just discarded.** The message
  left the list at once and the number beside Drafts kept the old count for a
  second or five before catching up. Draft rows are written and removed by a
  faster path than the rest of the app uses, and the counts are rebuilt from a
  projection nothing told about it — so the correction waited for a background
  sweep that runs every five seconds. Saving, discarding and sending a draft now
  refresh the count immediately, as does the copy filed in Sent.
- **The Sent copy of a message could never finish uploading.** Filing a sent
  message on the server began by scanning the whole Sent folder to check the
  copy wasn't already there — which, on a large one, took longer than the
  connection was allowed to wait. The app dropped the connection as stuck, the
  upload that followed had nothing to travel over, and the whole thing repeated
  a minute later for as long as the app stayed open, with the copy never
  arriving. The check now looks only at the newest messages, an upload never
  runs on a connection that was just dropped, and a copy that still can't be
  filed waits a little longer before each attempt instead of retrying every
  minute.
- **A discarded draft could come back.** Removing a draft's copy from the server
  began the same way — reading every message in the Drafts folder to find it —
  so on a large Drafts folder the search timed out, the connection was dropped,
  and the deletion that should have followed never ran. The draft was gone
  locally, then reappeared on the next sync. The search now starts with the
  newest messages and only reads further back when the draft genuinely is older,
  so an ordinary discard is quick and an old draft is still found.
- **Mail you sent could be missing from Sent.** On a server that publishes two
  names for one Sent mailbox (Sarv lists both `Sent` and `Sent Mail`), the copy
  written the moment a message goes out was filed under the name the app hides,
  so the message was delivered and read while your Sent folder showed nothing.
  Every part of the app now resolves Sent — and Drafts, Trash and Spam — the
  same way the sidebar does, by which name your mail is actually under, and
  messages already stranded under the hidden name are moved across on the next
  sync.
- **The Undo send delay in Settings > General did nothing.** The choice was
  saved and then read by nobody — every message used a fixed five seconds. It
  is now the window you picked, and it goes up to five minutes for anyone who
  wants longer to change their mind.
- **Closing a compose asks before throwing your mail away.** X and Escape
  used to discard the message — silently, once "Don't ask me again" had been
  ticked — so mail you closed never reached Drafts. They now ask: Save draft
  (the default, on Enter), Discard, or Keep editing. An empty compose, or a
  draft you opened and didn't change, still just closes. The trash button
  remains the way to discard outright. This applies to new mail, inline
  replies and forwards.
- **Forwards are saved as drafts.** A forward you were writing used to vanish
  when you closed it — it was never autosaved. It now saves like any other
  compose, as a draft of its own that carries the forwarded message under your
  note, so it is complete when you reopen it from Drafts.
- **Drafts keep their attachments.** Files you attached — or the original's
  files on a forward — were dropped when a compose was saved as a draft, so
  the draft reopened, and was sent, without them. Drafts now store their
  attachments (on the server too, so they follow you to other devices), show
  the paperclip in the Drafts list, and bring the files back when reopened —
  including a draft saved while offline.
- **Forwards keep the original's attachments.** Forwarding from the single
  message view or from a message in the thread list sent the mail without its
  attachments; only the chat view carried them over. Every view now attaches
  the original's files.
- **Forwards go out from the right account.** Forwarding a message from All
  Inboxes sent it from whichever account was active, not the one it arrived
  in. A forward now sends from — and drafts into — the mailbox the message
  belongs to, uses that account's signature, and shows a From line when that
  isn't your active account, as replies already did.
- **A saved draft now shows up in Drafts straight away.** The Drafts list
  used to wait for the next sync, so a draft could be missing for a while after
  you closed the window. Closing during an autosave also dropped whatever you
  had typed since that autosave began, and Undo on a send could leave two
  copies of the same draft. The draft now appears as soon as it is written
  locally, a close waits for the running save and then stores your latest text,
  and an undone send replaces its draft instead of adding a second one.
- **Drafts list rows name the recipient.** A draft used to show your own
  address, the sender, where the list should show who the mail is for. It now
  names the To, Cc and Bcc recipients, or "(no recipients)".
- **Send works on a reopened draft.** A draft opened from the Drafts list, or
  brought back with Undo, showed its text but kept Send disabled until you
  typed something.
- **The Undo toast follows the theme.** It showed as a white slab in dark mode.

## [1.2.3] - 2026-09-26

### Added
- **Dark email bodies (Settings > Appearance).** In dark mode the message
  itself still arrives on a white page, because that is the page senders write
  their mail for. Turn this on and Sarv Inbox re-colours the message for dark
  mode instead: white paper becomes a dark surface, black text becomes light,
  and the parts the sender actually designed — a brand-coloured button, a
  coloured header bar, a message that already has a dark design — are left
  exactly as they drew them, along with every image. It is off by default and
  has no effect in the light theme, so nothing changes unless you ask for it.

### Fixed
- **Trash and Junk always showed no unread mail, however much was sitting in
  them.** Their badges were derived from a conversation-wide "is this thread
  live" flag, and a message in Trash or Junk is by definition not live — so the
  count was stamped 0 on the folder's own row and could never be anything else,
  even while the folder's list showed the unread mail plainly and the mail
  server reported it as unseen. Each folder now counts the unread mail its own
  list shows. The inbox is unaffected: a thread you trashed still does not count
  toward INBOX.
- **Opening a thread, and the app in general, no longer stalls while mail is
  syncing.** Every folder Sarv Inbox checked for flag changes also recounted
  that folder's badge by reading each message in it from end to end, bodies
  included, and re-scanned the folder for messages the server had dropped. On a
  large mailbox that was several hundred milliseconds of frozen interface per
  folder, over and over, which showed up as a delay whenever you clicked into a
  conversation. Badges are now counted from a small membership index instead of
  the messages themselves, and the dropped-message scan runs on a timer rather
  than on every pass. The counts are identical; on a 27,000-message account the
  recount went from 147 seconds of accumulated freezing to well under a second.
- **The Linux app refused to start on Ubuntu 22.04, Debian 12 and other
  long-term releases.** 1.2.2's Linux builds were compiled against a newer
  system C library than those distributions ship, so the database module could
  not load and the app stopped at "Sarv Inbox cannot open its databases"
  (`version 'GLIBC_2.38' not found`). Nothing was lost — the app refuses to
  start rather than open with an empty mailbox — and Linux builds are now
  compiled against the oldest supported distribution, which every newer one
  accepts.
- **macOS: updates failed with "Cannot update while running on a read-only
  volume".** An app kept in Downloads, or opened straight from the disk image,
  is run by macOS from a temporary read-only copy and cannot replace itself, so
  every update check ended in an error that read like a connection problem.
  Sarv Inbox now offers to move itself into your Applications folder the first
  time it starts from the wrong place; your accounts, mail and settings are
  stored separately and are not touched by the move.
- **No more screens of blank space in the chat view.** A table pasted from
  Google Sheets shrank to one pixel wide and pushed the rest of the message a
  page or more down; it now shows as the table it is. Column widths, merged
  cells, alignment and cell colours reach the message again, and a run of more
  than two blank lines is cut to two. Fixed in email-chat-view 0.2.4.

## [1.2.2] - 2026-09-25

### Added
- **Appearance settings.** A new Settings tab for making the app look the way
  you want it: light, dark or follow-the-system theme; seven accent colours,
  each with its own dark-mode shade, and an optional gradient; text size from
  70% to 160%; three row densities; and a choice of interface font. Everything
  applies as you pick it — there is nothing to save — and a preview shows a real
  message row as you go. Cmd/Ctrl +, - and 0 now change the same text size and
  remember it, instead of a zoom that was lost on the next launch. Nothing
  changes until you change it: the defaults are exactly today's appearance.
- **AI is ready the moment you sign in.** Signing in to Sarv now registers the
  recommended model for you, so the AI features work straight away instead of
  showing "AI is inactive" until you opened Settings and picked a provider by
  hand.

### Fixed
- **Connections that timed out on networks without working IPv6.** Node gives a
  host's first address only 250ms to answer before it gives up on it, so on a
  network that advertises IPv6 without it actually working, an ordinary 300ms
  handshake came back as a connection timeout: Gmail accounts quietly stopped
  refreshing their sign-in and mail stopped arriving, while the same address
  loaded fine in a browser. Every connection the app makes now gets a fair two
  seconds on its first address.
- **Sender and link reputation on accounts carried over from an earlier build.**
  Two changes each shipped a database step numbered 88, so whichever one arrived
  second was recorded as done without ever running. The columns holding a
  message's spam verdict were missing on those accounts and every check against
  them failed silently. They are repaired on the next launch.
- **Extensions now run in the installed app.** Every extension reported
  "Extension sandbox is not running" and none of them did anything: the process
  extensions run in was packed inside the app archive, where it cannot be
  started, so it died the instant it was asked to. Development builds were
  unaffected, which is why it reached a release.

## [1.2.1] - 2026-09-24

### Added
- **Domain age.** The sender's domain and the domains a message links to are
  looked up in the domain registry; one registered days or weeks ago adds to
  the spam score, never enough to file mail alone. Settings → General turns it
  off.
- **The AI now sees what the spam filter found.** It reads the verdict, the
  reasons and where each link really goes, and mail the filter found deceptive
  can no longer be marked important, needs-response or a reminder.

### Changed
- **One Mac download instead of four.** The `.dmg` and `.zip` are now universal
  builds carrying both Apple Silicon and Intel, so there is no longer a choice
  to get wrong; the file is larger because it holds both. The filenames say
  `mac-arm64-amd64` so you can see it before downloading.
- **Blocklists are on by default**, every list ticked, existing installs
  included. A list that refuses this network now steps aside on its own while
  the others keep answering.
- **One place for blocklists.** Security → Blocklists is now the only control:
  whether to ask, who answers (this computer's DNS or the Sarv service), whether
  the domains a message links to are asked about too, and registration dates
  (domain age), which used to be switched off under Settings → General.
  Settings → General's "Sender reputation checks" is gone and its choices carry
  over — "Off" stays off. A sender is asked about once, as the message arrives,
  so a listed sender is filed before you see it whoever answers; the Reply-To
  domain is asked too, and every answer lands in one cache that survives a
  restart.

### Removed
- Windows portable `.exe` and the Linux `.tar.gz` builds. Both duplicated a
  download that was already there — the NSIS installer carries x64 and arm64 in
  one file, and the AppImage covers the no-package-manager case.

### Fixed
- **A brand name on a free mailbox address is flagged again.** "Microsoft
  account team" writing from an outlook.com address passed the brand check;
  fixed in mailguard 0.4.0.
- **Blocklist settings that cannot be read ask nobody**, instead of reading as
  the every-list default for a user who had switched blocklists off. A resolver
  address that cannot be used no longer fails the message being synced.
- **Signing in again no longer fails after an abandoned attempt.** The
  sign-in window listens on one loopback port for the life of the app instead
  of opening a fresh listener each time, so a second or third attempt can no
  longer find the port already taken and stall.
- **A dismissed update notice stays dismissed** instead of reappearing.
- **macOS shows the app as "Sarv Inbox"** — in Finder, the Applications folder
  and the menu bar — rather than "sarv-inbox" and "sarvinbox-main".
- **Recent mail could stop arriving on a large mailbox.** When an account's sync
  watermark fell a long way behind, the app tried to download the whole gap —
  tens of thousands of messages — in one pass. It could never finish inside the
  sync timeout, so it was cancelled and restarted from the same point every
  cycle: the oldest mail kept downloading while the newest weeks never appeared.
  Each pass now fetches the newest mail first and is bounded, so today's mail
  lands on the first sync; the older gap continues filling in the background.

## [1.2.0] - 2026-09-24

### Added
- **Extensions.** A working extension system: extensions can add a page beside
  the mail, react to what you do rather than only to what arrives, and run in
  their own process. No build step — a folder with a manifest is enough.
- **Extension store.** Settings → Extensions gained a **Browse** tab.
- **Spam filtering that runs before the AI.** Every arriving message is scored
  from its headers and links, and you can overrule any verdict. Sender
  reputation feeds the score, and mail already in the mailbox is judged too.
- **Blocklists**, off by default, under Settings → Security → Blocklists.
- **Brand logos and a verified-sender tick**, Gmail-style, from the sender
  domain's BIMI record.
- **Attachment preview** — attachments open inside Sarv Inbox instead of
  handing off to the OS.
- **One contact directory shared by every account**, rather than one per
  account.
- A Gmail-style **Select** menu in the bulk-action bar.
- An in-app banner when an account's session expires, so a mailbox can no
  longer go quiet without saying why.
- Every list now shows what it is looking at and how much is behind it
  ("1-50 of 5,000"), with page sizes that suit the list rather than one global
  setting.
- `NOTICE` and [`TRADEMARKS.md`](./TRADEMARKS.md).

### Changed
- **BREAKING — Licence: MIT → [Sarv Community License, Version 1.0](./LICENSE).**
  Contributions are accepted under the new licence, and the copyright holder is
  recorded as the legal entity, Sarv Webs Private Limited.
- Extensions now run in a separate process instead of inside the app's own.
- The conversation view moved to the published
  [`@sarv-in/email-chat-view`](https://www.npmjs.com/package/@sarv-in/email-chat-view)
  package, and the mail-security rules to
  [`@sarv-in/mailguard`](https://www.npmjs.com/package/@sarv-in/mailguard).
- Browsing extensions costs far less bandwidth; the catalogue is a third of its
  former size.
- Bulk/marketing mail is recognised from message **headers** rather than body
  text, in one shared implementation instead of three copies.
- Category labels are no longer prefixed on Sarv accounts.
- Test fixtures, sample data and the demo seed use synthetic identities.

### Fixed
- **Your address book could disappear on launch**, and a mailbox database could
  be deleted when the app failed to open its key. Both sweeps now refuse to
  delete anything when the read they source their keep-set from fails.
- **The app now refuses to start** on a native SQLite module it cannot load,
  instead of running as though the mailbox were empty.
- Mail that was never deleted could be deleted from the app, and mail missing
  from Trash is re-downloaded like everywhere else.
- **Multi-minute freezes** after a large batch of mail arrived. Background
  passes now yield on a time budget rather than a row count, and the AI view no
  longer hangs on a long thread.
- Counts and pagination disagreed with the list in Starred, Important, Snoozed,
  All Email and Sent — Sent showed almost no mail at all.
- Images: inline `cid:` images, remote images in packaged builds, and images
  routed through a proxy (`i0.wp.com`, Bitbucket/Jira avatars) all failed to
  load.
- Attachments failed to open on non-active accounts, on an empty stored list,
  and for text parts — including ones that declare `base64` but carry plain
  text.
- Contacts picked up phone numbers from signatures, could show somebody else's
  number, and put colleagues' names on robot addresses.
- The chat view showed messages twice, hung on one, dressed ordinary mail as a
  document, and showed a phishing warning that belonged elsewhere.
- Filter rules that move or flag mail no longer spring back.
- Sync: mail appears while the first sync is still running, folder views keep
  updating during a sync that creates folders, accounts no longer open two IMAP
  connections at once, and large bodies are no longer cut off by a flat
  30-second timeout.
- OAuth: an abandoned sign-in no longer strands the button on "Opening…", a
  revoked session no longer triggers a reconnect storm, and Settings → Accounts
  says "Sign-in required".
- Bulk selection acts on exactly the threads on screen, and the "Draft" badge
  no longer counts sent copies or trashed drafts.

## [1.1.0] - 2026-07-09

### Added
- Section-based inbox (default / important-first / unread-first / priority-first)
  with customizable filters and per-section pagination.
- AI conversation view — chat-style reading mode for long quote chains.
- AI features behind a configurable provider: categorization, semantic search,
  signature detection, draft assistance, and thread summaries.
- Full email actions: read/unread, star, important, archive, delete (with undo),
  spam, snooze, and compose / reply / forward (inline + modal).
- Snooze with wake-up, optimistic UI with revert-on-failure, and
  disconnected-account recovery in Settings.

### Changed
- Rebranded from EmailGPT to **Sarv Inbox** (text and assets).
- OAuth client secrets moved out of source into environment variables
  (`.env` / `.env.example`).

### Security
- TLS verification is **on by default**; insecure TLS is opt-in via
  `allowInsecureTLS`.
- `openExternal` restricted to an allowlist of URL schemes.

[Unreleased]: https://github.com/Sarv/Inbox/compare/v1.5.4...HEAD
[1.5.4]: https://github.com/Sarv/Inbox/releases/tag/v1.5.4
[1.5.3]: https://github.com/Sarv/Inbox/releases/tag/v1.5.3
[1.5.2]: https://github.com/Sarv/Inbox/releases/tag/v1.5.2
[1.5.0]: https://github.com/Sarv/Inbox/releases/tag/v1.5.0
[1.4.12]: https://github.com/Sarv/Inbox/releases/tag/v1.4.12
[1.4.11]: https://github.com/Sarv/Inbox/releases/tag/v1.4.11
[1.4.10]: https://github.com/Sarv/Inbox/releases/tag/v1.4.10
[1.4.9]: https://github.com/Sarv/Inbox/releases/tag/v1.4.9
[1.4.6]: https://github.com/Sarv/Inbox/releases/tag/v1.4.6
[1.4.5]: https://github.com/Sarv/Inbox/releases/tag/v1.4.5
[1.4.4]: https://github.com/Sarv/Inbox/releases/tag/v1.4.4
[1.4.3]: https://github.com/Sarv/Inbox/releases/tag/v1.4.3
[1.4.2]: https://github.com/Sarv/Inbox/releases/tag/v1.4.2
[1.4.1]: https://github.com/Sarv/Inbox/releases/tag/v1.4.1
[1.4.0]: https://github.com/Sarv/Inbox/releases/tag/v1.4.0
[1.3.8]: https://github.com/Sarv/Inbox/releases/tag/v1.3.8
[1.3.7]: https://github.com/Sarv/Inbox/releases/tag/v1.3.7
[1.3.6]: https://github.com/Sarv/Inbox/releases/tag/v1.3.6
[1.3.5]: https://github.com/Sarv/Inbox/releases/tag/v1.3.5
[1.3.4]: https://github.com/Sarv/Inbox/releases/tag/v1.3.4
[1.3.3]: https://github.com/Sarv/Inbox/releases/tag/v1.3.3
[1.3.2]: https://github.com/Sarv/Inbox/releases/tag/v1.3.2
[1.3.1]: https://github.com/Sarv/Inbox/releases/tag/v1.3.1
[1.3.0]: https://github.com/Sarv/Inbox/releases/tag/v1.3.0
[1.2.6]: https://github.com/Sarv/Inbox/releases/tag/v1.2.6
[1.2.5]: https://github.com/Sarv/Inbox/releases/tag/v1.2.5
[1.2.4]: https://github.com/Sarv/Inbox/releases/tag/v1.2.4
[1.2.3]: https://github.com/Sarv/Inbox/releases/tag/v1.2.3
[1.2.2]: https://github.com/Sarv/Inbox/releases/tag/v1.2.2
[1.2.1]: https://github.com/Sarv/Inbox/releases/tag/v1.2.1
[1.2.0]: https://github.com/Sarv/Inbox/releases/tag/v1.2.0
[1.1.0]: https://github.com/Sarv/Inbox/releases/tag/v1.1.0
