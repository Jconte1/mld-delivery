# Event-driven SMS consent synchronization

## Behavior

- Active `sms_opt_outs` remain the first SMS gate. Recheck immediately before provider calls.
- Authenticated Twilio STOP/START webhooks create immutable `sms_consent_events`, update phone state/suppression, and create contact correction actions in one transaction.
- `OptOutType` takes precedence over body parsing. When Twilio already acknowledged START/HELP, return empty TwiML rather than a duplicate reply.
- Only error 21610 creates provider-failure suppression. Single/group callbacks must match the stored attempt recipient. The original attempt timestamp prevents a delayed failure from overriding a later START.
- Normal ERP imports/evaluation can observe an ERP opt-in conflicting with active local suppression. This creates a targeted correction, not a separate ERP scan.
- START affects SMS only; another active suppressed phone on the same contact prevents blanket re-enablement.
- Consent ordering is serialized per phone locally and per contact in the queue. STOP wins equal timestamps.
- Recovery checks up to 25 due correction actions per worker pass, not contacts or historical Twilio records. It polls existing queue jobs and uses bounded retry/backoff for failed corrections.
- Stable action identity allows an enqueue timeout to reuse the queue operation rather than blindly creating a duplicate. A new confirmed ERP mismatch can create another action after a prior correction completes.
- Queue success alone is insufficient: the business result and exact read-back SMS attribute must match the intended value. Failures and superseded actions appear in the daily recap.
- Contact writebacks always enqueue live requests without a `dryRun` field. The obsolete `DELIVERY_CONTACT_OPT_IN_WRITEBACK_DRY_RUN` env variable is ignored and can be deleted. Explicit legacy `dryRun: true` requests are rejected before enqueue; legacy false is discarded. Historical dry-run results remain classified for old actions. Interval worker `--dry-run` behavior is unchanged.

## Deployment order

1. Review/apply queue migration `20261130120000_add_contact_sms_consent_states` and rebuild/deploy the queue gateway and its ERP worker. Keep existing unrelated pending migrations under separate review.
2. Apply delivery migration `20261130210000_add_sms_consent_sync`, generate Prisma Client, and deploy the delivery web app and notification worker together.
3. Verify Twilio's inbound/status URLs and signature validation. Verify Advanced Opt-Out settings; no new feature switches are required.
4. With separate approval, run a scoped live STOP, blocked-send, START and re-enabled-send test using an approved test contact. Check ERP attributes and daily recap.

Deploy the queue support first: the old gateway deliberately rejects SMS true and the new metadata. Do not enable the new delivery producer against an old queue consumer.

No historical opt-out import or recurring generic ERP consent scan is included. Order Complete remains deferred; its shared SMS sending path is protected if enabled later.

## Mocked validation

- Delivery: `npm.cmd run validate:sms-consent-sync` and `npm.cmd run validate:sms-consent-provider-hooks`.
- Queue: `npm.cmd --prefix worker run validate:sms-consent-sync` and `npm.cmd --prefix worker run validate:delivery-contact-opt-in-writeback`.
- Existing inbound SMS, dispatcher, worker and daily recap validation commands remain applicable.

No live sends or ERP calls are needed for these tests. Live verification requires separate approval after both migrations and runtimes have been deployed.
