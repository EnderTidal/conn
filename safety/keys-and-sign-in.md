# Keys and sign-in

*This is the early plan. Today sign-in is a username and password, or a key, and a commander key can approve suggested facts and table rows. How it works now: [ARCHITECTURE.md](../ARCHITECTURE.md).*

## Signing in

There are three doors, and each opens only what it should:

| Who | How they get in | What they can do |
|---|---|---|
| Owner | Google or an emailed code on the dashboard | Everything, including approvals |
| Commander AI | "Connect" button, then the owner signs in and approves. A commander key also works | Assign and check work, never approve |
| Bot | Bridge key | Its own tasks and allowed facts |

**Plan:** use WorkOS AuthKit for people and commander AIs. It is free up to 1 million users and has a Cloudflare example. Conn issues its own bridge keys.

- No passwords, so Conn has none to lose.
- Conn stores only a fingerprint (hash) of each key and shows the key once.
- Sensitive steps, such as raising trust or making keys, ask the owner to confirm it's them again.
- The owner can see every connected device, AI and bot, and disconnect any of them.
- Using our own web address on the WorkOS sign-in page costs $99 a month, so skip it at first.
- Version 1 has one owner login per business. Staff logins come later.

## Keys

| Key | Can do | Cannot do |
|---|---|---|
| Commander | Assign tasks, list bots, see fleet status | Approve risky actions |
| Bridge (one per bot) | Load its instructions and allowed facts, get its own tasks, report, ask for help | Assign tasks, see other bots' work, or read facts outside its scope |

Only a person signed in to the dashboard can approve risky actions. Every key can be cancelled instantly, has usage limits and leaves a record of what it did.

### Creating a bridge key

The owner creates one bridge key for each bot and chooses:

1. **Which bot it is:** name and role
2. **Its instructions:** the playbooks it follows
3. **What it can know:** checkboxes for each part of the Business Profile

The key points to these settings. It does not contain them. The owner can change a bot's instructions or access at any time without making a new key.

## Who can be the commander

The customer gives a commander key to whichever AI they want in charge:

- Claude, ChatGPT, Cursor or another AI that can connect to Conn
- One of their own Grok Bots, acting as the lead bot

Conn works the same way in each case. The commander can be swapped without changing the playbooks, tasks or history.
