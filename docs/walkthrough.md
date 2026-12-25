# Conn walkthrough

Six short steps. The same guide is in the app at `/guide`. Replace `https://your-conn` with your Conn address: `https://conningtower.app` on hosted, `http://127.0.0.1:8787` on self-host.

## First steps: change it once

A new account starts on the **First steps** page (`/start`). The board links to it until its four steps are done.

1. Enter your hours and prices.
2. Make one bot and paste its connect prompt into the bot's chat. The ticked box puts it in a group named Basics that holds those two facts.
3. Change your hours or a price, once.
4. Ask the bot: "Check in with Conn now, then tell me our hours and prices." The page then shows when Conn sent that bot the new value. It shows what Conn sent, not what the bot said, so compare the answer yourself.

## 1. Your master key

Your master key is the commander key. Whoever holds it can make bots, give them work and read results. It can approve facts and business rows your bots suggest. It cannot approve held results: only you can.

- The first time, sign in with your setup key. Conn then shows the welcome screen: "Here's your master API key". Click **Show my master key**. Conn makes it and shows it once. Copy it.
- Your setup key stops working the moment the master key exists.
- Give the master key to the one AI you put in charge, for example Claude or ChatGPT, or a lead Grok Bot. Never give it to a worker bot.
- Think someone saw it? On the **Keys** page, click **Generate a new one**. The old key stops working at once, and every other signed-in screen is signed out.
- Lost it? Self-host: `npm run setup -- --force` makes a new setup key, which clears the master key. Hosted: the operator puts a new value in the `CONN_COMMANDER_KEY` secret, which does the same.

## 2. Make a bot key

One key per bot. On the **Keys** page, give the bot a name, its instructions, how often it checks for work (every 5 minutes unless you pick 1, 15 or 30 minutes or 1 hour), and its groups. A group is a role, like Front desk or Bookkeeping, and holds the facts that role needs. Make groups on the **Groups** page.

- Conn shows a one-time connect code. It works once and dies in 30 minutes.
- The bot trades the code for its own bridge key. Only the bot ever sees that key. Conn keeps a fingerprint.
- Change a bot's instructions, groups or check-in time any time. It applies on the bot's next request. No new key needed.

## 3. Connect a bot

The connect page gives you a prompt to paste to the bot. Or set it up yourself.

Over MCP, after it enrolls, with its own bridge key:

```json
{
  "mcpServers": {
    "conn": {
      "type": "http",
      "url": "https://your-conn/mcp",
      "headers": { "Authorization": "Bearer YOUR_BRIDGE_KEY" }
    }
  }
}
```

Over plain HTTP:

```
# 1. Trade the one-time code for a bridge key (works once, 30 minutes)
curl -s -X POST https://your-conn/enroll -H "content-type: application/json" -d '{"code":"ABCDE-FGHJK"}'
# 2. Keep the bridge_key it returned in CONN_BRIDGE_KEY, then work
curl -s -X POST https://your-conn/check-in -H "Authorization: Bearer $CONN_BRIDGE_KEY"
curl -s -X POST https://your-conn/tasks/claim -H "Authorization: Bearer $CONN_BRIDGE_KEY"
```

The bot then loops: check in, claim its next task, post progress, report the result with proof.

## 4. Give a task

Ask your commander AI in plain words, for example: "Give quote-bot a task: follow up on the Smith quote, urgent." It calls `conn_assign_task`.

Or over HTTP, with your master key in `CONN_MASTER_KEY`:

```
curl -s -X POST https://your-conn/tasks -H "Authorization: Bearer $CONN_MASTER_KEY" \
  -H "content-type: application/json" -d '{"to":"quote-bot","title":"Follow up on the Smith quote","priority":"urgent"}'
```

The task waits in that bot's queue. Only that bot can see it or claim it.

## 5. Keep them in line

Many bots, one set of rules. Conn holds each bot to them, and the board shows you where to look.

