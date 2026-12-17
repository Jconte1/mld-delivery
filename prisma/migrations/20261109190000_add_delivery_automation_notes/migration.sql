CREATE TABLE "delivery_automation_notes" (
  "id" TEXT PRIMARY KEY, "sourceKey" VARCHAR(256) NOT NULL, "orderType" VARCHAR(16) NOT NULL,
  "orderNumber" VARCHAR(64) NOT NULL, "interval" VARCHAR(32) NOT NULL, "action" VARCHAR(64) NOT NULL,
  "note" TEXT NOT NULL, "dependencyJobId" VARCHAR(128), "dependencyKind" VARCHAR(32),
  "status" VARCHAR(32) NOT NULL DEFAULT 'PENDING', "jobId" VARCHAR(128), "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "verifiedAt" TIMESTAMP(3), "lastError" TEXT,
  "occurredAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "delivery_automation_notes_sourceKey_key" ON "delivery_automation_notes"("sourceKey");
CREATE INDEX "delivery_automation_notes_status_nextAttemptAt_idx" ON "delivery_automation_notes"("status","nextAttemptAt");
CREATE INDEX "delivery_automation_notes_orderType_orderNumber_idx" ON "delivery_automation_notes"("orderType","orderNumber");
CREATE TABLE "delivery_automation_note_cursors" (
  "source" VARCHAR(128) PRIMARY KEY, "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "since" TIMESTAMP(3) NOT NULL, "lastId" TEXT NOT NULL DEFAULT '', "updatedAt" TIMESTAMP(3) NOT NULL
);
