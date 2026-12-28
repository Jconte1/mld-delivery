function value(field: unknown): unknown {
  return field && typeof field === "object" && "value" in field ? field.value : field;
}

export function normalizeSalesOrderItemType(field: unknown): "F" | "N" | "L" | null {
  const raw = value(field);
  if (typeof raw !== "string") return null;
  switch (raw.trim().toUpperCase()) {
    case "F": case "FINISHED GOOD": return "F";
    case "N": case "NON-STOCK ITEM": return "N";
    case "L": case "LABOR": return "L";
    default: return null;
  }
}

export function salesOrderDetailContractError(order: unknown): string | null {
  const details = order && typeof order === "object" && "Details" in order ? value(order.Details) : undefined;
  if (!Array.isArray(details)) return "SalesOrder import failed: Details collection missing or invalid";
  const invalid = details.filter(detail => !detail || typeof detail !== "object" ||
    normalizeSalesOrderItemType(detail.ItemType) === null);
  if (!invalid.length) return null;
  const lines = invalid.slice(0, 10).map(detail => value(detail?.LineNbr) ?? "unknown").join(", ");
  return `SalesOrder import failed: missing or unsupported Details.ItemType on lines ${lines}. Verify the keyed SalesOrder response and item-type mapping; LineType is not an item classification.`;
}
