# Changelog

All notable changes to Sarv Inbox are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Type "@" in a message to mention somebody.** A list of your contacts opens at
  the cursor, in the same order as in the To field, and shows who is in To or Cc
  already. In a reply it also offers everybody on the email you answer, contact
  or not. Choose with the arrow keys and Enter, or click. The name becomes a
  link to the person's address, and somebody who was not getting the email yet
  is added to To; Undo takes both back. It works in new emails, replies and
  forwards.

### Fixed
- **An email with thousands of tags that nothing ends no longer freezes the
  app.** Such an email could hold the window for minutes, or close it, each time
  you opened, answered, forwarded or printed it. It now opens in a few seconds
  at most, with all its words and links. The conversation view also needs much
  less time for very long emails. Ordinary email looks as before, except that
  text an email sets in columns is now shown in one.
- **The list of people under To, Cc and Bcc scrolls with the arrow keys.** The
  highlighted person could be below the edge of the list. A pointer that only
  rests where the list opens no longer highlights anybody.
- **Somebody you take out of To, Cc or Bcc stays out.** With another address
  still being typed in that field, the person you had just removed came back a
  moment later. The same happened to the people in Cc when you changed from
  Reply All to Reply.
- **Three unusual marks in an email's HTML no longer hide words from the app.**
  You could read the words after such a mark in the email, but they could be
  missing from the preview in the list, from search, from the AI and from the
  spam filter. A link to a false bank page behind such a mark came through
  without a warning. The app now reads such an email the way it is shown. Email
  that is on your computer already keeps its old preview and search text; the
  link warning is right for it at once.
- **Words in unusual parts of an email's HTML are no longer hidden from the
  app.** There were more ways to write an email so that you saw words, or a link
  to a false bank page, and the app did not: inside a drawing, after a title or
  a style sheet that ends in an odd way, or in a link written into another tag.
  The preview, search, the AI, the spam filter and the link warning now get
  those words and links too. When the app cannot be sure what is shown, it reads
  too much rather than too little.
- **Links and pictures in an email stay as the sender wrote them.** A link whose
  address had `target=` or `rel=` in it opened the wrong page. A picture with a
  `>` in its description was missing, with a piece of code in its place. And a
  link that the sender had hidden in the description of a picture could show in
  the email, without a warning if it was a false one.
- **A click on an email address in an email opens your mail program.** The email
  went blank instead, and nothing opened. The same happened with a link in a
  picture that has several of them, and with a link to another place in the same
  email, such as "Back to top", which now goes there. In the chat view a click on
  an email address did nothing; it opens your mail program there too.
- **Words of a table no longer run together.** In receipts, order emails and
  newsletters, the preview in the list could read "ItemPriceLamp12", a search for
  "Lamp" did not find the email, and AI and Contacts read it the same way. Rows
  are now lines and the words of each cell stand apart, so more signatures give
  their name, title and phone number too. This is for email that arrives from now
  on: the text of email that is already on your computer stays as it is.
- **When Sarv Inbox cannot start, its log file says why.** The message on the
  screen could be the only trace, for example when the keychain is locked: if you
  ended the app while the message was open, the reason was missing in the log.
- **Moving an email can no longer change another one.** In a rare case, when the
  app could not read its own data at the moment you archived, deleted or moved
  an email, a different email in the folder it went to could be mixed up with
  it, so that marking that one as read or deleting it acted on the wrong email.

### Security
- **Updated parts that read mail, unpack extensions and check for updates.**
  Security notices were published for them in the last days of December. None of
  the serious ones could be used against Sarv Inbox.

## [1.6.0] - 2026-12-25

> **1.6.0 is for macOS and Linux only.** The service that signs the Windows
> installer is still moving, so this release has no Windows installer either.
> Windows stays on 1.5.2 until a later release, and its update check may say it
> couldn't check for updates: that is expected and nothing needs doing.

This is a large release: it changes and corrects nearly every part of the app,
from the mail list and the writing box to search, the calendar, contacts and AI.
On the first start after the update, Sarv Inbox brings your stored mail to a new
format that older versions do not know, so do not go back to one afterwards. If
that takes a while for a large mailbox, a small window says "Updating your
mailbox".

### Good to know before you update
- **Newest mail comes first, for everybody.** Older versions used priority order
  from the start and could put yesterday's mail above today's. Priority order is
  now off, even if you had chosen it. To have it back, choose Settings → Inbox →
  Sort by → Priority. It needs AI Assist.
