CREATE TABLE "sms_consent_events" (
  "id" TEXT NOT NULL, "eventKey" VARCHAR(256) NOT NULL, "phone" VARCHAR(32) NOT NULL,
  "optedIn" BOOLEAN NOT NULL, "source" VARCHAR(64) NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL, "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "sms_consent_events_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "sms_consent_events_eventKey_key" ON "sms_consent_events"("eventKey");
CREATE INDEX "sms_consent_events_phone_occurredAt_idx" ON "sms_consent_events"("phone", "occurredAt");
CREATE TABLE "sms_consent_states" (
  "phone" VARCHAR(32) NOT NULL, "currentEventId" TEXT NOT NULL, "optedIn" BOOLEAN NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "sms_consent_states_pkey" PRIMARY KEY ("phone")
);
ALTER TABLE "contact_opt_in_writeback_actions"
  ADD COLUMN "smsConsentEventId" TEXT,
  ADD COLUMN "smsPhone" VARCHAR(32),
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "enqueueGeneration" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "leaseExpiresAt" TIMESTAMP(3);
CREATE INDEX "contact_opt_in_writeback_actions_smsConsentEventId_status_n_idx"
  ON "contact_opt_in_writeback_actions"("smsConsentEventId", "status", "nextAttemptAt");
