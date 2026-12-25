# Hosting

**Self-host comes first.** Conn runs on your own computer with one command ([server/README.md](../server/README.md)). The plan below is for the hosted version.

**Cloudflare runs the hosted version:** the MCP server, dashboard, database and the task queue. One account, one bill, no server to maintain.

- **Workers:** the MCP server and dashboard
- **D1 (database):** profiles, playbooks, tasks and results
- **Durable Objects:** hands out tasks one at a time, so two bots never get the same one
- **Scheduled jobs:** spot silent bots

**Hostinger:** optional, for the domain and email. A Hostinger server also works, but then Conn's owner handles security updates and outages.

**Room to grow (estimate):** 100 businesses, each with 5 bots doing 20 tasks a day at 6 calls per task, is about 1.8 million requests a month. The $5 plan includes 10 million. Extra requests cost $0.30 per million.

**Avoiding lock-in:** keep the core rules in plain code, separate from anything specific to Cloudflare.
