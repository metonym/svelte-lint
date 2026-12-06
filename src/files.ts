import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { mapLimit } from "./bounded.ts";
import {
  lintIgnores,
  SvelteLintError,
  tableOf,
  templateConfig,
} from "./config.ts";
import { glob } from "./glob.ts";

const LINE_BREAK = /\r?\n/;
// git processes at once: covers the four default-branch candidates, so
// they all start together.
const GIT_PROCESSES = 4;

export interface ListMode {
  /** The staged components only. */
  staged?: boolean | undefined;
  /**
   * The components that differ from this ref, committed or not; `true` for
   * the default branch.
   */
  changed?: string | true | undefined;
}

/**
 * Runs git in `root`, its output's lines, or `null` if git fails, as
 * outside a repository.
 */
async function git(root: string, ...args: string[]): Promise<string[] | null> {
  const child = Bun.spawn(["git", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "ignore",
  });
  const [text, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  return code === 0 ? text.split(LINE_BREAK).filter(Boolean) : null;
}

/**
 * Of `files`, relative to `root`, the ones git ignores. A tracked file
 * isn't, and outside a repository none is.
 */
export async function gitIgnored(
  root: string,
  files: string[],
): Promise<Set<string>> {
  if (files.length === 0) return new Set();
  const child = Bun.spawn(["git", "check-ignore", "--stdin"], {
    cwd: root,
    stdin: new Blob([`${files.join("\n")}\n`]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [text, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  // 1: none is ignored. 128: not a repository.
  return new Set(code === 0 ? text.split(LINE_BREAK).filter(Boolean) : []);
}

/**
 * The ref of the default branch: `origin/HEAD`'s, else `main` or `master`,
 * whichever exists.
 */
async function defaultBranch(root: string): Promise<string> {
  const [head] =
    (await git(root, "rev-parse", "--abbrev-ref", "origin/HEAD")) ?? [];
  if (head && head !== "origin/HEAD") return head;
  const candidates = ["origin/main", "origin/master", "main", "master"];
  const found = await mapLimit(candidates, GIT_PROCESSES, (ref) =>
    git(root, "rev-parse", "--verify", "--quiet", ref),
  );
  const ref = candidates.find((_, n) => found[n]);
  if (ref) return ref;
  throw new SvelteLintError(
    "SL_GIT_NO_DEFAULT_BRANCH",
    "--changed found no default branch: name one, as --changed=<ref>",
  );
}

/**
 * The `.svelte` files under `root`, as `/`-separated relative paths: the
 * ones git tracks or would add, or outside a repository, every one but
 * those in `node_modules` and dot folders. With `staged` or `changed`,
 * only those git sees staged, or changed from a ref. It imports nothing
 * heavy, so the CLI can start git before it loads the rest.
 */
export async function listComponents(
  root: string,
  mode: ListMode = {},
): Promise<string[]> {
  // `--relative`: diff names paths from the repository's root otherwise.
  if (mode.staged) {
    const staged = await git(
      root,
      "diff",
      "--cached",
      "--name-only",
      "--relative",
      "--diff-filter=ACMR",
      "--",
      "*.svelte",
    );
    if (!staged)
      throw new SvelteLintError(
        "SL_GIT_NOT_REPO",
        "--staged needs a git repository",
      );
    return staged;
  }
  if (mode.changed == null) {
    return (
      (await git(
        root,
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        "*.svelte",
      )) ?? glob(root, ["**/*.svelte"])
    );
  }
  const ref = mode.changed === true ? await defaultBranch(root) : mode.changed;
  const [base] = (await git(root, "merge-base", "HEAD", ref)) ?? [];
  if (!base)
    throw new SvelteLintError(
      "SL_GIT_NO_MERGE_BASE",
      `--changed found no common ancestor of HEAD and ${ref}`,
    );
  const [changed, untracked] = await Promise.all([
    git(
      root,
      "diff",
      "--name-only",
      "--relative",
      "--diff-filter=ACMR",
      base,
      "--",
      "*.svelte",
    ),
    git(root, "ls-files", "--others", "--exclude-standard", "--", "*.svelte"),
  ]);
  return [...new Set([...(changed ?? []), ...(untracked ?? [])])];
}

// Those of `files` that exist and that neither `[svelte-lint]`'s
// `ignorePatterns` nor `[lint]`'s skip. Here, not in lint.ts, so picking
// the components loads none of the rules.
export function filterComponents(root: string, files: string[]): string[] {
  const bunfigPath = join(root, "bunfig.toml");
  const bunfig = existsSync(bunfigPath)
    ? tableOf(Bun.TOML.parse(readFileSync(bunfigPath, "utf8")))
    : {};
  // Only its ignorePatterns, which the rules' defaults don't change.
  const { ignorePatterns } = templateConfig(bunfig, {});
  const ignore = ignorePatterns.map((p) => new Bun.Glob(p));
  const lintIgnored = lintIgnores(bunfig);
  return [...new Set(files)].filter(
    (file) =>
      existsSync(join(root, file)) &&
      !ignore.some((glob) => glob.match(file)) &&
      !lintIgnored(file),
  );
}