- **A reply can go to other people than before.** The `r` key, and Shift+R for a
  reply in its own window, answered everyone. They now follow Settings → General
  → "Default reply behavior": with Reply, the default, they answer only the
  sender; with Reply all, everyone. `a` and Shift+A always answer everyone and
  `1` only the sender. A meaning you gave `r` or Shift+R yourself stays. And
  when a message names another address for replies, as mailing lists, ticket
  systems and web forms do, Reply and the AI's drafts now use that address, and
  the writing box says so.
- **Archive and Report spam take only mail you received.** Your own replies stay
  in Sent. Delete still takes your sent copies along, but leaves an unsent
  answer in Drafts, where it used to go to Trash too.
- **Snoozed mail is out of the way until its time.** It is left out of the
  inboxes, categories, Starred, folders and every count; Search and Snoozed
  still show it. It returns unread, on the server too, at the top of the list
  and with a notification. If someone replies before then, the conversation
  comes back at once.
- **Filters act only on mail you received.** They used to move sent mail out of
  Sent and could bring deleted mail or spam back. New mail arrives without its
  text. A filter with a Body condition therefore does nothing to new mail if all
  conditions must match; if any may match, the other conditions decide. "Skip AI
  checks" still looks at the text, and so does applying a filter to existing
  mail whose text is on this computer.
- **The AI does less by itself.** It no longer marks mail as read: this is now
  off for everybody, once, and you can switch it on again under AI → Email
  Agent. It then learns only from mail you archive or delete without opening it.
  It no longer deletes mail or files it as spam on its own. An automatic action
  now needs at least five different emails you handled that way, and never
  touches mail that is starred, has an attachment or comes from a VIP, a
  colleague or a conversation you just answered.
- **Auto-send answers less mail.** It answers only the sender, only people you
  have written to before (forwarding mail to somebody does not count), and only
  mail that arrives after you switch it on. A reply to everybody or to another
  address, a reply that uses earlier mail the AI looked up, and an answer to
  mail more than a day old when it arrives stay drafts. Automatic replies and
  bounces get no draft and no answer; mail from a mailing list or bulk sender,
  and mail that asks for no automatic answer, gets a draft at most. A
  conversation gets one automatic answer; the next waits as a draft until you
  have written in it yourself. Every reply Auto-send sends has a hidden mark
  that tells other mail systems not to answer it; the person who reads it sees
  no note. A reply for an account that is not open is drafted when you open that
  account, for mail of the last seven days that is still in the Inbox, and is
  never sent by itself. Mail that failed sender authentication normally gets no
  AI draft.
- **AI drafts can now use your other mail.** While "Draft replies automatically"
  is on, the AI can look up earlier mail of the same account that a reply needs.
  The sender, subject and first lines of what it finds then go to your AI
  provider. Before, this search never found anything. Trash, Spam and mail that
  a filter keeps from the AI are left out.
- **Recipients see your name, not only your address.** Set it under Settings →
  Accounts, "Name shown to recipients". Left empty, a personal address uses your
  Full Name and a shared one such as support@ shows none.
- **The calendar reminds you by default.** New events, meetings you accept, and
  meetings from colleagues or people you have written to remind you 10 minutes
  before; all-day events do not. Meetings still to come that you accepted before
  the update get this reminder too if they have none, even where you had chosen
  None. Choose None again and it stays. A stranger's invitation does not until
  you accept it. Change it in Calendar → Working hours & preferences.
- **Stored data is corrected after the update**, in the background. Subjects and
  names that some mail servers, Sarv's among them, had damaged are read again,
  which can take days for a large mailbox. The email counts of your contacts are
  counted again, so many will be lower. Details a contact got from somebody
  else's signature are corrected, without an AI provider; what you typed stays.

### Added
- **What you are writing survives quitting, updating and a crash.** Open
  messages are kept on this computer, and the next start offers **Restore** or
  **Discard**. A message that will be encrypted is kept locked with your system
  keychain, or not at all, and you are told. If a file or a large picture could
  not be kept, the app says so.
- **Send waits for encryption keys.** With "Encrypt automatically" on, a message
  sent right after you typed the address could go out readable. Send now waits;
  without an answer in ten seconds, or when the lookup fails, it asks whether to
  send without encryption. Without asking, it sends unencrypted only when a
  recipient is found to have no key.
