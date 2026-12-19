// A lint, past its flags: the components it picks, the lint or the
// watch, and the report. The rules engine loads only once a lint runs,
// and --fix's and --watch's modules only with their flag.
import { resolve } from "node:path";

import { count, select } from "./api.ts";
import { readBunfig, tableOf } from "./config.ts";
import type { Parsed } from "./main.ts";
import { defaultFormat, type Format, report } from "./report.ts";
import { isAgent, wantsColor } from "./terminal.ts";

const FORMATS: readonly Format[] = ["pretty", "agent", "json", "github"];
const isFormat = (value: string): value is Format =>
  FORMATS.some((format) => format === value);

const WHOLE_NUMBER = /^\d+$/;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// Bun paints console.error red on a terminal, a coding agent's too, so
// messages go to stderr as written.
const warn = (text: string) => {
  process.stderr.write(`${text}\n`);
};

// The exit code. `env` comes from main.ts, so the environment is read in
// one module (config.md).
export async function run(
  { values, positionals }: Parsed,
  env: Record<string, string | undefined>,
): Promise<0 | 1 | 2> {
  const chosen = values.format === undefined ? defaultFormat(env) : undefined;
  const format = values.format ?? chosen?.format ?? "pretty";
  if (chosen?.agentVariable) {
    warn(
      `svelte-lint: ${chosen.agentVariable} is set, so --format agent; pass --format or set SVELTE_LINT_FORMAT for another.`,
    );
  }
  if (!isFormat(format)) {
    warn(`--format takes ${FORMATS.join(", ")}, not ${format}`);
    return 2;
  }
  const typeAware =
    values["type-aware"] ?? (values["no-type-aware"] ? false : undefined);
  const fixSuggestions = values["fix-suggestions"] ?? undefined;
  if (
    values.watch &&
    (values.fix || fixSuggestions || values.staged || values.changed != null)
  ) {
    warn(
      "--watch takes none of --fix, --fix-suggestions, --staged and --changed: a fix would change the files it watches.",
    );
    return 2;
  }
  if (values.staged && values.changed != null) {
    warn("--staged and --changed each pick the components: use one.");
    return 2;
  }
  if (values.rule) {
    const { checkRules } = await import("./lint.ts");
    try {
      checkRules(values.rule);
    } catch (error) {
      warn(messageOf(error));
      return 2;
    }
  }
  const maxWarnings = values["max-warnings"];
  if (maxWarnings != null && !WHOLE_NUMBER.test(maxWarnings)) {
    warn(
      `--max-warnings takes a whole number of 0 or more, not ${maxWarnings}`,
    );
    return 2;
  }
  // Never escape codes for a coding agent, whatever the format: it reads
  // them as noise.
  const agent = isAgent(env);
  const forced = values.color ?? (values["no-color"] ? false : undefined);
  const color = wantsColor(forced, process.stdout.isTTY === true, env, agent);
  const cache = !values["no-cache"];
  // Warnings are neither printed nor counted, as with bun lint's
  // --quiet, so a quiet run can't fail on --max-warnings.
  const quiet = <D extends { severity: string }>(diagnostics: D[]): D[] =>
    values.quiet
      ? diagnostics.filter((d) => d.severity === "error")
      : diagnostics;
  const started = performance.now();

  let selected: Awaited<ReturnType<typeof select>>;
  try {
    selected = await select(resolve(process.cwd()), positionals, {
      staged: values.staged,
      changed: values.changed === "" ? true : values.changed,
    });
  } catch (error) {
    warn(messageOf(error));
    return 2;
  }
  const { root, files, paths, skipped } = selected;
  if (values["list-files"]) {
    if (files.length > 0) console.log(files.join("\n"));
    return 0;
  }
  const rules = values.rule ?? [];
  for (const { path, reason } of skipped) {
    warn(
      reason === "ignored"
        ? `warning: ${path} isn't linted: ignorePatterns in bunfig.toml skip it.`
        : `warning: ${path} isn't linted: it isn't a .svelte file.`,
    );
  }

  if (values.watch) {
    const { watchMode } = await import("./watch-mode.ts");
    return watchMode({
      watch: {
        root,
        files,
        paths,
        cache,
        rules,
        ...(typeAware !== undefined && { typeAware }),
      },
      show: (update) =>
        report(
          quiet(update.diagnostics),
          update.sources,
          format,
          color,
          update.files,
          update.ms,
        ),
      quiet,
      forced,
      agent,
      env,
    });
  }

  const lint =
    values.fix || fixSuggestions
      ? (await import("./fix.ts")).lintAndFix
      : (await import("./lint.ts")).lint;
  let result: Awaited<ReturnType<typeof lint>>;
  try {
    result = await lint(root, files, {
      cache,
      rules,
      ...(typeAware !== undefined && { typeAware }),
      ...(fixSuggestions !== undefined && { fixSuggestions }),
    });
  } catch (error) {
    warn(messageOf(error));
    return 2;
  }
  const diagnostics = quiet(result.diagnostics);
  const output = report(
    diagnostics,
    result.sources,
    format,
    color,
    files.length,
    performance.now() - started,
  );
  if (output) console.log(output);

  const lintConfig = tableOf(readBunfig(root).lint);
  const limit = Number(maxWarnings ?? lintConfig.maxWarnings ?? -1);
  const { errors, warnings } = count(diagnostics);
  return errors > 0 || (limit >= 0 && warnings > limit) ? 1 : 0;
}
