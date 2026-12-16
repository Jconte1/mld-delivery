export function withMldEmailSubject(subject: string, qualifier = "") {
  const content = subject.trim().replace(/^(?:MLD\s*\|\s*)+/i, "");
  return `MLD | ${qualifier}${content}`;
}
