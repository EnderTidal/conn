# Trust and spending

## The trust ladder

**Each job earns its freedom, one level at a time:**

1. **Watch:** the bot points out what needs doing.
2. **Draft:** the bot prepares the work and the owner sends it.
3. **Ask:** the bot does the work after the owner says OK.
4. **Auto:** the bot does the work and reports exceptions.

A job moves up after a set number of clean runs and drops back after a serious mistake. The owner can change the level anytime. Some actions, such as large payments, always need an OK.

**Default trust setting for the whole account.** The owner can override it for any job.

| Setting | What bots may do by default |
|---|---|
| Low (starting point) | Watch and draft |
| Medium | Act after an OK |
| High | Act alone on routine work |

Moving up is always the owner's choice. Conn can suggest it but never does it by itself.

## Spending is a separate switch

High trust never turns spending on. Version 1 has no spending at all. When it is added, it starts at $0 and the owner sets:

1. **Ask every time,** or allow purchases under a set amount
2. **A monthly total** that stops all spending when reached
3. **Approved places to spend,** such as one ad account
4. **A stop button** that freezes spending at once

Conn's limits only cover purchases that go through Conn. A bot with a saved card in its own browser can go around them. Owners should also use a separate low-limit card and set limits inside the ad account itself. Conn never holds customer money.
