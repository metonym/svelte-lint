// The package's public API, as consumers see it: the build copies this
// file as dist/index.d.ts, so it imports nothing and holds only
// declarations. A test fails when an implementation's signature drifts
// from its declaration here.

/**
 * A change that fixes a problem: replace `start` to `end` of the component
 * with `text`.
 */
export interface Fix {
  start: number;
  end: number;
  text: string;
}

/** One offered change, such as `void` for a floating promise. */
export interface Suggestion {
  message: string;
  fix: Fix;
}

/** A problem in a component. */
export interface Diagnostic {
  /** The component, relative to the project root. */
  file: string;
  /**
   * The rule: a `[lint]` rule `bun lint` reported, such as `no-unused-vars`,
   * a template rule, such as `svelte/require-each-key`, or a compiler
   * warning, such as `svelte/a11y_missing_attribute`. `null` for a
   * syntax error.
   */
  rule: string | null;
  severity: "error" | "warn";
  message: string;
  /** 1-based, as editors count them. */
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  /** Offsets into the component's source. */
  start: number;
  end: number;
  fix?: Fix;
  /** Changes a reader may apply instead, as `bun lint` offers them. */
  suggestions?: Suggestion[];
  /** How to fix it, when the message doesn't say. */
  help?: string;
}

export interface LintOptions {
  /**
   * Where to start looking for the project: its root is the nearest folder
   * with a `bunfig.toml` from here up. Default: `process.cwd()`.
   */
  cwd?: string;
  /** Only the components under these paths, relative to `cwd`. Default: all. */
  paths?: string[];
  /** Only the components staged in git. */
  staged?: boolean;
  /**
   * Only the components that differ from this ref, committed or not; `true`
   * for the default branch.
   */
  changed?: string | true;
  /** Apply the fixes, and lint the fixed components again, up to 10 times. */
  fix?: boolean;
  /**
   * Apply each problem's first suggestion where it has no fix, as
   * `bun lint --fix-suggestions` does. Implies `fix` in the CLI.
   */
  fixSuggestions?: boolean;
  /**
   * Also run the rules that need types, as `bun lint --type-aware` does.
   * Default: `[lint]`'s `typeAware` in `bunfig.toml`.
   */
  typeAware?: boolean;
  /**
   * Keep each component's problems in `node_modules/.cache/svelte-lint`,
   * and lint only the ones that changed, unless a rule that is on reads
   * other files. Default `true`.
   */
  cache?: boolean;
}

/** A file named in `paths` that isn't linted. */
export interface Skipped {
  /** As named in `paths`. */
  path: string;
  /**
   * `ignored`: `ignorePatterns` in `bunfig.toml` skip it. `not a component`:
   * it isn't a `.svelte` file.
   */
  reason: "ignored" | "not a component";
}

export interface LintResult {
  /** The project root, which `file` paths are relative to. */
  root: string;
  /** The components linted. */
  files: string[];
  /** The files named in `paths` that aren't linted, and why. */
  skipped: Skipped[];
  diagnostics: Diagnostic[];
  errors: number;
  warnings: number;
}

/** What a watch knows after a change. */
export interface WatchUpdate {
  /**
   * `template`: the template rules and a11y checks are in, and `bun lint`'s
   * problems from before the change stand until its new ones are. `done`:
   * everything is in. `removed`: components were deleted.
   */
  stage: "template" | "done" | "removed";
  /**
   * Why it ran: the first run, a changed component, or a
   * changed `bunfig.toml`.
   */
  reason: "start" | "change" | "config";
  /** The components this update is about. */
  changed: string[];
  /**
   * Every watched component's problems. A run that fails, as on a
   * `bunfig.toml` that doesn't parse, adds an error in `bunfig.toml`, and
   * the next change lints everything again.
   */
  diagnostics: Diagnostic[];
  /** How many components are watched. */
  files: number;
  /** Milliseconds from the change to this update. */
  ms: number;
}

export interface WatchOptions extends Omit<
  LintOptions,
  "staged" | "changed" | "fix"
> {
  onUpdate: (update: WatchUpdate) => void;
}

export interface Watcher {
  close: () => void;
}

/** Lints a project's `.svelte` components. */
export declare function lint(options?: LintOptions): Promise<LintResult>;

/**
 * Lints a project's components, then again each time one, or
 * `bunfig.toml`, changes.
 */
export declare function watch(options: WatchOptions): Promise<Watcher>;

/**
 * What a caller does about an error: `usage`, svelte-lint was called
 * wrong; `git`, git can't pick the components; `environment`, `bun
 * lint` can't run, or refused the run, in its own words; `other`, a
 * failure svelte-lint didn't name.
 */
export type SvelteLintErrorKind = "usage" | "git" | "environment" | "other";

/**
 * Which failure it is, stable across releases: a code is never reused for
 * another meaning.
 */
export type SvelteLintErrorCode =
  /** A path that doesn't exist. */
  | "SL_PATH_NOT_FOUND"
  /** A path outside the project root. */
  | "SL_PATH_OUTSIDE_PROJECT"
  /** A folder with no component in it. */
  | "SL_NO_COMPONENTS"
  /** A folder whose every component `ignorePatterns` skip. */
  | "SL_PATH_IGNORED"
  /** A `--rule` without a severity, or with one that isn't one. */
  | "SL_BAD_RULE"
  /** A `--rule` that names a `svelte/` rule svelte-lint doesn't have. */
  | "SL_UNKNOWN_RULE"
  /** `--staged` outside a git repository. */
  | "SL_GIT_NOT_REPO"
  /** `--changed` with no ref, and no default branch to diff against. */
  | "SL_GIT_NO_DEFAULT_BRANCH"
  /** `--changed` with a ref that shares no commit with HEAD. */
  | "SL_GIT_NO_MERGE_BASE"
  /** `bun lint` wrote no report: this Bun has none, or it refused the run. */
  | "SL_BUN_LINT_FAILED"
  /** A failure svelte-lint didn't anticipate: a bug. */
  | "SL_INTERNAL";

/**
 * An error svelte-lint names: its `code` says which failure, its `kind`
 * what to do.
 */
export declare class SvelteLintError extends Error {
  readonly code: SvelteLintErrorCode;
  readonly kind: SvelteLintErrorKind;
  constructor(
    code: SvelteLintErrorCode,
    message: string,
    options?: ErrorOptions,
  );
}
