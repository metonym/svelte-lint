// `--fix`, loaded only with it.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { byPosition, lint, type LintOptions } from "./lint.ts";

// Applies each file's fixes that don't overlap, then lints the fixed
// files again, as ESLint does, until nothing is left to fix or after
// 10 passes.
export async function lintAndFix(
  root: string,
  files: string[],
  options: LintOptions = { cache: true },
): ReturnType<typeof lint> {
  let result = await lint(root, files, options);
  for (let pass = 0; pass < 10; pass++) {
    const fixed = new Set<string>();
    const byFile = Map.groupBy(
      result.diagnostics.filter((d) => d.fix),
      (d) => d.file,
    );
    for (const [file, list] of byFile) {
      let source = result.sources.get(file) ?? "";
      let last = Number.POSITIVE_INFINITY;
      for (const { fix } of list.sort(
        (a, b) => (b.fix?.start ?? 0) - (a.fix?.start ?? 0),
      )) {
        if (!fix || fix.end > last) continue;
        source = source.slice(0, fix.start) + fix.text + source.slice(fix.end);
        last = fix.start;
      }
      writeFileSync(join(root, file), source);
      fixed.add(file);
    }
    if (fixed.size === 0) break;
    // eslint-disable-next-line no-await-in-loop -- each pass lints what the one before it fixed
    const again = await lint(root, [...fixed], options);
    const rest = result.diagnostics.filter((d) => !fixed.has(d.file));
    for (const [file, source] of again.sources)
      result.sources.set(file, source);
    result = {
      diagnostics: [...rest, ...again.diagnostics].sort(byPosition),
      sources: result.sources,
    };
  }
  return result;
}
