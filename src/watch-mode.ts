// `--watch`, loaded only with it: the watch, its status lines on stderr,
// and the line Ctrl-C leaves.
import { count } from "./api.ts";
import type { Diagnostic } from "./diagnostic.ts";
import {
  ASCII_GLYPHS,
  handleInterrupt,
  type Look,
  UNICODE_GLYPHS,
  waitingLine,
  wantsAscii,
  wantsRedraw,
} from "./live.ts";
import {
  createPaint,
  PLAIN,
  plural,
  SEPARATOR,
  wantsColor,
} from "./terminal.ts";
import { watchComponents } from "./watch.ts";

type Update = Parameters<Parameters<typeof watchComponents>[0]["onUpdate"]>[0];

export interface WatchMode {
  watch: Omit<Parameters<typeof watchComponents>[0], "onUpdate">;
  /** The update's report, in the run's format. */
  show: (update: Update) => string;
  quiet: (diagnostics: Diagnostic[]) => Diagnostic[];
  forced: boolean | undefined;
  agent: boolean;
  env: Record<string, string | undefined>;
}

const CLEAR_SCREEN = "\x1b[2J\x1b[H";

// The report goes on stdout and what it waits for on stderr, so a
// program reading the report never parses a status line. Each run starts
// from a clear screen only on a terminal no coding agent reads, as
// `tsc --watch` does; anywhere else, runs follow each other. Ctrl-C prints
// what the last run found, since its report is already on screen.
export async function watchMode(options: WatchMode): Promise<never> {
  const { stdout, stderr } = process;
  const { env } = options;
  const clears = wantsRedraw(stdout.isTTY === true, env, options.agent);
  const erases = wantsRedraw(stderr.isTTY === true, env, options.agent);
  const paints = wantsColor(
    options.forced,
    stderr.isTTY === true,
    env,
    options.agent,
  );
  const look: Look = {
    paint: paints ? createPaint() : PLAIN,
    glyphs: wantsAscii(env) ? ASCII_GLYPHS : UNICODE_GLYPHS,
    columns: stderr.columns || 80,
  };
  const keys = erases ? [{ key: "ctrl-c", does: "stop" }] : [];
  const state: { last?: Update; runs: number; close: () => void } = {
    runs: 0,
    close: () => {},
  };
  handleInterrupt({
    process,
    write: (text) => stderr.write(text),
    terminal: erases,
    // Without the erase, the line needs its own start, since the
    // terminal's ^C echo ends the line before.
    echo: erases ? "erase" : stderr.isTTY === true ? "newline" : "keep",
    onStop: () => {
      state.close();
      stderr.write(`${stopLine(look, state.last, options.quiet)}\n`);
    },
  });
  const watcher = await watchComponents({
    ...options.watch,
    onUpdate: (update) => {
      state.last = update;
      const lead = clears ? CLEAR_SCREEN : state.runs > 0 ? "\n" : "";
      state.runs += 1;
      stdout.write(`${lead}${options.show(update)}\n`);
      stderr.write(`${statusLines(update, look, keys).join("\n")}\n`);
    },
  });
  state.close = watcher.close;
  return new Promise<never>(() => {});
}

// What an update did, then what the watch waits for, unless it's
// still running.
function statusLines(
  update: Update,
  look: Look,
  keys: { key: string; does: string }[],
): string[] {
  const { paint } = look;
  const what =
    update.reason === "config"
      ? "bunfig.toml"
      : update.changed.length === 1
        ? (update.changed[0] ?? "")
        : plural(update.changed.length, "file");
  if (update.stage === "template")
    return [paint.dim(`${what} changed · template checked, bun lint next…`)];
  const waiting = waitingLine(look, plural(update.files, "file"), keys);
  if (update.stage === "removed")
    return [paint.dim(`Removed ${update.changed.join(", ")}`), waiting];
  if (update.reason === "start") return [waiting];
  return [paint.dim(`${what} changed`), waiting];
}

// The glyphs, not terminal.ts's closing line, so a locale that isn't
// UTF-8 gets ASCII.
function stopLine(
  look: Look,
  last: Update | undefined,
  quiet: (diagnostics: Diagnostic[]) => Diagnostic[],
): string {
  const { paint, glyphs } = look;
  const line = (mark: string, detail: string) =>
    `${mark} Stopped watching${paint.dim(`${SEPARATOR}${detail}`)}`;
  if (last === undefined)
    return line(paint.dim(glyphs.skipped), "the first lint hadn't finished");
  const diagnostics = quiet(last.diagnostics);
  const { errors, warnings } = count(diagnostics);
  const files = plural(last.files, "file");
  if (errors + warnings === 0)
    return line(paint.good(glyphs.done), `no problems in ${files}`);
  const found = [
    ...(errors > 0 ? [plural(errors, "error")] : []),
    ...(warnings > 0 ? [plural(warnings, "warning")] : []),
  ].join(" and ");
  const where = new Set(diagnostics.map((d) => d.file)).size;
  const mark =
    errors > 0 ? paint.bad(glyphs.failed) : paint.warn(glyphs.failed);
  const of = where === last.files ? "" : `${where} of `;
  return line(mark, `${found} in ${of}${files}`);
}
