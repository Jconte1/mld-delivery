export const SMS_OPT_OUT_FOOTER = "Reply STOP to opt out.";

export function withoutSmsOptOutFooter(body: string) {
  let content = body.trim();
  while (content.endsWith(SMS_OPT_OUT_FOOTER)) {
    content = content.slice(0, -SMS_OPT_OUT_FOOTER.length).trimEnd();
  }
  return content;
}

export function withSmsOptOutFooter(body: string) {
  if (!body.trim()) return "";
  const content = withoutSmsOptOutFooter(body);
  return content ? `${content}\n\n${SMS_OPT_OUT_FOOTER}` : SMS_OPT_OUT_FOOTER;
}
