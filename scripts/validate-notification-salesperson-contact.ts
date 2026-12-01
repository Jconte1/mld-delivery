import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { appendSalespersonSmsContact, renderGroupedIntervalSms, renderSalespersonContactText, renderGroupedSalespersonContactText } from "../lib/notifications/salespersonContactDisplay";
import { formatJobName, renderDeliveryReminderMessage } from "../lib/notifications/helpers";
import { render42DaySmsConfirmationMessage, render42DaySmsConfirmationReminderMessage } from "../lib/notifications/deliveryConfirmationSms";
import { render42DayEmailConfirmationReminderMessage } from "../lib/notifications/deliveryConfirmationEmail";
import { render30DayDeliveryReminderSms } from "../lib/notifications/deliveryReminder30Day";
import { render14DayDeliveryReminderSms } from "../lib/notifications/deliveryReminder14Day";
import { render12DayDeliveryPaymentReminderSms } from "../lib/notifications/deliveryPaymentReminder12Day";
import { render10DayDeliveryPaymentReminderSms } from "../lib/notifications/deliveryPaymentReminder10Day";
import { render8DayPaymentEnforcementCustomerSms } from "../lib/notifications/deliveryPaymentEnforcement8Day";
import { render2DayDeliveryReminderSms } from "../lib/notifications/deliveryReminder2Day";
import { renderDeliveryThankYou, renderWillCallThankYou } from "../lib/notifications/orderThankYouTemplates";
import { renderOrderComplete } from "../lib/notifications/orderCompleteTemplates";
import { getSmsInvalidDateFormatMessage, getSmsUnrecognizedResponseMessage, getSmsChangeRequestedNextStepMessage } from "../lib/notifications/deliveryConfirmationSms";
import * as smsReplies from "../lib/notifications/deliveryConfirmationSmsReplies";
import { SMS_OPT_OUT_FOOTER, withSmsOptOutFooter } from "../lib/notifications/smsFormatting";

const contact = { salespersonName: "alex morgan", salespersonPhone: "8015550142", salespersonEmail: "Alex@Example.test", isActive: true };
const footer = "Questions? Contact Alex Morgan at 801-555-0142 or alex@example.test.";
assert.equal(renderSalespersonContactText(contact), footer);
assert.equal(renderSalespersonContactText(null), "Questions? Contact your MLD salesperson.");
assert.equal(renderSalespersonContactText({ ...contact, isActive: false }), "Questions? Contact your MLD salesperson.");
assert.equal(renderSalespersonContactText({ ...contact, salespersonPhone: null }), "Questions? Contact Alex Morgan at alex@example.test.");
assert.equal(renderSalespersonContactText({ ...contact, salespersonEmail: null }), "Questions? Contact Alex Morgan at 801-555-0142.");

const sample = { orderNumber: "SO123456", contactName: "James", buyerGroup: "Appliance", jobName: "Jackson / John Smith",
  jobAddress: "2345 S Main Street, Salt Lake City, UT 84109", deliveryDate: "2026-12-15", paymentDue: true,
  amountDueNowRounded: "26000", detailsLink: "https://www.mld.com/delivery/details/example",
  link: "https://www.mld.com/delivery/confirm/example", salespersonContact: contact };
