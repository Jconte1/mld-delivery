import "./validation-network-guard.cjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import { DeliveryItemsForThisDelivery } from "../app/delivery/components/DeliveryItemsForThisDelivery";
import { classifyOrderLineReadiness } from "../lib/delivery-readiness/orderLineReadiness";

async function main() {
  const inputs = [
    { eta: null, allocations: [] },
    { eta: "2027-04-01", allocations: [] },
    { eta: "2027-01-01", allocations: [] },
    { eta: null, allocations: [{ allocated: true, completed: false, qty: 1 }] },
    { eta: null, allocations: [{ allocated: true, completed: false, qty: 2 }] },
    { eta: null, allocations: [], openQty: 0 },
  ];
  const lines = inputs.map((input, index) => classifyOrderLineReadiness({ id: `line-${index}`, lineNbr: index + 1,
    inventoryId: `PRODUCT-${index}`, lineDescription: `Product ${index}`, itemType: "F", itemClass: null,
    requestedOn: "2027-02-01", orderQty: 2, openQty: 2, ...input }, "2027-02-01"));
  assert.deepEqual(lines.map(l => l.readinessStatus), ["eta_pending", "backordered", "expected_on_time", "partially_allocated", "ready", "complete"]);
  for (const issues of [true, false]) {
    const html = renderToStaticMarkup(<DeliveryItemsForThisDelivery lines={lines} includedLineCount={lines.length}
      hasActionableIssues={issues} availabilityLastUpdatedLabel="Dec 15, 2026" />);
    assert.deepEqual([...html.matchAll(/<th\b[^>]*>([^<]*)<\/th>/g)].map(m => m[1]), ["Line", "Item", "Qty", "Open"]);
    assert.equal((html.match(/<td\b/g) ?? []).length, lines.length * 4);
    for (const excluded of ["ETA", "2027-04-01", "2027-01-01", "Expected on time", "Backordered", "Partially ready", "Complete", "Ready", "items need review", "items look ready"])
      assert.ok(!html.includes(excluded), `Customer table unexpectedly contains ${excluded}`);
    assert.ok(html.includes("PRODUCT-0") && html.includes("Product 0"));
    assert.ok(html.includes("Product information last updated:") && html.includes("Dec 15, 2026"));
    assert.ok(html.includes("6 included lines."));
  }
  for (const route of ["confirm", "details", "group"]) {
    const source = await readFile(`app/${route}/[token]/page.tsx`, "utf8");
    assert.ok(source.includes("<DeliveryItemsForThisDelivery"), `${route} must share the no-ETA/status table`);
  }
  console.log("PASS: customer confirmation/details/group/example tables omit all ETA dates, status columns/badges and status summaries; item/quantity information and date-only update labels remain. Backend classifications unchanged. No network/provider/ERP calls.");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
