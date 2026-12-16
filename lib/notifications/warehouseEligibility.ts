// Remove a warehouse here to enable it again; no deployment environment switches.
export const EXCLUDED_NOTIFICATION_WAREHOUSES: readonly string[] = [
  "SOUTHWEST WAREHOUSE",
  "SOUTHWEST SHOWROOM",
  "SOUTHWESTSRVC",
];
export const EXCLUDED_WAREHOUSE_REASON = "excluded_notification_warehouse";
export const notificationWarehouseLinesSelect = { select: { warehouseId: true } } as const;

export function excludedNotificationWarehouses(lines: readonly { warehouseId?: unknown }[] = [],
  excluded: readonly string[] = EXCLUDED_NOTIFICATION_WAREHOUSES) {
  const normalize = (value: unknown) => typeof value === "string" ? value.trim().replace(/\s+/g, " ").toUpperCase() : "";
  const exclusions = new Set(excluded.map(normalize));
  return [...new Set(lines.map(line => normalize(line.warehouseId)).filter(value => value && exclusions.has(value)))];
}

export function orderNotificationWarehouseBlock(order: { lines?: readonly { warehouseId?: unknown }[] }) {
  return excludedNotificationWarehouses(order.lines).length ? EXCLUDED_WAREHOUSE_REASON : null;
}

export function erpOrderNotificationWarehouseBlock(order: unknown) {
  const details = order && typeof order === "object" ? (order as Record<string, unknown>).Details : null;
  if (!Array.isArray(details)) return null;
  return orderNotificationWarehouseBlock({ lines: details.map(detail => {
    const raw = detail?.WarehouseID;
    return { warehouseId: raw && typeof raw === "object" && "value" in raw ? raw.value : raw };
  }) });
}
