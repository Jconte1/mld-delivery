-- Informational first-confirmation evidence only; no historical dates are inferred or backfilled.
ALTER TABLE "orders"
  ADD COLUMN "originalConfirmedDeliveryDate" DATE,
  ADD COLUMN "originalDeliveryConfirmedAt" TIMESTAMP(3),
  ADD COLUMN "originalDeliveryConfirmationId" TEXT;
