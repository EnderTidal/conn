# Version 1

## How it works

1. You assign a task from the dashboard or through your commander AI.
2. Conn wakes the right bot by calling its webhook (a private web address that starts the bot).
3. The bot connects with its bridge key and gets its task, current instructions and the facts it is allowed to see.
4. The bot does the work and reports back with proof.
5. Conn checks the result, then marks it done or asks you to review it.

Each bot needs one standing instruction: *"When you wake up, check in, get your task and its playbook, follow it, and report back."*

## What lives in Conn

- **Business Profile:** the approved facts about the business
- **Playbooks:** how each type of job gets done, with version history
- **Bot roles:** what each bot does and is not allowed to do
- **Tasks:** what is waiting, in progress, stuck or done
- **Results:** what came back, with proof and the playbook version used
- **Approvals:** risky actions waiting for a human yes

## What we build

**Tools for the bots**

| Tool | What it does |
|---|---|
| `check_in` | Proves which bot it is and loads its current instructions and allowed facts |
| `get_next_task` | Hands over one task, its playbook and the latest allowed facts |
| `report_result` | Sends back the result and proof |
| `ask_human` | Asks a question or requests approval |
| `suggest_fact` | Proposes a change to the Business Profile |

**Tools for the commander**

| Tool | What it does |
|---|---|
| `list_bots` | Shows every bot and its last check-in |
| `assign_task` | Gives a bot a job |
| `fleet_status` | Shows what is running, stuck or waiting on you |

**Dashboard: a website that works on phones and computers**

Main screen:

- Bots and their last check-in
- Tasks by status
- "Needs your OK" list, including suggested facts

Second screen: the Business Profile.

Third screen: create and edit bridge keys.

**Not in version 1:** spending money, phone app, document search (RAG), playbook editor, public sign-up, staff logins, analytics, and support for non-Grok bots.
