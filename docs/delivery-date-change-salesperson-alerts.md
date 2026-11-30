# Customer date-change salesperson alerts

Accepted later dates from single-order webpages, SMS, and combined-order
responses create `DELIVERY_DATE_CHANGE_REQUESTED` internal events in the same
database transaction as the response. Confirmations, invalid dates, and an SMS
"N" without a replacement date create no alert. Existing fresh-state, token,
membership, date-validation and ERP writeback paths remain in place.

The internal event's existing unique key (delivery group, original delivery
date, purpose) deduplicates the one accepted bump in a confirmation cycle.
Later delivery groups/dates can create a new alert. Pending events survive
process restarts; this feature does not backfill historical date changes.

The delivery notification worker processes pending bump events before its
interval tick. It uses the order's current local salesperson assignment and
active `salesperson_contacts` email. There is one tracked email per affected
order, including combined customer requests. Different salespeople receive
their own orders; the same salesperson can receive multiple per-order alerts.
No new environment switch, Vercel Cron route, or mld-queue job type is needed.

Dispatch is independent of the interval time gate. The worker must be running;
long-running interval work can delay the next pass. Dry runs never dispatch.
Scoped worker commands can only dispatch bump alerts for that exact order.
Missing recipients remain pending and appear in the daily recap; correcting an
active salesperson email allows a later pass to send. Ordering by updatedAt
rotates unresolved recipients so a batch of missing emails cannot starve newer
alerts.

The email records original/requested dates, contact, customer/job, order group,
address, source, and Denver response time. It says "requested," not "changed."
When available the original requested-date queue job is checked before send.
Only a real successful write with verified line-date readback is labelled
verified. Failed, dry-run, pending, or unavailable results are not described as
success. A failed ERP update does not suppress the salesperson alert.

The existing internal dispatcher atomically claims each event and accepts only
Graph HTTP 202 as submission evidence (not inbox delivery). Rejected sends and
uncertain outcomes are not automatically resent. Use the existing explicit
internal-notification recovery procedure for a proven rejection. Reconcile
uncertain provider outcomes before retrying. Neither email failure nor email
recovery replays customer sends or ERP writes.

## Validation and rollout

- `npm.cmd run validate:delivery-date-change-notifications`: isolated fixtures;
  no live provider calls, ERP calls, or database writes.
- Also validate SMS inbound, internal dispatch, operations recap, and the worker.
- Additive migration: `20261130180000_add_delivery_date_change_notifications`.
- Regenerate Prisma Client and deploy the delivery app plus notification worker
  after migration. Review other pending migrations before any migrate-deploy
  command; deployment of those unrelated changes is not part of this feature.
- No queue-worker or queue-gateway deployment is required for this change.
- First live proof should use an approved scoped order and real response. Check
  the internal event, Graph acceptance evidence, ERP result, and daily recap.
