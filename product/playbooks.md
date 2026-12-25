# Playbooks

Playbooks are where much of the value is. Every playbook uses the same format from day one, so a marketplace is possible later without starting over:

1. **Goal:** the result the owner wants
2. **Trigger:** what starts the job
3. **Facts needed:** which parts of the Business Profile it uses
4. **Apps needed:** described by type, such as "text messaging," not by brand
5. **Steps:** plain instructions that work for any AI
6. **Limits:** what it must never do, and what needs an OK
7. **Proof:** what shows the job is done
8. **Sample jobs:** tests a bot must pass first
9. **Scorecard:** the number it should improve, such as quotes won

**Marketplace rule:** a playbook from someone else is a stranger's instructions running inside a business. Each one needs a review, must list the access it wants, and starts at the lowest freedom level.

## Connected apps

- Use existing connections (MCP servers and APIs) before building new ones.
- Add an app only when a playbook needs it.
- Conn should hold the logins for risky actions, so limits and approvals apply no matter which bot is working.
- The owner can disconnect any app in one tap.

## Keep jobs separate

- Each job gets its own folder. A bot opens only the one it needs.
- Shared facts stay in the Business Profile. A playbook points to a fact by name and never copies it.
