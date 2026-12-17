# Original Confirmed Delivery Date (Informational Only)

## Behavior

- A successful six-week confirmation on the webpage or by SMS records the confirmed **delivery date**, not the day of the response.
- The anchor is stored on the order, not on a delivery group. Subsequent date changes, group changes, imports, and reconfirmations do not replace it.
- When establishing an anchor, retained confirmations with an actual `confirmedAt` timestamp can supply an earlier evidenced date. ERP confirmation markers alone never establish an original date. There is no speculative historical backfill.
- The advisory required-by date is one calendar month later, clamped to the last day of the following month. January 31 becomes February 28, or February 29 in a leap year. December rolls into January of the next year.
- Customer copy deliberately says "30 days," as approved. The calculation deliberately uses one calendar month.
- Unknown original dates use: "Please take delivery within 30 days of your originally requested delivery date." No date or deadline is invented.
- This is **not an enforcement rule**. No new eligibility checks, maximum date, hold, blocked request, or notification suppression is added. The existing rules for final links and permissible delivery weekdays remain unchanged.

## Customer Surfaces

1. The six-week webpage confirmation modal, single and multi-order.
2. The SMS Y/YES confirmation acknowledgment, single and multi-order.
3. The 30-day and 14-day SMS, plain email, and HTML email, including shared notifications.

Known-date example:

> Please take delivery within 30 days of your originally confirmed delivery date of January 17, 2030, by February 17, 2030.

Each order in a multi-order group preserves its own original date. Distinct dates are not collapsed into a single deadline. The shared 30-day renderer does not add this copy to the 12/10-day catch-up paths.

## Order Notes and Failure Handling

The accepted response, first-confirmed-date evidence, and confirmation-note outbox record commit together in PostgreSQL. Duplicate claims create neither another note nor another confirmation ERP job. Failure to save that transaction leaves the response unrecorded, rather than falsely acknowledging success.

Example note:

> Automation: James Conte confirmed delivery for January 17, 2030. Original confirmed delivery date: January 17, 2030. Delivery required by February 17, 2030.

The durable note uses the existing `response:<confirmationId>:confirmed` source key. The periodic collector cannot overwrite it or create a second note for that response. Later genuine confirmations can add their own action note while preserving the original anchor. Existing historical notes are not rewritten.

The existing Delivery note pump and Queue order-note handler append notes, preserve existing salesperson text, deduplicate references, and require ERP readback. Queue outages do not undo the accepted response or erase the pending note. Notes do not restrict ERP edits.

## Schema and Release Prerequisites

Additive migration: `20261217170000_add_original_confirmed_delivery_date` adds three nullable columns to `orders`:

- `originalConfirmedDeliveryDate`: date-only calendar date.
- `originalDeliveryConfirmedAt`: timestamp of the evidenced customer confirmation.
- `originalDeliveryConfirmationId`: retained evidence identifier, deliberately not a cascading foreign key.

The initial implementation did not apply migrations. On December 17, the user approved release, and the two required Delivery migrations plus Queue's note-job migration were applied. No analytics migrations were applied. No new environment switches are required.

Before releasing, verify the existing operational note prerequisites are included/applied:

- Delivery's `20261109190000_add_delivery_automation_notes` migration, note copy/collector/pump code, and worker pump wiring.
- Queue's `20261109190000_add_delivery_order_note_job` migration, authenticated order-note gateway route, handler, client methods, and worker routing.
- The new original-date migration and regenerated Delivery Prisma client, followed by compatible Delivery web/worker images.

These note prerequisites were present locally but were not all part of the previous notification-only release. The approved release includes them. Do not release only the new response handler while its outbox table is absent. Do not indiscriminately deploy every pending migration: unrelated analytics migrations/work remain local and require their own approval. Release does not authorize schedule activation or live test messages.

## Focused Validation

Run from the Delivery repo:

```powershell
npm.cmd run validate:original-confirmed-delivery-date
```

The validator uses injected in-memory transactions, mocked Queue responses, and a disabled analytics database client. It performs no real database, provider, or ERP operations. Cases cover month ends/leap years, duplicates and racing channels, historical evidence, grouped orders, stale links, transactional rollback, Queue outages, copy consistency, and actual grouped date requests beyond the informational deadline.

Related local checks: SMS inbound foundation, Delivery automation notes, salesperson date-change alerts, Queue order-note append/readback validation, 30/14 rendering, Prisma validation, TypeScript and lint. These are local isolated checks, not a live ERP canary or deployment certification.
