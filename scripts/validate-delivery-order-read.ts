import assert from "node:assert/strict";
import { AcumaticaClient, AcumaticaApiError } from "../lib/acumatica/client/acumaticaClient";
import { normalizeSalesOrderItemType, salesOrderDetailContractError } from "../lib/erp/salesOrderImportContract";

async function main() {
  globalThis.fetch = async () => { throw Error("External HTTP forbidden during validation"); };
  const v = (value: unknown) => ({ value });
  for (const [input, expected] of [["Finished Good", "F"], [" f ", "F"], ["non-stock item", "N"], ["N", "N"], ["Labor", "L"], ["L", "L"]]) {
    assert.equal(normalizeSalesOrderItemType(v(input)), expected);
  }
  for (const raw of [null, undefined, "", "Service", "UNRECOGNIZED"]) {
    assert.equal(normalizeSalesOrderItemType(v(raw)), null);
    assert(salesOrderDetailContractError({ Details: [{ LineNbr: v(1), ItemType: v(raw) }] }));
  }
  assert(salesOrderDetailContractError({}));
  assert.equal(salesOrderDetailContractError({ Details: [] }), null);
  assert.equal(salesOrderDetailContractError({ Details: [{ ItemType: v("Finished Good"), ItemClass: {} }] }), null);
  const requested: string[] = [];
  const client: InstanceType<typeof AcumaticaClient> = Object.create(AcumaticaClient.prototype);
  const row = { OrderType: v("SO"), OrderNbr: v("TEST"), Details: [] };
  Object.assign(client, { deliveryEndpointVersion: "24.200.001", request: async (url: string) => { requested.push(url); return row; } });
  assert.deepEqual(await client.fetchDeliverySalesOrderByOrderNumber("TEST", "SO"), [row]);
  const typed = new URL(requested[0], "https://erp.invalid");
  assert(typed.pathname.endsWith("/SalesOrder/SO/TEST"));
  assert(typed.searchParams.get("$select")!.includes("Details/ItemType"));
  assert.equal(typed.searchParams.has("$filter"), false);
  Object.assign(client, { request: async () => { throw new AcumaticaApiError("missing", { status: 404 }); } });
  assert.deepEqual(await client.fetchDeliverySalesOrderByOrderNumber("TEST", "SO"), []);
  Object.assign(client, { request: async () => [row, row] });
  await assert.rejects(client.fetchDeliverySalesOrderByOrderNumber("TEST"), /ambiguous/);
  Object.assign(client, { request: async () => ({ ...row, OrderNbr: v("OTHER") }) });
  await assert.rejects(client.fetchDeliverySalesOrderByOrderNumber("TEST", "SO"), /identity_mismatch/);
  console.log(JSON.stringify({ ok: true, normalizedTypes: ["F", "N", "L"], singletonAndKeyedReads: true,
    missingAndUnknownFailClosed: true, ambiguousAndWrongOrdersRefused: true, liveRequests: 0, databaseWrites: 0 }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
