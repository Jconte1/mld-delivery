# Early Delivery Eligibility - December 28, 2026

Local implementation only. No deployment, live ERP requests, production database
changes, scheduler changes, retries or notification sends were performed.

## Initial Discovery

Delivery's direct client and the Queue delivery client now restrict interval
discovery to Open, Awaiting Payment, Back Order, On Hold but Approved, and Shipping.
Older request payloads cannot expand this list to completed/cancelled statuses.
An empty or disallowed-only status selection makes no ERP request.

Both initial queries prefilter SalesOrder.Date against the December 21, 2026
launch cutoff and include Date in the small discovery response. This is the ERP
Turn In Date, not requested delivery date, created time or last modification time.
The server's instant comparison uses midnight at +14:00 as a conservative lower
bound. Delivery then checks the returned ERP calendar date exactly, preserving
the established rule across offsets without excluding an eligible cutoff-day
order. An adjacent earlier calendar date admitted by this conservative server
bound is excluded from discovery before any full-order/contact fetch.

The Queue cutoff constant mirrors Delivery's notificationLaunchEligibility.ts;
change or retire both together. No new environment setting or API payload is
required. Existing status, order-type, Ship Via and requested-date predicates
remain in the query.

## Early Import Guards

After scope and identity checks, known-ineligible discovery status or exposed
old/missing/invalid Date excludes the order before full-order reads. Duplicate
line rows count once per excluded order. Explicit lookup inclusion cannot
reintroduce a known excluded identity.

Legacy discovery responses without a Date property require a full read to verify
the date, not an assumption. Explicit single-order imports also require a full
read. Every matching full order is rechecked for active status and launch date
before item-contract validation, contact validation/lookups or operational
transactions. These routine exclusions do not populate import errors or mark an
order as successfully refreshed. Stale local eligibility cannot substitute for a
successful current import. Real active-order import faults remain failures.

## Validation and Release Boundary

- Delivery: validate-delivery-early-order-status.ts covers 16 scenario groups.
- Queue: validate-delivery-discovery-status.ts validates actual query construction,
  projected Date, old status overrides, canonical subsets and no-request paths.
- Existing soft-launch validation: 75 checks passed, including calendar/offset
  boundaries, interval flows and Thank You.
- Existing all-interval fresh-import fail-closed validation passed.
- Delivery and Queue TypeScript checks passed.
- No live ERP, Queue or provider calls or production database writes in validation.

Before release, perform a separately authorized read-only canary against the
actual Delivery/24.200.001/SalesOrder discovery endpoint to establish that Date is
exposed and the range predicate is accepted and honored. Mock validation is not
live endpoint proof. Do not silently remove the filter following an ERP error.

The previously built two-day-only image (cf2q) does not contain these status/date
discovery changes. Both Delivery and the delivery Queue worker need isolated
notification-only releases, excluding unfinished analytics. No schema migration
is needed. Today's failed 180-day scheduler record remains unchanged; replay is
not authorized by these code changes.
