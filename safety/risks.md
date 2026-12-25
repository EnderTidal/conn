# Known limits and risks

| Risk | Plan |
|---|---|
| No official API found for full outside control of Grok Bots | Use webhooks to wake bots and MCP for everything else |
| Bots may drift from the playbook | Log the version used, require proof and check results |
| No official way found to stop a bot mid-task from outside | Stop handing out tasks, and put approvals between steps |
| Bots on one account share MCP connections, so one bot might use another's bridge key | Test this first with two real bots. If keys can't be kept apart, treat the account as one shared scope or use separate accounts |
| If a Grok Bot is commander, other bots on its account may be able to use its commander key | Treat bots on one account as sharing trust, keep approvals human-only, and cap tasks per hour. For strict separation, run the commander on a separate account or a different AI |
| Bots on one account may share files, so a fact given to one could reach another | Send as little as possible, and require approval for restricted facts |
| A bot may pick up a wrong or planted fact from a website or email | Record the source and require owner approval |
| Webhook data may not reach the bot (one user report) | Use the webhook only as a doorbell and keep tasks in Conn |
| Grok Bot is in beta and may change | Keep Grok-specific code separate |
| Grok Bot already has a "chief of staff" bot that manages others | Test it first and confirm Conn does something it can't |

For the riskiest actions, such as sending or spending, Conn should hold the login and perform the action itself. Then a bot cannot skip the approval.
