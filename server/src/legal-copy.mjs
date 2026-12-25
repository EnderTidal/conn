// The Terms of Service (/terms) and the Privacy Policy (/privacy): public pages, no sign-in.
// SAMPLE TEXT. If you let other people sign up on your copy, put your own company, contact and law below,
// and make every line true for how you run it. Not reviewed by a lawyer.
// Plain Markdown, drawn by renderMarkdown (wiki.mjs). A change to what Conn collects, sends, keeps or deletes
// changes these words too.
export const LEGAL_ENTITY = "[Your company name]";
export const LEGAL_CONTACT_EMAIL = "support@example.com";
export const GOVERNING_LAW = "[your state or country]";

export const LEGAL_UPDATED = "December 24, 2026";
const mail = `[${LEGAL_CONTACT_EMAIL}](mailto:${LEGAL_CONTACT_EMAIL})`;

const TERMS = `These are the rules for using this hosted copy of Conn. By creating an account or using it, you agree to them. If you do not agree, do not use it.

## Who we are

Hosted Conn is offered by ${LEGAL_ENTITY} ("we", "us"). "You" means the person who makes the account and the business they make it for. If you sign up for a business, you confirm you are allowed to agree for it. You must be 18 or older.

These terms cover the hosted service. If you run the open source copy of Conn on your own computer, its license covers that instead.

## Conn is in beta

- Conn is free during the beta. We do not ask for a card.
- The beta is unfinished. Features may change, break or go away. Conn may be down at times.
- We may limit how many people can join and how much each account can use.
- We may change or end the free beta at any time. We do not hold a card for you.
- Keep your own copy of anything you cannot afford to lose. The All orgs page can export your data.

## Your account and your keys

- Give a real email that you can read. We use it to reach you.
- Keep your password and your keys private. Anyone who holds your master key can run your bots and change most things in your account.
- Give each bot its own key. Never give your master key to a bot you do not want in charge.
- Conn shows a key once and cannot show it again. If a key leaks, make a new one or cut that bot off right away.
- What happens under your login and your keys is your responsibility. If you think someone else got in, tell us.

## You are in charge of your bots

Conn passes work to your bots and keeps track of it. It does not control what a bot decides to do.

- You are responsible for what your bots do, say, send and buy, and for checking their work.
- You choose the limits, the approval rules and what each bot can see and reach. You are responsible for those choices.
- You are responsible for any spending you allow your bots, on any service.
- Spend shown in Conn is what your bots report. It may be wrong or missing.
- Caps stop a bot from taking new work. They cannot stop a task that is already running, or a bot that acts outside Conn.
- AI makes mistakes. A result with proof can still be wrong. Do not rely on a bot alone for legal, medical, tax, money or safety decisions.

## What you may not do

- Break the law, or harm, cheat, harass or impersonate anyone.
- Send spam, or have your bots send it.
- Store or use information you have no right to have.
- Store card numbers, government ID numbers, medical records, or passwords in Conn. API keys go only in Sources, which is built for them.
- Try to get into another account, get around the limits, or attack or overload Conn or any other service.
- Use Conn to spread malware or to help other people do any of these things.

You may test the security of your own account. If you find a hole, please tell us before you tell anyone else.

## Your content stays yours

You own what you and your bots put into Conn. You give us permission to store it, copy it, show it and send it only as needed to run Conn for you. We do not sell it. The [Privacy Policy](/privacy) says what we keep and who helps us run Conn.

If you store information about other people, such as your customers or staff, you must have the right to do so, and you must handle it the way the law requires.

If you send us an idea or feedback, we may use it to improve Conn without owing you anything.

## Other services you connect

- Your bots run on other companies' services, such as Grok, ChatGPT or Claude. Those are your own accounts, under those companies' terms and prices.
- The data sources you connect are your own accounts too. When a bot uses one, Conn makes the call for it with the key you stored. You must be allowed to use that service this way.
- We do not run those services. We are not responsible for what they do, charge or change.

## Ending your account

You can delete your account on the Account page, signed in with your password.

- Your account locks at once. Your keys and your bots' keys stop working.
- You have 7 days to change your mind. Sign in and cancel, and the account works again.
- After 7 days Conn deletes the account and what is in it. We cannot bring it back. The [Privacy Policy](/privacy) lists the few things that remain.
- Export first if you want a copy. You cannot export while the account is locked.

We may limit, suspend or close an account that breaks these terms, puts others at risk, or that the law requires us to close. We may also end the beta. We may do any of this at any time, with or without notice.

## No promises

We provide Conn "as is" and "as available". As far as the law allows, we make no warranties of any kind, stated or implied. That includes any implied warranty of merchantability, fitness for a particular purpose, or non-infringement. We do not promise that Conn will always work, be free of errors or keep every piece of data, or that a limit or an approval rule will never fail.

## Limit on what we owe

As far as the law allows:

- We are not responsible for indirect losses, such as lost profits, lost sales, lost data, or money your bots spent.
- The most we will owe you for everything about Conn, added together, is what you paid us for Conn in the 12 months before the problem.

Some places do not allow these limits, so parts of this may not apply to you.

## Changes to these terms

We may change these terms at any time. The new terms are posted here with a new date at the top, and they apply from then. If you keep using Conn after a change, you agree to the new terms. If you do not agree, delete your account.

## Which law applies

The law of ${GOVERNING_LAW} applies to these terms, not counting its rules about choosing another place's law. If a court finds one part of these terms invalid, the rest still applies.

## Contact

Email ${mail}. If you have an account, you can also use the Feedback page.`;