- **Proof or review.** A result without proof is never marked done. It waits for your review. So does work done while facts changed.
- **Groups decide what a bot sees.** Put a bot in one or more groups and it sees every fact they hold, and nothing else. Take it out of a group, or take a fact out of a group, and it loses that fact on its next request. A group with bots in it is not deleted unless you say so. Your AI can manage groups over MCP: `conn_groups_list`, `conn_group_create`, `conn_group_update`, `conn_group_delete`, `conn_bot_set_groups`.
- **Your facts.** Add or edit a fact, such as your hours or prices, on the **Business info** page (`/database`), signed in with your username and password. Change it once, and each bot whose groups hold it gets the new value the next time it reads its facts from Conn.
- **Suggested facts.** A bot can suggest a fact. No bot uses it until you approve it on the **Database** page, signed in with your username and password, or at your machine (`npm run owner -- approve <id>`). Your CEO bot can approve it too. A bot's own key can never approve.
- **Silent-bot flags.** Each bot checks in on its own schedule. Miss about 3 check-ins (never less than 15 minutes) and it is flagged silent. Its tasks go back to the queue. Its gear turns red.
- **Own lane only.** A bot sees only its own tasks and its groups' facts. Asking for another fact is refused and shows in the ship's log.
- **Revoke at once.** On the Keys page, Revoke cuts a bot off on its next request. Its tasks go back to the queue.
- **Rate limits.** At most 100 tasks waiting per bot and 60 new tasks a minute, so no AI can flood a bot.

## 6. Build your board through MCP

Connect your commander AI to Conn with your master key. In Claude Code or another MCP app:

```json
{
  "mcpServers": {
    "conn": {
      "type": "http",
      "url": "https://your-conn/mcp",
      "headers": { "Authorization": "Bearer YOUR_MASTER_KEY" }
    }
  }
}
```

Then ask in plain words:

- "Show me what is on my Conn board."
- "Add a dial for results to review. Watch at 2, alarm at 5."
- "Add a scoreboard tile for tasks done today, and make it wide."
- "Rank the leaderboard by speed and show the top 3."
- "Add gears for quote-bot and books-bot only."
- "Remove the ship's log."

Your AI uses these tools (commander key only; a bridge key is refused):

| Tool | What it does |
|---|---|
| `conn_dashboard_list` | Every widget with its id and settings, plus the widget kinds and metric names |
| `conn_dashboard_add_widget` | Adds a widget: `kind`, `title`, `config`, `position` |
| `conn_dashboard_update_widget` | Changes title, settings (merged) or position |
| `conn_dashboard_remove_widget` | Removes one widget |
| `conn_dashboard_read` | The board with its live numbers |

Widget kinds:

| Kind | Shows | Settings |
|---|---|---|
| `dial` | A gauge for one metric, green, amber or red by its lines | `metric`, `max`, `warn`, `alarm`, `good` (`high` or `low`) |
| `counter` | A scoreboard tile, one big number | `metric`, `alert_at` |
| `leaderboard` | Bots ranked | `rank_by` (`tasks_done`, `success_rate`, `speed`), `limit` |
| `gear` | One gear per bot: turning when working, green when idle, red when silent, flagged when results need review | `bots` (ids) |
| `feed` | The ship's log, newest first | `limit` |

Any widget also takes `size`: `normal` or `wide`.

Metrics: `tasks_waiting`, `tasks_working`, `tasks_done`, `tasks_done_today`, `tasks_failed`, `results_to_review`, `suggested_facts`, `waiting_on_you`, `bots_total`, `bots_alive`, `bots_silent`, `bots_waiting`, `success_rate`, `proof_rate`, `fleet_alive_pct`, `avg_minutes_per_task`.

The board refreshes itself every 20 seconds. **Reset to the default board** puts the starting board back. The header button switches night and day mode; Conn remembers your choice.