- **A reply can have Bcc people**: press Cmd/Ctrl+Shift+B.
- **A pasted picture becomes an attachment.** It used to vanish.
- **A reply or forward shows the signature and the quoted message** as they will
  be sent, below your own text.
- **Mail you answer or forward is marked so on the server**, and webmail and
  your phone show it.
- **A question before a message above 25 MB goes.** If it is over the limit your
  own server names, it is not sent and the writing box opens again.
- **"Check sending"** on an account's page asks the outgoing server at once. The
  Outbox says when an account has no sending settings and offers **Set up
  sending**.
- **Search says where it looks, and you choose:** the open folder, all your
  inboxes or all mail. With All mail chosen in one account, "Search server" goes
  through your folders, up to 20 each time you press it, but not Drafts, Spam or
  Trash. It is not offered in All Inboxes.
- **`in:`, `label:` and `from:me` find what they name**, whatever your provider
  calls the folder. `larger:` and `smaller:` count attachments.
- **Folders such as "Archive" and "Important" are in the sidebar.** They were
  left out on servers other than Gmail.
- **More keys.** Ctrl+A (⌘A) ticks every conversation on the page and Escape
  unticks them. Cmd+, (Ctrl+,) opens Settings and Cmd+N (Ctrl+N) a new message.
- **Pictures: once, or always from this sender.** "Load images" now asks which
  you mean. Security keeps the list of senders you allowed.
- **Clicking a calendar event shows it**, with a **Join** button for online
  meetings and private notes that are never sent to the organizer. "Edit" opens
  the form. A reminder can come again in 5 or 15 minutes.
- **You can change a contact's name**, and no email can replace it.
- **"AI thinks this may be spam."** The open mail in your Inbox says so and
  offers **Move to Spam** and **Not spam**.
- **Mail marked as spam that is still in your Inbox can be moved.** Security →
  Spam has a **Move to Spam** button for each, which also blocks the sender.
- **Antivirus has its own place, Security → Antivirus**, with a Sarv sign-in in
  the browser. The extension comes switched on, but sends and blocks nothing
  until you sign in. If you had switched it off, it stays off. The form for
  typing a scanner's address and key is gone; a scanner you set up that way
  keeps working.
- **You can confirm somebody's OpenPGP key** by its fingerprint, and the writing
  box says when a key is not confirmed.
- **The AI dashboard shows which mail the AI marked as read** since version
  1.5.0, for the account on screen.
- **A change of Inbox Agent that waits for your approval is shown** at the foot
  of the window in every view. An answer that names no source in your mail says
  so.
- **AI categories can have a name in any script**, such as Hindi or Chinese, and
  a built-in one you changed can be restored.
- **Each account can have a color, be left out of All Inboxes and be kept from
  notifying you.** All Inboxes always keeps at least one account.
- **Removing an account says what is lost with it**, such as unsent messages,
  filters, labels, and drafts that exist only on this computer.
- **Damaged data no longer looks like a new installation.** If the file with
  your accounts is damaged or gone, the app says so and offers the last usable
  backup, if there is one. What you changed after that backup is lost, and you
  may have to sign in again. Accounts the backup does not have can be added
  again, with their mail on this computer.
- **A damaged mailbox can be built again** from the server. The app first names
  what exists only on this computer and does not come back, such as filters,
  snoozes, unsent messages and labels you set here. It does nothing until you
  agree, and keeps the damaged file. If a mailbox file is missing, it says what
  kinds of things were only in it.
- **Damaged or failing extensions are marked**, with "Install again" when files
  are missing. The question before an update says which permissions are new.
- **Extensions hear of the mail you send**, older sent mail included, so that
  VIP Senders, for example, learns whom you write to.
- **Smaller additions:** "Later today" in the snooze menu, the full date when
  you point at it, pictures at their real size in the attachment viewer, a time
  zone list for events, and "Hide signatures in messages" as a setting for List
  view.

### Changed
- **All Inboxes works like Inbox**, with the same sections, order, counters and
  quick filters. Each row carries its account's color. Without sections, both
  show as many conversations on a page as you set in Settings.
