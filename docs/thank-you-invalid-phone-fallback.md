# Thank You invalid-number recovery

Twilio's definitive HTTP 400 / code 21211 response permits one email fallback for
the same Thank You event. Timeouts, uncertain outcomes and responses carrying a
provider message ID do not authorize this recovery.

The invalid SMS is retained as a failed attempt. A durable `twilio_invalid_number`
signal suppresses the exact number and sets SMS eligibility false for matching
stored contacts. Its reason is `invalid_phone_number`, distinct from customer STOP
consent. The existing outbox and locked Queue processor write only
`Contact.AttributeCONTEXT=Opt-out`, verify ERP readback, and refuse delayed work
when the contact no longer has the failed number. Email and voice consent are
unchanged. Queue accepts a canonical non-E164 identity only for this opt-out
source, so a short rejected number is not replaced with a fabricated number.

The fallback rechecks current stored email consent and active email suppressions,
requires a valid email address, and creates a separate email attempt under the
original event claim. Email acceptance permits the existing THANKYOU writeback.
Unknown email transmission or acceptance-persistence failure retains an in-flight
attempt for reconciliation. A failed writeback never authorizes another message.

No new environment variables, migrations, ERP polling or schedules are required.
Existing failed orders are not manually replayed by this release. The standard
daily report and its existing retry rules remain authoritative.

Focused validation:

- `tsx scripts/validate-thank-you-invalid-phone.ts`
- `tsx scripts/validate-thank-you-safety.ts`
- `tsx scripts/validate-sms-consent-sync.ts`
- Queue worker: `npm run validate:sms-consent-sync`
- Queue worker: `npm run validate:delivery-contact-opt-in-writeback`
