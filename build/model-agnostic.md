# Staying model agnostic

- **Conn owns what lasts:** the Business Profile, playbooks, tasks, approvals and results.
- **Playbooks describe the job, not the bot.** They say what "done" looks like and never name an AI model.
- **Bots connect through a standard door (MCP).** Anything that can use MCP can pick up work.
- **Each bot type gets a small adapter.** It covers only what differs, mainly how to wake that bot. Changing bots means changing the adapter.
- **Swaps must pass a tryout.** Each playbook has sample jobs with known good results. A new bot or model must pass them before it gets real work.

**What does not move automatically:** app logins, connected tools and anything the bot remembers on its own. Keep important knowledge in Conn, and expect to reconnect apps after a swap.

Version 1 supports Grok Bot and a fake test bot. If both run the same playbook, the design is not tied to Grok.
