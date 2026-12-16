import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { formatOrderGroup, formatJobName, formatDeliveryDescription, getSalesOrderBuyerGroup, renderDeliveryReminderMessage, renderDeliveryReminderEmailSubject } from "../lib/notifications/helpers";
import { renderDeliveryReminderEmailBody } from "../lib/notifications/deliveryReminderEmail";
import { render42DaySmsConfirmationMessage, render42DaySmsConfirmationReminderMessage } from "../lib/notifications/deliveryConfirmationSms";
import { render42DayEmailConfirmationMessage, render42DayEmailConfirmationReminderMessage } from "../lib/notifications/deliveryConfirmationEmail";
import { render42DayNoResponseSalespersonEmail } from "../lib/notifications/deliveryConfirmationNoResponse";
import { render30DayDeliveryReminderSms, render30DayDeliveryReminderEmail } from "../lib/notifications/deliveryReminder30Day";
import { render14DayDeliveryReminderSms, render14DayDeliveryReminderEmail } from "../lib/notifications/deliveryReminder14Day";
import { render12DayDeliveryPaymentReminderSms, render12DayDeliveryPaymentReminderEmail } from "../lib/notifications/deliveryPaymentReminder12Day";
import { render10DayDeliveryPaymentReminderSms, render10DayDeliveryPaymentReminderEmail } from "../lib/notifications/deliveryPaymentReminder10Day";
import { render8DayPaymentEnforcementCustomerSms, render8DayPaymentEnforcementCustomerEmail,
  render8DayPaymentEnforcementInternalSuccess, render8DayPaymentEnforcementInternalFailure } from "../lib/notifications/deliveryPaymentEnforcement8Day";
import { render2DayDeliveryReminderSms, render2DayDeliveryReminderEmail } from "../lib/notifications/deliveryReminder2Day";
import { renderDeliveryThankYou, renderWillCallThankYou } from "../lib/notifications/orderThankYouTemplates";
import { renderOrderComplete } from "../lib/notifications/orderCompleteTemplates";
import { withMldEmailSubject } from "../lib/notifications/emailSubject";

let checked = 0;
let subjectsChecked = 0;
function verifySubject(subject: string) {
  assert(subject.startsWith("MLD | "), `Missing subject prefix: ${subject}`);
  assert.equal(subject.match(/MLD \| /g)?.length, 1, `Repeated subject prefix: ${subject}`);
  subjectsChecked++;
}
assert.equal(withMldEmailSubject("MLD | MLD | Reminder"), "MLD | Reminder");
assert.equal(withMldEmailSubject("MLD | Reminder", "Balance Reminder: "), "MLD | Balance Reminder: Reminder");
for (const group of ["Appliance", "Plumbing", "Hardware", "Fireplace"]) {
  assert.equal(formatOrderGroup(group.toUpperCase(), "SO"), group);
  const p = { orderType: "SO", orderNumber: "SO123456", contactName: "James", buyerGroup: group.toUpperCase(),
    customerName: "Jackson", locationName: "John Smith", jobName: "Jackson / John Smith",
    jobAddress: "2345 S Main Street, Salt Lake City, UT 84109", deliveryDate: "2026-12-15",
    requestedDeliveryDate: new Date("2026-12-15T00:00:00Z"), detailsLink: "https://www.mld.com/delivery/details/example",
    link: "https://www.mld.com/delivery/confirm/example", paymentDue: true, amountDueNowRounded: "26000",
    paymentDeadlineDate: "2026-12-07" };
  const verify = (text: string) => { assert(text.includes(group), `Missing ${group}: ${text}`); checked++; };
  for (const thankYou of [renderDeliveryThankYou(p), renderWillCallThankYou(p)]) {
    assert.equal(thankYou.subject, "MLD | Thank You for your Purchase!");
    verifySubject(thankYou.subject);
    verify(thankYou.textBody); verify(thankYou.emailTextBody); verify(thankYou.htmlBody);
  }
  for (const intervalType of ["DAY_180", "DAY_90", "DAY_60"] as const) {
    verify(renderDeliveryReminderMessage({ ...p, intervalType }));
    verify(renderDeliveryReminderEmailSubject(p));
    verifySubject(renderDeliveryReminderEmailSubject(p));
    verify(renderDeliveryReminderEmailBody({ ...p, intervalType }));
  }
  verify(render42DaySmsConfirmationMessage(p));
  const confirmation = render42DayEmailConfirmationMessage(p);
  verify(confirmation.subject); verify(confirmation.body); verify(confirmation.htmlBody);
  verifySubject(confirmation.subject);
  for (const touchNumber of [2, 3] as const) {
    verify(render42DaySmsConfirmationReminderMessage({ ...p, touchNumber }));
    const reminder = render42DayEmailConfirmationReminderMessage({ ...p, touchNumber });
    verify(reminder.subject); verify(reminder.body); verify(reminder.htmlBody);
    verifySubject(reminder.subject);
  }
  for (const sms of [render30DayDeliveryReminderSms, render14DayDeliveryReminderSms,
    render12DayDeliveryPaymentReminderSms, render10DayDeliveryPaymentReminderSms,
    render8DayPaymentEnforcementCustomerSms, render2DayDeliveryReminderSms]) verify(sms(p));
  for (const email of [render30DayDeliveryReminderEmail, render14DayDeliveryReminderEmail,
    render12DayDeliveryPaymentReminderEmail, render10DayDeliveryPaymentReminderEmail,
    render8DayPaymentEnforcementCustomerEmail, render2DayDeliveryReminderEmail]) {
    const message = email(p); verify(message.subject); verify(message.body); verify(message.htmlBody);
    verifySubject(message.subject);
  }
  const escalation = render42DayNoResponseSalespersonEmail({ ...p, confirmationLink: p.link,
    currentStatus: "NO_RESPONSE", reason: "no_response" });
  verify(escalation.body);
  verifySubject(escalation.subject);
  verifySubject(render8DayPaymentEnforcementInternalSuccess(p).subject);
  verifySubject(render8DayPaymentEnforcementInternalFailure(p).subject);
  verify(render8DayPaymentEnforcementInternalSuccess(p).body);
  verify(render8DayPaymentEnforcementInternalFailure(p).body);
  for (const channel of ["SMS", "EMAIL"] as const) {
    const complete = renderOrderComplete({ ...p, completedAt: "2026-12-15T18:00:00Z" }, channel);
    verify(complete.subject); verify(complete.textBody);
    verifySubject(complete.subject);
  }
}
assert.equal(formatOrderGroup("FIREPLACES"), "Fireplace");
const mainLocation = { customerDescription: "Example Construction", locationDescription: "Primary Location", locationId: "MAIN" };
const mainParams = { ...mainLocation, jobName: formatJobName(mainLocation), orderNumber: "SO12345",
  contactName: "James", buyerGroup: "Appliance", jobAddress: "123 Main Street, Salt Lake City UT 84109",
  deliveryDate: "2026-12-10", link: "https://example.test/confirm", detailsLink: "https://example.test/details",
  paymentDue: true, amountDueNowRounded: "100", paymentDeadlineDate: "2026-12-02" };
