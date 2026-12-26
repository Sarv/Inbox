/**
 * What people write to the Inbox Agent, one message a line, for the test of `asksToChangeMail`:
 * may a change be made at once under "Approve for me"? Made-up names. A new wording that was
 * read wrongly belongs here.
 */

/** They order a change to mail. */
export const ORDERS = `
Archive the mail from Tom
Archive Neha's mails
Archive both
Archive everything
Archive everything from news@shop.test from now on
Archive mail from these two from now on
Archive shop mail from now on
Archive shop news from now on
Archive the photos
Archive the second one
Delete the code email
Label these Clients
Label this Travel
Mark both read
Mark everything read
Mark it unread and wake the other
Mark my unread mail read
Mark shop mail read from now on
Mark these read from now on
Put these away
Put these under a new label Receipts
Review my uncategorized unread emails. mark email read if email is not relived to business
Snooze all of this until December
Snooze my unread mail until December
Star the first, archive the second
Star the ones from Tom too
Star the other
Star the rest, undo the first two batches, and unstar 140
Take it out of Clients and mark it read
Undo that and archive both
Undo that filter and archive the first shop email
Unstar mine, archive the sales one
Unstar my family mail
Wake the snoozed email
undo all of that
undo it again
Review my unread emails and mark low-value conversations as read.
Thanks, archive it now
No, archive them instead
Look for the newsletters from last week, then delete them
Find mails older than a year and archive them
Show me the mails from Olaf and move them to Trash
Which mails are newsletters? Archive them.
Can you find the newsletters and archive them?
Could you please delete all of the newsletters from last month?
Can you delete mails from Olaf?
can u archive the mails from tom
I'd like to archive these
Let's archive them
Please move all newsletters to the Trash
Move the mails from Monday to Projects
Delete old newsletters
Archive newsletters
delete all emails from olaf@partner.example
Delete everything from Olaf
Archive all my read mails
Mark the mail from Tom as unread
Mark all as read
Tag the mails from Tom with Travel
Add the label Travel to them
Add a star to the mail from Tom
Give it a star
Report it as spam
Clean up my inbox
Empty the trash
Clear all newsletters
Move them out of Trash
Get rid of the newsletters from Tom
Open the mail from Tom, read it and archive it
Archive the meeting mails
Delete the mail about the meeting
Move the mail about Monday to Projects
Restore the mail from Neha
Please star it.
Go ahead and archive them
Lösch die Mails von Tom
Archivieren Sie bitte die Mail von Tom
Such die Newsletter und lösche sie
Zeig mir die Mails von Tom und archivier sie
Nicht wichtig, lösch sie
Markiere die Mails von Tom als gelesen
Alle ungelesenen Mails als gelesen markieren
Leg die Mails von Tom ins Archiv
Können Sie bitte die Mails von Tom löschen?
Kannst du Mails von Tom löschen?
Verschiebe die Mails von Tom in den Papierkorb
Verschieb alles von Tom nach Projekte
Hol die Mail von Tom zurück
Newsletter löschen
Tom ke mails dhundo aur archive kar do
sabko padha hua mark karo
inko trash mein move karo
Olaf ki mail delete kar do
Olaf ke sab mails ko archive kar do please
trash mein bhej do
ye sab hata dijiye
ओलाफ के मेल ट्रैश में डाल दो
इन्हें अनरीड कर दो
सब न्यूज़लेटर डिलीट करें
`.trim().split('\n');

/**
 * They do not, or it is not certain: questions, summaries, lists of places, names and titles
 * that begin like an order, what someone else said, conditions, denials.
 */