- **Mail keys work only in Mail.** `d`, `e`, `r` and the others no longer act on
  an email hidden behind the calendar, a dialog, a menu or a message you are
  writing. `g` can no longer be chosen as a shortcut. A key or button that has
  nothing to do now says why.
- **Archived or moved mail stays in All Email, Starred, labels and searches of
  all mail**, because it still belongs there. Archive and Report spam there take
  what is in the Inbox or, if nothing is there, what you filed in another
  folder.
- **Move and Copy take every message of an open conversation that is in the open
  folder**, not only the oldest. From All Inboxes they take what is in the
  Inbox. Removing a label takes it off every message.
- **"Delete forever" is offered only for mail in Trash**, now also in the open
  mail, and asks first. Everywhere else Delete moves mail to Trash.
- **Restore from Trash puts mail back where it belongs**: drafts in Drafts, sent
  mail in Sent, received mail in the Inbox.
- **"Mark mail as read when I open it" is one switch.** The old choice of
  seconds never had an effect. If you had chosen "Never", the switch is off, and
  mail you open now stays unread. "Mark as unread" marks only the newest message
  you received.
- **You keep your place in the list.** After you archive or delete, the
  highlight goes to the next conversation; after you close a mail, it is on that
  mail. "26 of 266" counts the whole list, and Older and Newer go on to the next
  page.
- **An email that answers two conversations with the same subject joins them**,
  up to 100 emails.
- **"Download message" saves the original email with its attachments**, as your
  mail server has it, so the account must be connected. With attachment scanning
  on, the files inside are scanned first, and a message that is encrypted or
  cannot be scanned is not saved. "Show original" shows the real original too.
- **"Report phishing" is gone.** It never did anything; use "Report spam".
- **An action the server could not do no longer ends without a word.** You are
  told and the email goes back to how it was, or the action is listed in the
  Outbox under "Failed actions", for all accounts. If you discard it there, the
  email goes back to how it is on the server.
- **Drafts are also saved every 30 seconds while you type**, with attached files
  at most every two minutes. The number beside Drafts is the number of your
  drafts, and a draft no longer counts as unread mail.
- **A message keeps the account it was started in**, also when you switch
  accounts while you write.
- **A forward no longer counts as a reply.** It used to remove the unsent reply
  draft of the conversation and mark the mail as answered.
- **Discarding asks first in every writing box** once you have written or
  attached something.
- **"No signature" as the default now means none.** Deleting a signature asks
  first, and accounts that used it go back to your default one.
- **A message that cannot reach the mail server waits instead of failing.**
  While the app runs it is tried again at least every 15 minutes, for up to 3
  days. A message whose connection broke while it was being sent keeps the old,
  lower number of tries. A notification tells you when a scheduled or waiting
  message is given up on.
- **Quitting sends what you already sent.** A message still in its Undo time
  goes out before the app closes. If you are offline, or sending takes longer
  than about two seconds, it goes out at the next start.
- **Send later says when it works:** Sarv Inbox must be running and the computer
  awake. Otherwise the message goes when you next open the app.
- **Send says why it cannot send**: no recipient, nothing to send, or a wrong
  address. Only Cc or Bcc people, or only a file, is enough.
- **Search never asks the AI.** Words with a colon that are no filter, such as
  "Re: invoice", used to go to your AI provider. A quick filter no longer
  narrows a search.
- **AI categories appear on your mail server only if you ask for it.** "Mirror
  AI categories to my mailbox" is off for new installations; if you use it, it
  stays as you set it. No empty "Sarv Inbox" folders are made any more, and
  nothing is mirrored while AI Assist is off. A category you choose by hand is
  still set on the server for Gmail and Sarv accounts; on others it makes no
  folder.
- **You can choose a category by hand on ordinary IMAP accounts too.** The
  choice stays on this computer. Gmail with an app password still cannot.
- **Deleting a label is complete.** It comes off your emails and out of your
  filters; a filter that does nothing else is switched off. No email is deleted.
  Deleting a category takes its mark off your mail.
- **Some names can no longer be given to a label**, such as those of Trash, Spam
  or a category, because such a label could hide your mail. Labels that already
  have one stay.
- **The Inbox can no longer be set to "Don't sync".** If yours is, it stays off
  until you switch it on again under Settings → Folders. That page now also says
  that "Don't sync" can hide a folder in other mail apps too.
- **Calendar times are in your own time zone.** The organizer's time is shown
  too when it differs. For a meeting from an invitation you change only what is
  yours: reminder, calendar, "Show as busy" and notes.