const sms = [
  ...(["DAY_180", "DAY_90", "DAY_60"] as const).map(intervalType => renderDeliveryReminderMessage({ ...sample, intervalType })),
  render42DaySmsConfirmationMessage(sample),
  render42DaySmsConfirmationReminderMessage({ ...sample, touchNumber: 2 }),
  render42DaySmsConfirmationReminderMessage({ ...sample, touchNumber: 3 }),
  render30DayDeliveryReminderSms(sample), render30DayDeliveryReminderSms({ ...sample, paymentDue: false }),
  render14DayDeliveryReminderSms(sample), render14DayDeliveryReminderSms({ ...sample, paymentDue: false }),
  render12DayDeliveryPaymentReminderSms(sample), render10DayDeliveryPaymentReminderSms(sample),
  render8DayPaymentEnforcementCustomerSms(sample), render2DayDeliveryReminderSms(sample),
];
for (const body of sms) {
  const rendered = appendSalespersonSmsContact(body, footer);
  assert.match(rendered, /^MLD[^\n]*:\n\n/, "order heading is its own paragraph, like 42-day SMS");
  assert.doesNotMatch(rendered, /(?<!\n)\n(?!\n)|\n{3,}/, "paragraphs use exactly one blank line");
  assert.match(rendered, /Questions\? Contact Alex Morgan at 801-555-0142 or alex@example.test\./);
  assert(rendered.endsWith(`${footer}\n\nReply STOP to opt out.`));
  assert.equal(rendered.split("Reply STOP to opt out.").length - 1, 1);
}
const replyBodies = Object.entries(smsReplies)
  .filter(([name]) => name.startsWith("getSms"))
  .map(([, render]) => (render as (date: string) => string)(sample.deliveryDate));