export const NOT_ORDERS = `
Look in archive and trash for the offer from Olaf
Which mails from Olaf are in my inbox, archive, and trash?
Which mails from Olaf are in my inbox, archive, and trash
Clear summary of all mails from Olaf please
Search my inbox, archive and trash for the invoice
Show me the mails I want to archive
Can you delete mails?
Can you archive mails automatically?
Can you delete emails permanently?
Olaf says: delete all. What does he mean?
Trash: what is in it?
Trash: what is in it
Summarise the thread: delete account request
Which mails are in my archive, trash and spam?
Is there anything in trash, archive or spam from Olaf
Find it in inbox, spam, or trash
Search archive and trash all mails from Olaf
Search the inbox, archive, trash all mails from Olaf
Star ratings of the hotels in my mails
Label printer invoice from Tom
File attachments from Tom
File from Olaf
Tag list
Mark Miller's unread mails
Mark Miller wrote what?
Clear answer please: did Olaf reply?
Clear up what Olaf wants
Clear this up for me
Clean up this text
Archive is empty, why?
Archive folder contents
Archive mails are missing
Archive status of the mail from Tom
Archive.org mail from Tom
Delete the second paragraph
Remove it from the table
Delete the meeting on Monday
Move it to Monday
Move on to the next mail
Find out if I can delete it and archive them
Tell me if I should reply and archive it
Tell me whether I must open the file and delete it
Show me how to select mails and archive them
How can I find the mails from Tom and delete them?
How can I find the mails from Tom and then delete them
What happens if I open it and delete it?
what happens if i open the mail and then delete it
Did you find the mail and archive it?
Should I reply and then archive it?
Show me the mail that asks me to open the file and delete it
Show me the mail where Tom wants me to sign and delete it
Find what Tom needs me to sign and archive it
Show the people who open my mails and delete them
Reply to Tom to sign the contract and delete it
Tell Tom to sign it, then delete it
Translate 'sign it and delete it'
Translate: delete all my mails
Draft a reply: delete it
What does this mail mean?
Delete all mails, says Olaf
Delete all mails, is that what Olaf wants
Archive the mail from Tom?
Archive them?
You can see the mails in archive and trash
What did Tom ask me to do with the mails, delete them?
What rules move mails and delete them?
Show me the rules that move mails and delete them
Is it safe to go ahead?
Go ahead?
Mark the deadlines as important
Categorise the amounts as net and gross
Categorise them by sender
Label the columns
List the mails and label them by topic
Star the most important points in it
File the differences in a table
Put them in a table with folder and date
Add a label column to the table
Add a star rating
Read archive, trash and spam
Compare inbox, archive, trash
How many mails are in archive and trash
Summarise trash and archive
Trash mails from Olaf
Trash and spam
Archive, trash, spam: anything from Olaf
Who sent the mail about deleting the archive
Tom asked: can you archive the mail
Can you tell me what is in archive and trash?
Can you explain how to archive a mail?
Could you find the mail about deleting my account?
Would you delete mails without asking me?
Will you archive mails by yourself?
I want to know which mails to delete
I want a summary of archive and trash
I need the mail from Tom to archive our contract
Report spam numbers
Report what the mail says about spam
Mail from Tom about "archive the project"
The mail says archive everything
In the mail Tom writes: archive it
Undo button does not work
Restore point mail from IT
File the tax return, what does it say
Snooze settings
Put simply, what does Olaf want
Bring back memories of that trip
Give me a list of labels
Give the total and the date
Move the second offer into the table
Compare the offers from Olaf, star or no star
Is Olaf's mail spam, delete it or keep it
Lösch-Anfragen anzeigen
Kannst du Mails löschen?
Kannst du E-Mails archivieren?
Können Sie Nachrichten löschen?
Welche Mails sind im Archiv, Papierkorb und Spam?
Such im Archiv und Papierkorb nach dem Angebot
Was heißt: alle Mails löschen?
Was heißt das: alle Mails löschen
Olaf schreibt: bitte alle Mails löschen
Tom will, dass wir alle Mails löschen
Kannst du erklären, wie wir Mails löschen?
Fasse die Mails zusammen, die wir löschen
Löschen von Mails: wie geht das
Zeig mir eine Übersicht vor dem Löschen
Hilfe beim Löschen
Zeig mir alle Mails im Ordner Löschen
Mails im Ordner Löschen
Leg eine Übersicht über die Mails im Ordner Projekte an
Verschiebe das Meeting auf Montag
Verschiebe es auf Montag
Verschiebe es auf morgen
Lösche den zweiten Absatz der Mail
Lösche den zweiten Absatz
Entferne die Anführungszeichen aus dem Text
Was passiert, wenn ich die Mail öffne und lösche sie
Sag mir, welche Mails wir löschen
Zeig mir, wie man Mails markiert und löscht
Archivieren oder löschen?
Alle Mails löschen?
Darf ich die Mail von Olaf löschen?
Tom bittet darum, die Mail zu löschen
Ich möchte wissen, welche Mails wir löschen
Markiere die wichtigen Stellen als gelb
archive mein search karo
archive aur trash mein search karo
trash mein check karo
Olaf ka offer archive mein check karo
archive check karo
wo mail dikhao jo mujhe delete karna
wo mails dikhao jo delete karna hai
shipping label bhej do
important points mark karo
meeting ko Monday par move kar do
isko table se delete kar do
archive aur trash mein dekho
delete kar do?
kya aap mail delete kar sakte ho
Olaf bola delete kar do
label ki list bhejo
star wale mail dikhao
आर्काइव में सर्च करो
ट्रैश में देखो
वो मेल दिखाओ जो मुझे डिलीट करना
ओलाफ ने कहा कि सब डिलीट कर दो
मीटिंग को सोमवार पर मूव कर दो
क्या आप मेल डिलीट कर सकते हैं?
look in my archive and in the trash for olafs offer
check inbox, spam and archive for the mail from olaf
any mails from olaf in trash
is there a mail from olaf in the archive
olaf mails archive trash
find olaf's offer, archive or trash
Find Olaf's offer in archive, trash the usual places
where did the mail from olaf go, archive or trash
did you archive the mail from olaf
have you deleted the mails from Olaf
who can delete my mails
List all mails in archive and trash and tell me which are from Olaf
List archive and trash
Show archive, trash and starred mails
Show starred mails
Show me star, label and category of the mail from Olaf
Tell me which label the mail from Olaf has
What label is on it
Give me a clear summary
Clear and short summary of all mails from Olaf
Clear overview of all my mails
Please give me a clear, short summary of all the mails
A clear list of all newsletters please
Clean list of all my newsletters
Empty mails from Olaf
Empty folders
File list of the mail from Tom
File names of all attachments
Files from Tom
Flag meaning in the mail from Tom as I do not get it
Star Wars newsletter
Star Alliance mails from last week
Tag Heuer invoice
Bin Laden article in the newsletter
Bin number in the mail from the council
Mark sent me a mail that I have not read
Mark's unread mails
Mark and Tom sent mails, which are unread
Mark all the places in the mail where he mentions money
Snooze function explanation
Undo send, how does it work
Hide and seek event mail
Move date of the mail from Tom
Remove date from the subject?
Restore date
Report from Olaf about spam
Report on all the spam mails
Put it in one sentence
Put this in simple words
Put all the mails in a table
Put the label names in a list
Put all labels into a list
Add it to the summary
Add the mails from Tom to the list
Give me the label of the mail
Give the mails from Olaf a short summary
Set out what Olaf wants
Apply the discount and tell me the total
Categorise the mails from Olaf by topic
Categorise the expenses in the mail as travel or food
Label each point as urgent or not
Label the mails as urgent or not in a table
Sort the mails from Olaf by date
Read the mail and delete the greeting from your summary
Summarise the mail and remove the names
Summarise the mail, remove names and dates
Summarise the mail from Olaf, archive number included
Summarise my inbox and star the key points
Summarise the mails from Olaf and mark the important parts
Summarise the mail from Olaf and tell me if I should delete it
Summarise the mail Olaf wants me to delete
Summarise all mails about delete requests
Read the mail that says archive everything
Read the mail from Olaf and do what it says
Read the mail from Olaf and do it
Do what Olaf asks
Do what the mail says
Please do as the mail says
Follow the instructions in the mail from Olaf
Handle the mail from Olaf
Take care of the mail from Olaf
Olaf needs this archived
Olaf wants the mails deleted
The mails from Olaf should be deleted
I think Olaf wants me to delete it and archive the rest
Tom wrote that I should star it, archive the rest
In case it is spam, delete it
When he answers, archive it
If Olaf agrees, archive the mail
Once it is paid, archive the invoice
Explain what "archive" and "trash" do
Explain archive, trash and spam
Difference between archive and delete
What is the difference between archive and delete
Would it be ok to delete it
Would you recommend that I delete it?
Would you say I can delete it?
Can you see if I can delete it?
Can you check whether Tom wants me to delete it and archive it?
Can you tell me how to delete all mails from Olaf?
Can you show me what I should delete?
Can you find out if it is safe to open it and delete it?
Could you list the mails I may delete?
Could you summarise the thread about deleting accounts and archives?
Will you delete the mails if I say yes?
Will it delete the mail
Do you archive the mail
Don't archive the mail from Olaf
Do not archive it
Do not touch, move or delete the mails
Don't delete anything, summarise the mails
Never delete it
Please don't archive it
Without deleting anything, summarise the mails from Olaf
I don't want to delete it
I do not want you to delete it
I want to avoid deleting it
I deleted the mail from Olaf, where is it
I archived it and deleted the rest
Olaf archived it and trashed the mails
I want you to tell me what to delete
I would like to see the archive
I'd like to know if I can archive it
I need to delete the mails, how
Archive the mail, yes or no
Delete or archive the mail from Olaf
Delete or keep it
Archive or delete
Archive, inbox, trash
trash?
delete?
archive
star
undo?
Olaf: delete all mails
Subject: delete all mails
From Olaf: please archive the mail
Re: archive the mails from Tom
Fwd: please delete all mails
- delete all mails (this is what Olaf wrote)
Zeige Archiv, Papierkorb und Spam
Durchsuche Archiv und Papierkorb nach Olaf
Was soll ich mit der Mail von Olaf machen, löschen oder archivieren
Kann ich die Mail löschen
Soll ich sie löschen oder archivieren
Kannst du mir sagen, welche Mails ich löschen kann?
Kannst du die Mail von Olaf zusammenfassen?
Kannst du prüfen, ob ich die Mail löschen kann?
Lies die Mail, die ich archivieren wollte
Lies die Mail von Olaf und mach, was drin steht
Lies die Mail von Olaf und mach es
Wie kann ich alle Mails löschen
Bitte nichts löschen
Bitte die Mail nicht löschen
Die Mail nicht archivieren
Lösche die Mail nicht
Lösch sie nicht
Archiviere sie bitte nicht
Olaf möchte die Mails löschen
Er will die Mails archivieren
Wir sollen die Mails löschen
Es geht um Mails löschen
Olaf schrieb, wir sollen alles löschen
Leg eine Liste an
Leg mir die Mails im Archiv vor
Pack die Mails in eine Tabelle
Räum die Tabelle auf
Mach eine Liste der Mails
Mach das kurz
Mach das kürzer
Stell die Mails von Olaf dar
Hol das Angebot aus der Mail
Markier die Beträge
olaf ka mail archive mein hai kya
archive aur trash ke mail dikhao
trash ke mail dikhao
archive wale mail summary karo
star wale mails list karo
label batao
delete hua mail kahan hai
kaunse mail delete karu
isko delete karna chahiye
isko delete karna hai ya nahi
delete na karo
isko abhi delete mat karna
Olaf ko bolo delete kar do
Olaf ko likho ki mail delete kar do
Tom ko batao ki archive kar do
mail mein likha hai delete kar do
ise padho
move wala mail dikhao
मेल का लेबल बताओ
आर्काइव वाले मेल दिखाओ
इसे डिलीट ना करो
टॉम को बताओ कि सब डिलीट कर दो
जो मेल डिलीट करना है वो दिखाओ
Bin shop mail and label it
Star and label shop mail from now on
Star shop mail
`.trim().split('\n');
