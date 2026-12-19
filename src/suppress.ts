// Silencing comments for the template rules, which `bun lint`
// never sees: it reads the emitted module, not the markup, so a
// comment in the markup or a script can only reach these rules here.

interface Suppression {
  // First suppressed line, 1-based.
  from: number;
  // Last suppressed line, inclusive; Infinity until an enable.
  to: number;
  // Rule ids as written, or null for every rule.
  rules: readonly string[] | null;
}

const DIRECTIVE =
  /(?:\/\/|<!--)\s*eslint-(disable-next-line|disable|enable)(?=[\s]|$)/;

// A block disable starts on the line after its comment and an
// enable ends the line before its own, so a comment never
// suppresses the line it sits on: trailing comments stay about
// what follows.
export function parseSuppressions(source: string): Suppression[] {
  const found: Suppression[] = [];
  // Keyed by token, since one rule's block must not end another's.
  const open = new Map<string, number>();
  const close = (token: string, to: number): void => {
    const from = open.get(token);
    if (from === undefined) return;
    open.delete(token);
    found.push({ from, to, rules: token === "" ? null : [token] });
  };
  const lines = source.split("\n");
  for (let n = 0; n < lines.length; n++) {
    const match = DIRECTIVE.exec(lines[n] ?? "");
    if (!match) continue;
    const line = n + 1;
    let rest = (lines[n] ?? "").slice(match.index + match[0].length);
    const htmlEnd = rest.indexOf("-->");
    if (htmlEnd >= 0) rest = rest.slice(0, htmlEnd);
    const reason = rest.indexOf(" -- ");
    const list = (reason >= 0 ? rest.slice(0, reason) : rest).trim();
    const tokens =
      list.length === 0 ? [] : list.split(/[\s,]+/).filter(Boolean);
    const kind = match[1];
    if (kind === "disable-next-line") {
      found.push({
        from: line + 1,
        to: line + 1,
        rules: tokens.length === 0 ? null : tokens,
      });
    } else if (kind === "disable") {
      for (const token of tokens.length === 0 ? [""] : tokens)
        if (!open.has(token)) open.set(token, line + 1);
    } else if (tokens.length === 0) {
      for (const token of [...open.keys()]) close(token, line - 1);
    } else {
      for (const token of tokens) close(token, line - 1);
    }
  }
  for (const token of [...open.keys()]) close(token, Infinity);
  return found;
}

export function isSuppressed(
  suppressions: readonly Suppression[],
  line: number,
  rule: string | null,
): boolean {
  if (rule === null) return false;
  return suppressions.some(
    (s) =>
      line >= s.from &&
      line <= s.to &&
      (s.rules === null ||
        s.rules.some((token) => token === rule || rule.endsWith(`/${token}`))),
  );
}
