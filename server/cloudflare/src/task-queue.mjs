// TaskQueue: a Durable Object that hands out tasks for one business, one claim at a time.
// There is one instance per business (idFromName(tenant)); single-tenant uses "default".
//
// Why both this and the single claim statement: the statement alone is already atomic in D1.
// The queue adds a second guard that does not depend on D1's write order, and it is the one
// place that will hold per-business hand-out rules later (fair share between bots, limits).
import { DurableObject } from "cloudflare:workers";
import { claimRow } from "./store-d1.mjs";

export class TaskQueue extends DurableObject {
  #chain = Promise.resolve();

  // Called over RPC from the store. Claims run strictly in arrival order.
  claim(org, botId, claimId, now, profileVersion) {
    const next = this.#chain.then(() => claimRow(this.env.DB, org, botId, claimId, now, profileVersion));
    this.#chain = next.catch(() => {});
    return next;
  }
}