- **Mail in Spam makes nobody a contact.** Somebody you know only from spam is
  no longer in Contacts or among the suggestions; "Not spam" brings them back. A
  contact you named, starred or wrote a note about stays.
- **Some mail is no longer sent to your AI provider.** The check of recent mail
  for signatures after every sync is gone, and with it the Signatures tab in the
  AI settings; nothing used its answer. What you wrote yourself is no longer
  sent when signatures are reviewed to fill in contacts.
- **The question before AI is switched on names everything that is sent**, also
  recent unread mail, the earlier mail a reply needs and senders' signatures.
  Saying yes when you connect a provider in Settings now switches AI Assist on.
- **"Approve for me" changes mail only when you ask for a change.** After a mere
  question, or when in doubt, the change waits for you.
- **The small Inbox Agent panel stays open until you close it.** It used to
  vanish when the answer arrived, and what you were typing could then archive or
  delete the open mail.
- **Meeting times that Inbox Agent offers never overlap.** A draft with a time
  of day that is neither from your calendar, nor in the conversation, nor in
  your instructions is not used.
- **"Important only" notifications work without AI.** New unread mail in your
  Inbox then notifies you.
- **AI Assist learns from your stored mail once a day at most**, in small
  pieces. It used to stop the app for a second or more after every sync. Replies
  the AI sent by itself no longer count as yours.
- **The security shield confirms a sender only when DMARC does.** Passed SPF and
  DKIM checks alone now read "Unverified".
- **Mail of a sender you reported goes to Spam only when it arrives**, not from
  a folder you filed it in.
- **A new OpenPGP key or backup needs a passphrase of at least 12 characters**,
  typed twice. Existing ones keep working.
- **The app asks only your own mail server whether it is connected.** It used to
  contact `www.google.com` first.
- **Closing the window on a Mac** keeps the message you are writing, and new
  mail goes on arriving until the computer sleeps.
- **A choice in Settings counts at once.** Only text you type waits for **Save
  Changes**.
- **Times are written one way in the whole app**, by your Mac's clock; on
  Windows and Linux by the usual way of your region.
- **Mailbox files are cleaned up in the background.** Pictures inside emails you
  deleted and an unused log are removed; the files do not get smaller at once.
- **Smaller changes:** the window opens where you left it, setup errors name
  what to check, messages about sending appear inside the app, the filter
  "Unlabelled" is now "Not sorted by AI", new events start at the next free half
  hour, how much mail is fetched first is now under Settings → Advanced, pages
  and totals of folders and labels count conversations, and the app stays usable
  during the first sync of a large mailbox, except for a moment with a very
  large message.

### Fixed
- **Older and Newer no longer skip mail.** Some unread mail in a section was
  never shown. Reading on now goes through every conversation once, also on the
  next pages and sections.
- **Two different emails with the same message ID are both shown.** One was
  hidden, a forged email could take the place of a real one, and deleting or
  archiving could reach the wrong one on the server. An email hidden this way
  appears after the update.
- **Delete on a mail in Trash never touches the rest of its conversation.** It
  could move the other mails to Trash without asking. Trash and Spam show only
  what is in them, and actions there take only that.
- **A deleted email stays deleted**, even if you quit or go offline within the
  Undo time. An email you take back out of Trash stays out. A reply you sent
  from another device just before you deleted its conversation goes to Trash
  too.
- **Moving many emails survives quitting.** If you closed the app a moment
  later, only some were moved. The app now goes on at the next start.
- **What you do offline now reaches the server**, and so does what you do while
  the server is busy or to an email another device has moved.
- **Actions reach the account the email belongs to.** In All Inboxes, a delete
  or move could go to another account. Move and Copy work for one account at a
  time.
- **Keys act on the conversations you ticked**, not on the highlighted one.
  Ticks end when you change the mailbox, folder, search, filter or page.
- **A key does one thing, once.** Held down, only `j`, `k` and the up and down
  arrows repeat. Escape closes one thing at a time. Shortcuts you change work,
  and `u` takes back a send or a delete also in Calendar, Contacts and Settings.
- **A snooze covers the whole conversation**, also from a search or a category.
  Mail you move to Trash or Spam is no longer snoozed.
- **All Inboxes names an account it could not load.** A list or search that
  fails says so.
