# The Business Profile

One trusted home for the facts every bot needs. The owner enters or corrects a fact once, and every bot gets the new version on its next task.

**Starting fields:** legal name and business type (such as LLC), state business number (such as a UBI), hours, service area, contact details, services and prices, policies, and tone of voice.

**How facts go out:** each bridge key has a scope, set when the key is created. Conn's server checks it on every request and refuses anything outside it. A quote follow-up bot can read services and prices, but not the tax number.

**How facts stay current:**

- The bot loads fresh facts at the start of every task and does not rely on its memory.
- During long jobs, it checks again before contacting a customer or taking a risky action.
- Every update to the profile gets a new version number. The bot reports the version it used, and Conn flags work based on facts that have since changed.

**How facts come in:** bots can suggest a new or changed fact, along with where they found it. Nothing changes until the owner or their CEO bot approves it.

**Sensitivity levels**

| Level | Examples | Rule |
|---|---|---|
| Public | Hours, phone, service area | On by default for new bridge keys |
| Internal | Pricing rules, policies | Off until the owner checks the box |
| Restricted | Tax and registration numbers | Off until the owner checks the box, and the owner approves each use |
| Never stored in version 1 | Passwords, bank and card numbers | Conn refuses them |

**Search across documents (RAG) comes later.** Exact facts such as hours belong in labeled fields, where the answer is always the same. Add document search when owners need answers from long files such as handbooks or contracts.
