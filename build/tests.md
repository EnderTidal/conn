# Tests that define success

The AI building Conn should run these itself, using fake bots, before any real bot is connected.

- [x] A fake bot can check in, get a task and report back. *(server/test: "a fake bot can check in, get a task and report back")*
- [x] After a playbook changes, the next task uses the new version. *(server/test: "after a playbook changes, the next task uses the new version")*
- [x] Two bots asking at once never get the same task. *(server/test: "two bots asking at once never get the same task")*
- [x] A bot that goes silent is flagged, and its task is safely reassigned. *(server/test: "a bot that goes silent is flagged, and its task is safely reassigned")*
- [x] A bot with the wrong secret is refused. *(server/test: "a bot with the wrong secret is refused")*
- [ ] A risky action cannot happen without approval. *(not built: risky actions and ask_human come next)*
- [x] A result without proof is not marked done. *(server/test: "a result without proof is not marked done")*
- [ ] No customer can see another customer's data. *(hosted stage 09; self-host is one business)*
- [x] A bridge key cannot assign tasks. *(server/test: "a bridge key cannot assign tasks or use commander routes")*
- [x] A cancelled key stops working immediately. *(server/test: "a cancelled key stops working immediately")*
- [ ] No key, including a commander key, can approve a risky action. *(partial: no key accepts a held result; a commander key can approve suggested facts and table rows; risky actions not built)*
- [ ] The same task works from two different commander AIs, one of them a Grok Bot. *(partial: "the same task works from an HTTP commander and an MCP commander"; needs a real Grok Bot)*
- [ ] A non-technical owner can connect their first bot in under 10 minutes without help.
- [x] A bridge key cannot read any fact outside its scope, even if the bot asks directly. *(server/test: "a bridge key cannot read any fact outside its scope, even if the bot asks directly")*
- [x] Changing a key's scope takes effect on the bot's next request. *(server/test: "changing a key's scope takes effect on the bot's next request")*
- [x] Work done with outdated facts is flagged. *(server/test: "work done with outdated facts is flagged")*
- [x] A changed fact, such as new hours, reaches the next task. *(server/test: "a changed fact, such as new hours, reaches the next task")*
- [x] A suggested fact is not used until it is approved. *(server/test: "a suggested fact is not used until the owner approves it")*
- [ ] Every main screen works at phone width. *(partial: "the board works at phone width and shows no secrets or briefs")*
- [ ] The same playbook runs on two bot types without edits.
- [ ] A new bot or model gets no real work until it passes the sample jobs.
- [ ] A job cannot act above its current freedom level.
- [x] A signed-out person cannot see any page with business data. *("the board without a key is refused; with the key it renders every widget kind", and the worker test)*
- [ ] Raising trust or making a key requires confirming identity again.
- [ ] Disconnecting an AI or device stops it on its next request. *(bots: yes, by revoke; commander connections need sign-in)*
- [ ] 1,000 fake customers can run at once without lost or doubled tasks.
- [x] A commander bot cannot assign work in an endless loop. *(server/test: "a commander cannot assign work in an endless loop")*

## Intake

- [x] Intake questions are returned through MCP. *(server/test: "intake: questions are returned through MCP, and the interview prompt is listed")*
- [x] Intake answers are saved as suggested facts, and no bot uses them until the owner approves. *(server/test: "intake: answers are saved as suggested, and no bot sees them until the owner approves")*
- [x] A bridge key cannot read or write intake. *(server/test: "intake: a bridge key cannot read or write intake")*
- [x] The suggested setup follows the answers and starts at low trust. *(server/test: "intake: the recommended setup follows the answers and starts at low trust")*

## Later: when spending is added

- [ ] Spending stays off at every trust setting until the owner turns it on.
- [ ] Two purchases at the same moment cannot break the monthly limit.
- [ ] The same purchase request sent twice is charged once.
- [ ] The stop button blocks the very next purchase.
