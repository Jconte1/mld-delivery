// Keep this projection aligned with Queue's deliveryOrderRead.ts.
export const DELIVERY_ORDER_CUSTOM = "Document.AttributeBUYERGROUP,Document.AttributeCONFIRMVIA,Document.AttributeCONFIRMWTH,Document.AttributeSALESNEW,Document.AttributeONEWEEKCON";
export const DELIVERY_ORDER_READ_TIMEOUT_MS = 60_000;
export const DELIVERY_ORDER_EXPAND = "Totals,Details,Details/Allocations,ShipToAddress,TaxDetails";
export const DELIVERY_ORDER_SELECT = [
  "OrderType", "OrderNbr", "Status", "Hold", "ShipVia", "RequestedOn", "Date", "NoteID",
  "CustomerID", "CustomerDescription", "ContactID", "DeliveryContact", "LocationID", "LocationDescription",
  "Terms", "OrderTotal", "SalespersonNumber", "Approved", "WillCall", "LastModified",
  ...["UnpaidBalance", "TaxTotal", "LineTotalAmount", "UnbilledAmount", "UnbilledQty"].map(f => `Totals/${f}`),
  ...["LineNbr", "InventoryID", "LineDescription", "ItemType", "ItemClass", "TaxCategory", "ETA", "RequestedOn", "OrderQty", "OpenQty", "DiscountedUnitPrice", "WarehouseID"].map(f => `Details/${f}`),
  ...["SplitLineNbr", "LineNbr", "InventoryID", "Allocated", "Completed", "Qty"].map(f => `Details/Allocations/${f}`),
  ...["AddressLine1", "AddressLine2", "City", "Country", "PostalCode", "State"].map(f => `ShipToAddress/${f}`),
  ...["LineNbr", "RecordID", "TaxID", "TaxType", "CustomerTaxZone", "TaxRate", "TaxableAmount", "TaxAmount"].map(f => `TaxDetails/${f}`),
].join(",");

export const DELIVERY_DATE_SELECT = "OrderType,OrderNbr,Hold,Details/LineNbr,Details/RequestedOn,Details/InventoryID";
export const DELIVERY_PAYMENT_SELECT = "OrderType,OrderNbr,Status,Hold,Terms,ContactID,Totals/UnpaidBalance,Details/LineNbr,Details/RequestedOn,Details/OpenQty";

export function deliveryOrderQuery(purpose: "import" | "date" | "payment") {
  return new URLSearchParams(purpose === "import"
    ? { $expand: DELIVERY_ORDER_EXPAND, $select: DELIVERY_ORDER_SELECT, $custom: DELIVERY_ORDER_CUSTOM }
    : purpose === "date"
      ? { $expand: "Details", $select: DELIVERY_DATE_SELECT }
      : { $expand: "Totals,Details", $select: DELIVERY_PAYMENT_SELECT,
        $custom: "Document.AttributeCONFIRMVIA,Document.AttributeCONFIRMWTH,Document.AttributeONEWEEKCON" });
}

export function deliveryOrderKeyPath(orderType: string, orderNumber: string) {
  if (!orderType.trim() || !orderNumber.trim() || /[\/|]/.test(orderType + orderNumber)) {
    throw new Error("delivery_order_key_invalid");
  }
  return `/SalesOrder/${encodeURIComponent(orderType.trim())}/${encodeURIComponent(orderNumber.trim())}`;
}