- **Labels, stars, categories and the Important mark stay.** They could come off
  by themselves, when a server refused another change, when you moved the mail
  on another device, or when you marked it as Important. An email that lies in
  the folder of a label with "Show in webmail" keeps that label until you move
  the email.
- **Files placed inside a message are listed as attachments**, also without a
  name. A message without text says so instead of showing code. Mail you already
  have is checked in the background.
- **Messages are shown whole.** Text between quoted lines and in some Outlook
  replies was hidden, the last lines of some messages were cut off, and some
  lost their layout in dark mode. Plain-text mail keeps its lines and has links.
- **Read and unread are right.** Mail you mark as unread on another device stays
  unread while it is open here, and the numbers in the sidebar change once, not
  twice.
- **Many small corrections in the list and reader:** a list opens at its first
  mail and a conversation where you begin to read, vertical split works in a
  small window, Chat view shows encrypted mail, a very large mail no longer
  freezes the window, and the paperclip is right once the text is there.
- **Your saved drafts stay.** Sending or discarding one reply, or an automatic
  reply, deleted every other draft you had saved in that conversation, here and
  on the server. Now only that message goes, and what the AI had drafted by
  itself.
- **Deleting a draft deletes only that draft.** Delete could also move the email
  it answers to Trash. A draft you deleted no longer comes back.
- **Drafts written offline reach the mail server.** The older version there was
  deleted while the new one stayed on this computer. It is now removed only
  after the new one is uploaded.
- **A draft reopens as you left it**, with its formatting, pictures, subject and
  people, and from its own account or send-as address. Bcc people are in the
  saved draft only, never in the mail that is sent. Pictures from the internet
  in a reopened forward are not loaded while you write, unless you always show
  them.
- **What you type is not overwritten.** Text typed while a draft is being saved
  is saved too, and starting another message saves the open one as a draft
  first. A message that could not be put in the Outbox comes back.
- **The address you type is the address you get.** Enter or Tab after a complete
  address could add somebody else from the suggestions. Names with a comma or a
  dot stay whole, also in a pasted list.
- **Only the message you are in is sent.** Cmd/Ctrl+Enter sent every message on
  screen, even an AI draft nobody had read. With the cursor outside a message,
  nothing is sent. Pressed twice, it also said "Send anyway" to a question; now
  only Enter and the buttons answer.
- **Undo send brings everything back**: Encrypt, Sign, the read receipt and the
  reminder. Before, an encrypted message could go out readable the second time.
  A reply also comes back after you have moved on to another folder or account.
- **A new message no longer appears in the conversation you have open.** A Reply
  there went to the wrong person. A reply to your own sent mail keeps the people
  you wrote to.
- **A forward from the list has the whole message and its files**, and an answer
  from All Inboxes goes out from the right mailbox.
- **Answers in an encrypted conversation stay encrypted.** A forward passes on
  what you read, and you are asked before its text leaves without encryption. A
  key you import while writing is used at once.
- **An unsent answer no longer takes your keys.** When the next conversation
  opens with one, press `r` or click it to write on.
- **Many small corrections in writing:** "Add link" works, a space in the To
  field no longer ends a name, a clicked draft opens, tables and empty lines
  survive in the mail you send, a reply begun on your phone quotes the message
  once, and a new message leaves the cursor where you clicked.
- **A message goes out once, even if the connection breaks at the last moment.**
  If the mail server had the message but did not confirm it, the app sent it
  again. It now waits in the Outbox as "May have been sent", and only you can
  retry or discard it; "Retry all" leaves it alone.
- **You learn which recipients were refused.** The app names them and keeps a
  message for them in the Outbox; before, it said "Sent".
- **Mail scheduled in the first session after installing is sent on time**, and
  a message being sent can no longer be "discarded" and delivered all the same.
- **Search finds words in every script**, and names with and without their
  accents. Dates are whole days on your computer's clock: `after:` and `before:`
  include the day you type.
- **Search results are newest first, with one total**, and can be deleted and
  moved whatever folder is open behind them. Enter in the search box goes to the
  results.
- **Searching the mail server uses your whole search**, lists what it finds at
  once and tells you when it failed.
- **Removing the "Sarv Inbox" labels no longer loses mail.** A folder with the
  only copy of an email could be deleted. "Remove labels and stop mirroring" now
  puts such mail back in your Inbox and keeps a folder it cannot empty safely.