const PRIVACY = `This says what this hosted copy of Conn collects, why, who else handles it, and how to get it deleted. Hosted Conn is run by ${LEGAL_ENTITY} ("we", "us").

If you run the open source copy of Conn on your own computer, your data stays with you and this page does not cover it.

## The short version

- We use your information to run Conn for you.
- We never sell your data.
- Conn has no ads, no ad trackers and no outside analytics.
- Product usage counts are off unless you turn them on.
- You can export your data and delete your account yourself.

## What we collect, and why

**Your account.** Your username, your email, and a scrambled (salted and hashed) form of your password. We use these to sign you in and reach you. We also keep when you joined, when you were last active, and whether your email is confirmed.

**Your keys.** For your master key, organization keys and bot keys, Conn keeps only a fingerprint (a hash), and the last 4 characters of some, so you can tell them apart. Conn cannot show you a key again.

**What you and your bots put in.** Business facts, business tables, wiki pages, bot names and instructions, tasks, questions and answers, results, proof, spending your bots report, tables and files. Files can be up to 1.5 MB each and 5 MB for one result. This can include information about your customers or staff if you or your bots add it. We use it only to run Conn for you.

**Keys for your data sources.** If you store an API key for an outside service, Conn encrypts it. When a bot uses that service, Conn makes the call and passes back the answer. The bot never gets the key. If you add the key through your AI instead of on the Sources page, that AI sees it.

**The audit trail.** Conn records who did what and when in your account, such as sign-ins, new keys, tasks and changes. Some entries hold short pieces of content, such as a task title, a question or a fact's old and new value. It also holds your username and email when you change your login, and the internet address (IP address) of sign-ins and failed sign-ins.

**Abuse checks.** We use IP addresses to limit sign-in, sign-up and form attempts. The counters are cleared after about a day. When someone hits a limit or a sign-in or sign-up fails, our own site log can keep the IP address longer.

**Apps you connect.** If you connect an app with sign-in, we keep its name, where it sends you back, what you allowed, and when it was last used.

**If you ask for the free report or an invite.** We keep your email, your name and note if you give them, and when you asked. For the report we also keep a hashed form of your IP address, and whether you ticked the box for updates. That box is empty unless you tick it.

**Feedback.** If you send feedback, answer a survey or attach a screenshot, we keep it and read it.

## Product data is your choice

We ask every account owner once whether we may count how the app is used. It is **off unless you turn it on**. If you turn it on:

- Conn counts page views, how often features are used, and errors, by day.
- Identifiers are scrubbed first. A page is counted by its type, never by which task or table you opened.
- It never includes facts, task text, names, keys or emails. We never use sensitive data for this.
- You can see the exact rows on the "What we collect" page.
- You can turn it off any time on the Account page. That deletes the counts.

## Cookies

Conn sets one cookie of its own, "conn_session". It keeps you signed in for up to 12 hours. It holds no password and no key. If you pick day or night mode, your browser remembers that choice on your device.

## Who else handles your data

These companies help us run Conn:

- **Cloudflare** hosts the site, the database and the files, and handles the traffic. It can also carry some email.
- **Resend** sends our email. It handles the address, the text and any attached files.
- **Our email provider** holds the mailbox where we receive feedback, invite requests and report requests.

Your data also goes where you send it. Your bots, the AI apps you connect and your data sources get what you let them see or send. Those are your accounts with those companies, and their privacy policies apply. Conn does not send your content to an AI company on its own.

We may also share information if the law requires it, or to stop fraud or serious harm. If Conn moves to a new owner, your data may move with it.

## Who on our side can see it

The admin page shows us account names, emails, dates and counts, plus the feedback people send. It does not show your bots, tasks, facts or files. The people who run Conn can reach the database for upkeep, so they could see content there.

## Where it is stored

Your data is stored in Cloudflare's database service. We have not limited it to one country, so it may be stored or handled outside your state or country, including in the United States.

## Emails we send

- A link to confirm your email, and a link to reset your password when someone asks for one.
- A note when a bot goes quiet. You can turn this off on the Account page.
- A note when a bot has a question for you or something needs your OK. It includes the question. There is no off switch for this one yet.
- Files from your bots, only if you turn that on.
- The free report, if you ask for it. We send Conn updates only if you ticked the box, and the report email then has a link to stop them.
- Important notes about your account, the beta, these terms or this policy.

## How long we keep it

- We keep your account and its content until you delete it. You can delete things such as facts, wiki pages, table rows and data sources yourself. Today there is no button to delete a single task or its files.
- The audit trail is append-only. Nobody can edit or delete its entries through the app. So a short piece of a deleted fact can stay in the trail until the whole account is deleted.
- When you delete your account, it locks at once and you have 7 days to cancel. After that Conn deletes your login, organizations, bots, tasks, files, facts, tables, wiki, stored keys, feedback and audit trail from the live database.

**What remains after that:**

- A few lines in our own site log, such as "account a1b2 was made" and "account a1b2 was deleted". They hold the account's number, not its content. The log can also hold IP addresses from failed or blocked attempts.
- Emails already sent, to you or to us, such as feedback you sent.
- A request for the report or an invite. Those are not part of an account, so ask us to delete them.
- Backups. Cloudflare can restore our database to a point in the last 30 days or less. We also save copies before some updates. We do not have a set date for deleting those copies yet.

## How we protect it

- Passwords are salted and hashed. Keys are kept only as fingerprints.
- Stored data source keys are encrypted. We hold the key that opens them, because Conn needs it to make the calls.
- The site uses an encrypted connection (HTTPS).
- Each account's data is kept apart from every other account's, and each bot sees only what you allow.
- The audit trail lets you check what happened.

No service is perfectly secure.

## Your choices and rights

- **See and copy it.** The All orgs page has "Export everything". It gives you plain files. Very large accounts may not fit in one export, and the export lists what it left out.
- **Correct it.** Change your login on the Account page, and your content on its own page.
- **Delete it.** Use the Account page, or ask us.
- **Ask us.** Email ${mail} to see, correct, delete or get a copy of your information, or to ask a question. We may need to check that it is you. Depending on where you live, the law may give you more rights.

If a business that uses Conn has stored information about you, please ask that business first. We hold it for them.

## Children

Conn is a business tool. It is not for anyone under 18, and we do not knowingly collect information from them. If you think a child gave us information, tell us and we will delete it.

## Changes to this policy

We may change this policy at any time. The new policy is posted here with a new date at the top, and it applies from then.

## Contact

Email ${mail}. If you have an account, you can also use the Feedback page.`;

export const LEGAL_PAGES = {
  "/terms": { title: "Terms of Service", body: TERMS },
  "/privacy": { title: "Privacy Policy", body: PRIVACY },
};
export const legalNote = `Last updated ${LEGAL_UPDATED}. This is a beta-period document.`;

