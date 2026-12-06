# Download ticket service

This module signs and verifies short-lived download tickets for a Fastify
gateway. It is standalone: register `plugin.js` to expose routes, or use
`DownloadTicketService` directly.

```js
const fastify = require('fastify')()

fastify.register(require('./lib/download-ticket/plugin'), {
  stateDir: '/var/lib/download-gateway',
  secret: process.env.DOWNLOAD_TICKET_SECRET
})
```

The plugin adds:

- `POST /downloads/tickets` with `{ orderId, phone, expiresAt }`
- `GET /downloads/tickets/:ticket`
- `POST /downloads/tickets/verify` with `{ ticket }`

`stateDir` must point at storage shared by every gateway instance (a mounted
volume or the same local directory). The signing keys, ticket ledger, and
per-order leases all live there.

## Guarantees

- Tickets are HMAC-SHA256 signed over a stable representation of the order,
  phone, expiry, and key id. No random nonce is added, so the same order input
  yields the same ticket on every instance.
- The keyring is written atomically. On startup a truncated primary file falls
  back to the previous complete keyring; a corrupt key is quarantined.
- Rotation leaves the previous key usable for a configurable grace window.
  Verification accepts either key while the window is open, then retires the
  old key.
- `issueOnce()` takes a per-order file lease. Only the lease holder signs. A
  failed lease is retried, and an expired lease is atomically taken over.
- `tickets.ndjson` accepts old plaintext and signed lines. Invalid lines are
  skipped one at a time. A partial trailing line is terminated before the next
  append so it cannot swallow a later record.
- The HTTP routes only return display-safe fields. Phone numbers are masked and
  the exact deadline is reduced to a calendar date.