- **Renaming a label keeps its mail, the labels under it and its filters.** A
  folder of that name on the mail server keeps the old name, and the app tells
  you.
- **Folders renamed or deleted elsewhere follow here.** A renamed folder keeps
  its labels, snoozed mail, settings and filters; one with no mail in it counts
  as new. A deleted folder goes with its mail, except mail that is also in
  another folder, and only when the server left it out twice in a row and says
  that it does not exist.
- **Trash, Spam, Sent and Drafts are recognized whatever your provider calls
  them.** With other names, deleted mail and spam could stay in the Inbox and go
  to the AI to be sorted.
- **Mail that another device or a server rule files into a folder is found.**
  The app looks for it every five minutes, without a notification.
- **Filters are made for the right account**, and "Apply to existing emails"
  reaches all received mail, not only the newest 5,000, and the server too. The
  Filters page tells you when something did not work.
- **Invitations from Outlook and Teams no longer go missing or show a wrong
  time.** When a time is not certain, the email says so. Repeating meetings from
  people whose week starts on Sunday are added too. Invitations refused for
  these reasons are added after the update, except meetings you deleted. Series
  on a day such as "the second Tuesday of the month" and yearly ones are still
  not added.
- **Changes the organizer makes to a series arrive.** A moved meeting moves, as
  tentative if you had accepted the old time, and a change the app cannot read
  is marked. Your reminder and the single meetings you deleted stay as they
  were.
- **A meeting says "Accepted" only when your answer was sent.** It said so also
  while the answer waited in the Outbox or had failed. A meeting you deleted
  from the calendar can be answered again, and an Accept that was still waiting
  when you deleted it is not sent.
- **Many small corrections in the calendar:** a file with an unsupported or
  cancelled event is imported without it, a missed reminder is shown once if the
  event has not started, a repeating event with a changed meeting can be edited
  as a whole, and an invitation shows how the meeting repeats and why the
  calendar cannot take it.
- **A contact gets only its own details.** Your own address no longer takes a
  name from an email, mail that fails the sender check no longer names a
  contact, and your company or phone number is not taken from a quoted
  signature.
- **Phone numbers are no longer missed, lost or given to the wrong person**, and
  signatures in plain-text mail are read. Numbers are now looked for whenever
  signatures are reviewed, without a click on Scan. The first Scan after the
  update reads all email once more, so it takes longer.
- **Contacts lists people.** Company entries with an invented address are gone.
  The search looks for every word in name, address, company, title and phone
  number.
- **Switching AI Assist off now lasts, and stops the work in progress.** It
  could be back on after a restart, and a reply being written was finished and,
  with Auto-send on, even sent. Off means that nothing is sent to the AI by
  itself; Inbox Agent, Polish and summaries still work when you start them.
- **"Skip AI checks" keeps the AI away everywhere in the background.** Such mail
  was still sent to your provider, for example to read the sender's signature.
  What you start yourself still works.
- **Auto-send stays out of your way.** It sends nothing while you are writing an
  answer or yours waits in the Outbox, nor to mail you just deleted or reported
  as spam. If the app ends while it sends, Activity says "Drafted reply, may
  have been sent".
- **Mail that waited for the AI is sorted.** A problem with the provider no
  longer leaves mail unsorted, and you are told why. Recent mail that was given
  up on, or that arrived while AI Assist was off, goes to the AI when the
  provider works and AI Assist is on.
- **"Polish" loads no pictures the AI wrote.** A note hidden in an email could
  make the AI add an invisible picture that carried text of your conversation.
  Only pictures from your own draft are kept.
- **Mail is sorted by the address and name of its own account**, so a second
  account gets "Needs response" too. Strangers at Gmail no longer count as
  colleagues if you use Gmail yourself. Automatic actions, and their Undo,
  happen in the right mailbox and on the server.
- **Inbox Agent finds more and claims less.** It searches the mail server for
  mail that is not on this computer yet, and reads the meetings in your calendar
  that came from invitations. It gives email times in your time zone, and in
  English, German and Hindi it no longer says it did what it did not do.
- **An AI server on your own computer can be connected**, such as Ollama or LM
  Studio. Plain http works for this computer only.