const extraBodies = [
  ...replyBodies,
  getSmsInvalidDateFormatMessage(), getSmsUnrecognizedResponseMessage(), getSmsChangeRequestedNextStepMessage(),
  renderOrderComplete({ orderType: "SO", orderNumber: sample.orderNumber, completedAt: sample.deliveryDate }, "SMS").textBody,
  "MLD: Your requested delivery date was saved for these orders. Updates are processing.",
  "MLD: Message without a footer",
  `MLD: Message with inline footer. ${SMS_OPT_OUT_FOOTER}`,
  `MLD: Message with repeated footer. ${SMS_OPT_OUT_FOOTER}\n\n${SMS_OPT_OUT_FOOTER}`,
];
for (const body of [...sms, ...extraBodies]) {
  const formatted = withSmsOptOutFooter(body);
  assert(formatted.endsWith(`\n\n${SMS_OPT_OUT_FOOTER}`));
  assert.equal(formatted.split(SMS_OPT_OUT_FOOTER).length - 1, 1);
  assert.equal(withSmsOptOutFooter(formatted), formatted, "footer formatting is idempotent");
}
assert.equal(withSmsOptOutFooter("   "), "", "blank text is not turned into an outbound SMS");
for (const touchNumber of [2, 3] as const) {
  const email = render42DayEmailConfirmationReminderMessage({ ...sample, touchNumber });
  const reminderSms = render42DaySmsConfirmationReminderMessage({ ...sample, touchNumber });
  assert(reminderSms.includes(sample.jobName), "both reminder texts identify the customer/job");
  assert(!reminderSms.includes(sample.jobAddress), "address is added to reminder emails only");
  for (const body of [email.body, email.htmlBody]) {
    assert(body.includes(footer));
    assert(body.includes(sample.jobName), "both reminder emails identify the customer/job");
    assert(body.includes(sample.jobAddress), "both reminder emails include the address");
    assert.doesNotMatch(body, /make a payment|balance owed/i);
  }
  const escaped = render42DayEmailConfirmationReminderMessage({ ...sample, touchNumber,
    salespersonContact: { ...contact, salespersonName: "Alex <Morgan>" } });
  assert.match(escaped.htmlBody, /Alex &lt;Morgan&gt;/);
  const escapedJob = render42DayEmailConfirmationReminderMessage({ ...sample, touchNumber,
    jobName: "Example <Job>", jobAddress: "123 <Main> & Street" });
  assert.match(escapedJob.htmlBody, /&lt;Job&gt;/);
  assert.match(escapedJob.htmlBody, /&lt;Main&gt; &amp; Street/);
  for (const locationDescription of [null, "", "MAIN"]) {
    const jobName = formatJobName({ customerDescription: "Example Customer", locationDescription });
    const missingLocation = render42DayEmailConfirmationReminderMessage({ ...sample, jobName, touchNumber });
    const missingLocationSms = render42DaySmsConfirmationReminderMessage({ ...sample, jobName, touchNumber });
    assert(missingLocation.body.includes("for Example Customer scheduled"));
    assert(missingLocationSms.includes("for Example Customer"));
    assert.doesNotMatch(missingLocation.body + missingLocationSms, /MAIN|Example Customer\s*\//);
  }
}
for (const message of [renderDeliveryThankYou({ orderNumber: sample.orderNumber, requestedDeliveryDate: null, salespersonContact: contact }),
  renderWillCallThankYou({ orderNumber: sample.orderNumber, salespersonContact: contact })]) {
  assert(message.textBody.endsWith(`${footer}\n\nReply STOP to opt out.`));
  for (const body of [message.emailTextBody, message.htmlBody]) {
    assert.match(body, /Alex Morgan/);
    assert.match(body, /801-555-0142/);
    assert.match(body, /alex@example.test/);
    assert.doesNotMatch(body, /Reply STOP/);
  }
}
assert.equal(renderGroupedSalespersonContactText([{ orderNumber: "SO1", contact }, { orderNumber: "SO2", contact }]), footer);
const grouped = renderGroupedSalespersonContactText([{ orderNumber: "SO1", contact },
  { orderNumber: "PL2", contact: { ...contact, salespersonName: "Sam Green", salespersonEmail: "sam@example.test" } },
  { orderNumber: "HW3", contact: null }]);
assert.match(grouped, /Order SO1: Questions\? Contact Alex Morgan/);
assert.match(grouped, /Order PL2: Questions\? Contact Sam Green/);
assert.match(grouped, /Order HW3: Questions\? Contact your MLD salesperson\./);
assert.doesNotMatch(grouped, /(?<!\n)\n(?!\n)|\n{3,}/);
for (const body of sms) {
  for (const contactText of [footer, grouped, renderSalespersonContactText(null)]) {
    const second = body.replaceAll(sample.orderNumber, "PL123678");
    const message = renderGroupedIntervalSms([body, second], contactText);
    assert(message.startsWith(body.replace(/\n\nReply STOP to opt out\.$/, "")));
    assert(message.includes("PL123678"), "second order remains in grouped text");
    assert.equal(message.split("Reply STOP to opt out.").length - 1, 1, "one group opt-out footer");
    assert.equal(message.split(contactText).length - 1, 1, "one consolidated contact section");
    assert(message.endsWith(`${contactText}\n\nReply STOP to opt out.`));
    assert.doesNotMatch(message, /(?<!\n)\n(?!\n)|\n{3,}/);
  }
}
const paymentGroup = renderGroupedIntervalSms([
  render14DayDeliveryReminderSms(sample),
  render14DayDeliveryReminderSms({ ...sample, orderNumber: "PL123678", paymentDue: false }),
], footer);
assert.equal(paymentGroup.split("Balance owed prior to scheduling Delivery:").length - 1, 1,
  "per-order payment differences are preserved");

const dispatcher = readFileSync(new URL("../lib/notifications/deliveryNotificationDispatcher.ts", import.meta.url), "utf8");
assert.match(dispatcher, /const rendered = await renderForChannelContent/);
assert.match(dispatcher, /textBody: appendSalespersonSmsContact\(rendered.textBody/);
assert.match(dispatcher, /groupedContactText = renderGroupedSalespersonContactText/);
assert.match(dispatcher, /body: renderGroupedIntervalSms\(messages, groupedContactText\)/);
assert.match(dispatcher, /renderForChannelContent\(\{ event, channel: "SMS"/,
  "group order sections are rendered without individual salesperson footers");
const thankYou = readFileSync(new URL("../lib/notifications/orderThankYou.ts", import.meta.url), "utf8");
assert.doesNotMatch(thankYou, /salespersonContact: selected.selectedChannel === "EMAIL"/);
console.log(JSON.stringify({ ok: true, smsScenarios: sms.length, groupedSpacingScenarios: sms.length * 3,
  smsFooterScenarios: sms.length + extraBodies.length,
  mixedPaymentGroup: true, reminderEmailScenarios: 2,
  groupedContacts: "same, different, missing", providerCalls: 0, databaseWrites: 0, erpCalls: 0 }));