const mainBodies: string[] = [];
for (const intervalType of ["DAY_180", "DAY_90", "DAY_60"] as const) {
  mainBodies.push(renderDeliveryReminderMessage({ ...mainParams, intervalType }),
    renderDeliveryReminderEmailBody({ ...mainParams, intervalType }));
}
mainBodies.push(render42DaySmsConfirmationMessage(mainParams));
const initialMain = render42DayEmailConfirmationMessage(mainParams);
mainBodies.push(initialMain.body, initialMain.htmlBody);
for (const touchNumber of [2, 3] as const) {
  mainBodies.push(render42DaySmsConfirmationReminderMessage({ ...mainParams, touchNumber }));
  const email = render42DayEmailConfirmationReminderMessage({ ...mainParams, touchNumber });
  mainBodies.push(email.body, email.htmlBody);
}
for (const sms of [render30DayDeliveryReminderSms, render14DayDeliveryReminderSms,
  render12DayDeliveryPaymentReminderSms, render10DayDeliveryPaymentReminderSms,
  render8DayPaymentEnforcementCustomerSms, render2DayDeliveryReminderSms]) mainBodies.push(sms(mainParams));
for (const email of [render30DayDeliveryReminderEmail, render14DayDeliveryReminderEmail,
  render12DayDeliveryPaymentReminderEmail, render10DayDeliveryPaymentReminderEmail,
  render8DayPaymentEnforcementCustomerEmail, render2DayDeliveryReminderEmail]) {
  const message = email(mainParams); mainBodies.push(message.body, message.htmlBody);
}
for (const body of mainBodies) {
  assert.doesNotMatch(body, /Primary Location/);
  assert.match(body, /Example Construction/);
}
assert.equal(formatOrderGroup("APPLIANCES"), "Appliance");
assert.equal(formatOrderGroup("Fireplace", "PL"), "Fireplace");
assert.equal(formatOrderGroup(null, "PG"), "Plumbing");
assert.equal(formatOrderGroup(null, "HW"), "Hardware");
assert.equal(formatOrderGroup(null, "UNKNOWN"), null);
assert.equal(formatDeliveryDescription("Appliance / Plumbing"), "Appliance / Plumbing delivery");
assert.equal(getSalesOrderBuyerGroup({ custom: { Document: { AttributeBUYERGROUP: { value: "Fireplace" } } }, BuyerGroup: "Appliance" }), "Fireplace");
assert.equal(getSalesOrderBuyerGroup({ BuyerGroup: { value: "Hardware" } }), "Hardware");
assert.equal(getSalesOrderBuyerGroup(null), null);
const escaped = render42DayEmailConfirmationReminderMessage({ orderNumber: "TEST", contactName: "James",
  buyerGroup: "Fireplace <Group>", deliveryDate: "2026-12-15", link: "https://example.test" });
assert.match(escaped.htmlBody, /Fireplace &lt;Group&gt;/);
const dispatcher = readFileSync(new URL("../lib/notifications/deliveryNotificationDispatcher.ts", import.meta.url), "utf8");
assert.match(dispatcher, /order: \{ \.\.\.event.order, buyerGroup \}/);
assert.match(dispatcher, /buyerGroup: common.buyerGroup/);
console.log(JSON.stringify({ ok: true, groups: 4, copyAssertions: checked, subjectsChecked, providerCalls: 0, erpCalls: 0, databaseWrites: 0 }));