- **The app no longer freezes while the AI sorts your mail.**
- **Reporting spam blocks the spammer, and nobody else.** Only the outside
  sender who started the conversation is blocked, not the people who answered.
  If you report the mail of somebody you know or trust, they are blocked too and
  no longer trusted. They are not blocked for a mail forged in their name, or
  when you report only another person's answer to them. "Report spam" in the
  menu of one message is about its own sender. Your own addresses cannot be
  blocked, and one that an older version had blocked is freed. "Not spam" takes
  the block back and clears the spam filter's warning. Warnings about a forged
  sender or a misleading link stay.
- **Phishing that only its text gives away is moved to Spam** shortly after the
  text arrives. It was marked, but stayed in the Inbox. Mail you have opened,
  read, starred or snoozed by then, mail from someone you trust and mail you put
  into the Inbox yourself stays. So does mail marked before this update.
- **A forged email can no longer look signed.** Green "Signed" needs a key that
  you imported or confirmed, that a key directory knows, or that came with an
  email the sender's own domain vouched for. Otherwise the mark is grey:
  "Signed, unverified". Keys learned earlier turn green again when you open an
  email that passes the check.
- **Mail that failed its sender check is trusted less.** The app no longer
  learns encryption keys from it or from spam, and allowing a sender no longer
  loads pictures there.
- **Bcc people stay hidden in encrypted mail.** Their keys were listed in it.
- **Your web search key (Tavily) is kept in the protected store**, no longer in
  plain text. A key you had saved is moved there. Where the computer cannot
  protect it, the app says so.
- **The log file and error messages say less about you.** Folders you made stand
  in the log as short codes, and errors as their kind, not in the words of a
  server or an extension.
- **Smaller security corrections:** invisible characters can no longer change
  how a subject or name reads, forwarded mail is not marked "Be careful" when
  DMARC confirmed the sender, the block list takes only email addresses, and a
  very long sender name or signature can no longer freeze the app.
- **The connection comes back by itself after sleep, a network change or an
  outage**, and mail that arrived meanwhile is fetched. On a Mac this needs the
  window: if you closed it, open it again after sleep.
- **New mail no longer waits unseen while the app says "Live".** The status bar
  tells the truth about a lost connection, a refused password and mail that is
  still missing ("Sync issue").
- **A rejected password says so, for every account.** The app no longer repeats
  it every two minutes, which could lock the mailbox.
- **A wrong server setting no longer stops your mail.** New settings are tried
  first. If they fail, the account goes on with the old ones, and the form keeps
  what you typed.
- **The first sync of a large mailbox is faster and complete.** An added account
  no longer waits half an hour for its older mail, and older mail is not skipped
  when a server cannot list a folder.
- **Clicking a notification opens the email in its own account.** On a Mac this
  works while the window is open.
- **Text you typed is not lost.** Selecting text and letting go of the mouse
  beside a window no longer closes it. Settings, AI, Security, the calendar and
  Contacts ask before a form with unsaved text goes away.
- **Damaged settings are repaired** from a second copy. If there is no good one,
  Settings offers **Start with fresh settings**.
- **Extension panels are shown.** In the released app every panel was empty. An
  extension that the catalog installed without its panel is offered as "Install
  again"; your settings for it are kept.
- **An extension you removed stays removed.** One you removed before this update
  can come back once more. After an update or logging off from Windows,
  extensions are no longer switched off as if the app had crashed.
- **The backup of your accounts is made only from a file that was checked.** A
  damaged file could replace the good one. If a data or key file cannot be used,
  the app names the file and what is wrong.
- **Lighter on your computer.** Folders in large mailboxes open faster, the app
  does less while idle, and a full disk no longer freezes it or keeps it from
  quitting. Screen readers name the buttons of the mail list and the writing
  box.

### Security
- **A sender's website can no longer freeze the app through its icon.** To
  show a sender's logo, the app downloads the icon from their domain's
  website. A specially made icon of a few hundred bytes could keep the app
  busy for seconds, or for minutes, while it checked whether the file was an
  SVG, and the whole app stopped responding in that time. The check now takes
  the same tiny moment for any icon (`@sarv-in/mailguard` 0.4.5,
  GHSA-rwhm-jh34-2g2x).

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

[Unreleased]: https://github.com/Sarv/Inbox/compare/v1.6.0...HEAD
[1.6.0]: https://github.com/Sarv/Inbox/releases/tag/v1.6.0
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
