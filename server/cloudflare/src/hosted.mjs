// The hosted layer: what sits in front of the core on a public host. No Conn rule lives here.
//
// 1. One Worker, one D1, many accounts (migration 0008, site.mjs). tenantFor() stays "default":
//    accounts live in the database, not in separate Workers. The account of a request comes from
//    its key or its signed session cookie (web.mjs, createSiteWeb).
// 2. Sign-in before business data. Signed out, a visitor sees the landing page, sign-in and the
//    invite-only sign-up. Signed in, the owner pages are the same as self-host: ../../src/web.mjs.
import { createSiteWeb } from "../../src/web.mjs";

export const tenantFor = (_request) => "default";

// site: every account (site.mjs). store: the base store. api: the HTTP door (bridge routes and MCP).
export const createHosted = ({ site, store, api, now, canEmail, copy }) => createSiteWeb({ site, store, api, now, canEmail, copy });
