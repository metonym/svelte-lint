# svelte-lint

The Svelte linter for bun lint, with zero dependencies.

Your `[lint]` rules inside components,
plus template rules and the compiler's warnings, a11y included,
without compiling: cached, with a watch mode.

`bun lint` lints JavaScript and TypeScript natively,
but not `.svelte` files.
svelte-lint turns each component into a module `bun lint` can read,
runs it with the rules already in your `bunfig.toml`,
and maps every problem and fix back to its line
and column in the component.
It also checks the markup with its own rules and the Svelte compiler's
a11y checks, and caches every component's result,
so a run lints only what changed.

```sh
bun add -d svelte-lint
bunx svelte-lint
```

```
12 | <img src="a.png" />
     ^^^^^^^^^^^^^^^^^^^
error: `<img>` element should have an alt attribute  svelte/a11y_missing_attribute
    at src/Problems.svelte:12:1

note: Fix it, or add <!-- svelte-ignore a11y_missing_attribute --> above it.

13 | <button>{[count].forEach((c) => c)}</button>
              ^^^^^^^^^^^^^^^^^^^^^^^^^^
error: Use a for...of loop instead of forEach.  no-restricted-syntax
    at src/Problems.svelte:13:10

2 problems (2 errors, 0 warnings)
Linted 1 file [61.07ms]
```

**`--watch` lints each save again, and Ctrl-C says what the last
run found.**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/metonym/svelte-lint/master/.github/assets/watch-dark.svg">
  <img alt="svelte-lint --watch on a two-component project: it reports a button with no type in src/Counter.svelte, the component is fixed and saved, and it reports no problems in 2 files; Ctrl-C ends it with Stopped watching · no problems in 2 files" src="https://raw.githubusercontent.com/metonym/svelte-lint/master/.github/assets/watch-light.svg">
</picture>

It needs Bun 1.5.0 or later, the first stable release with `bun lint`.

## Why

|                    | Biome                         | ESLint + eslint-plugin-svelte | svelte-lint                                          |
| :----------------- | :---------------------------- | :---------------------------- | :--------------------------------------------------- |
| Script rules       | Biome's, in a second config   | ESLint's                      | `bun lint`'s, from your `[lint]`                     |
| Markup expressions | Biome's rules                 | Some                          | Every `[lint]` rule, fixes included                  |
| a11y               | 15 HTML rules                 | The compiler's, by compiling  | The compiler's 42, without compiling                 |
| Compiler warnings  | No                            | By compiling                  | Svelte 5's, without compiling                        |
| Svelte's idioms    | Overrides that turn rules off | Svelte-aware rules            | The rules stay on, minus what Svelte does on purpose |
| Svelte 3, 4, 5     | Yes                           | Yes                           | Yes, and their `svelte-ignore` codes                 |
| Cache              | No                            | Opt-in                        | Every run, by content                                |

On carbon-components-svelte's 2,207 components,
on an M-series Mac at load average 5 to 8,
against Biome 2.6's `.svelte` linting:

| Run                        | Biome         | svelte-lint                           |
| :------------------------- | :------------ | :------------------------------------ |
| Every component, cold      | 1.44s, 422 MB | 1.04s, 191 MB                         |
| Nothing changed            | 1.44s, 422 MB | 0.06s, 32 MB                          |
| One component changed      | 1.44s, 422 MB | 0.11s, 55 MB                          |
| One component (`--staged`) | 0.35s, 351 MB | 0.06s, 32 MB                          |
| `--watch`, one save        |               | 45ms to the first output, 70ms in all |

ESLint with eslint-plugin-svelte took about 21s for the same
components, cold.

Moving from Biome?
[docs/biome.md](https://github.com/metonym/svelte-lint/blob/master/docs/biome.md)
maps its config and rules to `bunfig.toml`.

## Usage

```sh
svelte-lint                      # every component git knows of
svelte-lint src/lib              # the components under a path
svelte-lint --fix                # apply the fixes, then lint again
svelte-lint --staged --fix       # in a pre-commit hook
svelte-lint --changed            # what differs from the default branch
svelte-lint --watch              # again on each save
```

| Option                  | Description                                                                                                                                                                                                                                                |
| :---------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--fix`                 | Apply the fixes, then lint the fixed components again, up to 10 times                                                                                                                                                                                      |
| `--fix-suggestions`     | With `--fix`, apply a problem's first suggestion where it has no fix, as `bun lint` does; without `--fix` it still fixes                                                                                                                                  |
| `--type-aware`          | Also run the rules that need types, as `bun lint --type-aware` does; `--no-type-aware` turns `[lint]`'s `typeAware` off                                                                                                                                        |
| `--staged`              | Only the components staged in git                                                                                                                                                                                                                          |
| `--changed[=<ref>]`     | Only the components that differ from `<ref>`, committed or not (default: the default branch)                                                                                                                                                               |
| `--watch`               | Lint again each time a component or `bunfig.toml` changes                                                                                                                                                                                                  |
| `--format <name>`       | `pretty`, `agent`, `json` (ESLint's) or `github` (annotations). Default: `agent` when `AGENT`, `AI_AGENT`, `CLAUDECODE`, `CODEX_CI` or `CODEX_THREAD_ID` is set, and not to `0`, which it says on stderr; else `pretty`. `SVELTE_LINT_FORMAT` sets another |
| `--rule <name: level>`  | Set a rule for this run, as `bun lint` takes it (`--rule 'eqeqeq: [error, smart]'`); a `svelte/` rule sets that template rule. Repeatable |
| `--quiet`               | Report errors only; warnings aren't counted for `--max-warnings` either |
| `--list-files`          | Print the components a run would lint, and exit |
| `--max-warnings <n>`    | Exit 1 on more warnings than this. Default: `[lint]`'s `maxWarnings`                                                                                                                                                                                       |
| `--no-cache`            | Lint every component, and keep no cache                                                                                                                                                                                                                    |
| `--color`, `--no-color` | Force color on or off                                                                                                                                                                                                                                      |

It exits 1 on an error, or on more warnings than `--max-warnings`,
2 on a bad option, and 130 when Ctrl-C stops `--watch`.
The project is the nearest folder with a `bunfig.toml`,
from the current one up, as `bun lint` finds its config.
Its components are the `.svelte` files git tracks or would add,
or outside a repository, every one but those in `node_modules`
and dot folders.

A path you name is linted even if git ignores it
or it's in a dot folder, as in `bun lint`.
A named file that `ignorePatterns` skip, or that isn't a `.svelte` file,
is skipped with a warning.
A path that doesn't exist, or a folder with no component to lint,
exits 2.

## Configuration

Everything lives in `bunfig.toml`.
`[lint]` is `bun lint`'s, and lints the components' scripts
and markup expressions as it lints your `.ts` files: the same rules,
overrides and `// eslint-disable` comments.
An override for `src/**/*.svelte` applies to components;
`src/**` applies to them and to the `.ts` files.
Its `ignorePatterns` skip components too, read as `bun lint` reads them.

`[svelte-lint]` has the rules for the markup,
which `bun lint` doesn't know:

```toml
[svelte-lint]
ignorePatterns = ["src/legacy/**"]
rules = { "svelte/require-each-key" = "off" }

[[svelte-lint.overrides]]
files = ["src/**/*.svelte"]
rules = { "svelte/require-each-key" = "error" }
```

A compiler warning takes a severity of its own,
by the name svelte-lint prints, over the one of its group
(`svelte/a11y` or `svelte/compiler`).
A `*` sets every rule and warning it matches,
and a name in the same table wins over it.
A Svelte 4 codebase that isn't moving to runes yet can keep the other
warnings and turn off the deprecations, but for one it's ready to fix:

```toml
[svelte-lint.rules]
"svelte/*_deprecated" = "off"
"svelte/script_context_deprecated" = "warn"
```

These tables are the only place svelte-lint reads severities from:
it doesn't load `svelte.config.js`, so a `warningFilter`
or `onwarn` there has no effect on it.

The template rules honor `eslint-disable` comments too,
`//` in a script and `<!-- ... -->` in markup,
naming the rule or silencing every rule until an `eslint-enable`.

| Rule                                       | Default | Reports                                                                                                                                              |
| :----------------------------------------- | :------ | :--------------------------------------------------------------------------------------------------------------------------------------------------- |
| `svelte/no-effect-self-update` | warn | A write to a `$state` in an `$effect` that also reads it, outside `untrack`, so the effect runs again after each write, until Svelte stops it with `effect_update_depth_exceeded`. A write whose branch resets the state its guard reads is left out |
| `svelte/no-at-html-tags`                   | warn    | An `{@html}` tag, which can lead to XSS attack                                                                                                       |
| `svelte/no-navigation-without-resolve` | warn | An internal `<a href>`, `goto()`, `pushState()` or `replaceState()` URL that skips `resolve()` from `$app/paths`. On by default only with SvelteKit 2.26 or later installed |
| `svelte/require-each-key`                  | error   | An `{#each}` with an item and no key                                                                                                                 |
| `svelte/no-bind-value-on-checkable-inputs` | error   | `bind:value` on a checkbox or a radio; fixes a checkbox's to `bind:checked`                                                                          |
| `svelte/button-has-type`                   | error   | A `<button>` without a `type`, which submits a form it's in                                                                                          |
| `svelte/no-aria-hidden-on-focusable`       | error   | `aria-hidden="true"` on an element the keyboard can still reach                                                                                      |
| `svelte/a11y`                              | error   | The Svelte compiler's a11y warnings, from [svelte-ast](https://github.com/metonym/svelte-ast)'s port of its checks                                   |
| `svelte/compiler`                          | warn    | The compiler's other warnings, such as `css_unused_selector` and `state_referenced_locally`, from svelte-ast's port of Svelte 5's, without compiling |
| `svelte/no-at-debug-tags`                  | warn    | A `{@debug}` tag, which logs values to the console                                                                                                     |
| `svelte/no-inspect`                        | warn    | A `$inspect` call, which logs values to the console                                                                                                      |
| `svelte/no-target-blank`                   | warn    | A `<a target="_blank">` without `rel="noopener noreferrer"`                                                                                            |
| `svelte/no-dupe-on-directives`             | error   | An `on:` directive another repeats with the same handler                                                                                               |
| `svelte/no-dupe-use-directives`            | error   | A `use:` directive another repeats with the same argument                                                                                              |
| `svelte/no-dupe-else-if-blocks`            | error   | An `{#if}` / `{:else if}` condition a previous one in the chain repeats or covers, so the branch can never run                                          |
| `svelte/no-top-level-browser-globals`      | off     | `window`, `document` and the like read at a script's top level, outside a function or a `browser`/`typeof` guard: a server rendering the component has none. Off by default, as upstream's recommended set has it out; turn it on with `warn` |
| `svelte/no-unused-svelte-ignore`           | warn    | A `svelte-ignore` code that silences no warning                                                                                                        |
| `svelte/no-object-in-text-mustaches`       | error   | An object rendered as text, which prints `[object Object]`: an object literal, a variable an object initializes, or a `$state` object. Objects in attributes and spreads are left out |
| `svelte/no-dom-manipulating`               | warn    | A write or mutating call on a `bind:this` element from script (`innerHTML`, `style.x`, `classList.add`, …), which fights the rendering Svelte owns     |
| `svelte/no-dupe-style-properties`          | error   | A CSS property set twice in one `<style>` block or `style` attribute, so the earlier value never applies. Consecutive fallback pairs are left out        |
| `svelte/no-dupe-if-branches`               | error   | Both branches of an `{#if}` rendering the same thing, so the condition decides nothing                                                                   |
| `svelte/no-reactive-literals`              | warn    | A reactive declaration assigning a literal, which runs once and never updates                                                                           |
| `svelte/no-index-key`                      | warn    | An `{#each}` block keyed by its index, which is the same as no key                                                                                      |
| `svelte/no-hidden-reactive-inputs` | off | Outside runes mode, a prop, store or `$:` variable that a function a `$:` statement or markup expression calls reads, but the expression doesn't name, so it doesn't run again when only that input changes: `$: label = labelOf(item)` where `labelOf` reads `itemToString`. Off by default; turn it on with `warn` |

A severity is `"error"`, `"warn"` or `"off"`.
`<!-- svelte-ignore code -->` silences a compiler warning as it does in
Svelte: in legacy mode, Svelte 4's `a11y-…` codes count too.
A syntax error is always reported.

The compiler's warnings are Svelte 5's,
whichever Svelte the project has: a Svelte 3 or 4 component gets the
ones Svelte 5 gives it in legacy mode.
svelte-lint never loads the project's `svelte`.
With a type checker, it covers what svelte-check reports.
Run svelte-typecheck or svelte-check with `--diagnostic-sources js`,
so it checks types only: it doesn't compile, which is faster,
and doesn't report each warning a second time.

### Svelte's idioms

The script rules stay on in components,
and svelte-lint drops only the reports for what Svelte does on purpose,
so the same code anywhere else is still reported:

| Rule               | Allowed                                                                                   |
| :----------------- | :---------------------------------------------------------------------------------------- |
| `no-self-assign`   | `items = items` on a legacy component's top-level variable, which tells Svelte it changed |
| `no-unused-labels` | A top-level `$:`, a reactive statement                                                    |
| `no-undef-init`    | `export let size = undefined`, an optional prop                                           |
| `prefer-const`     | `let` for props from `$props()` and for `$derived`                                        |
| `no-unused-vars`   | `$$Props`, `$$Events` and `$$Slots`                                                       |
| `bun/no-side-effects-on-import` | A top-level call in the instance script, which runs per component, not on import; in a module script it stands |
| `no-unsafe-*`, `restrict-plus-operands` | A report starting at a name the markup declares, a store, or a declarator a rune initializes: the module reaches it without the type Svelte knows |

What the markup reads and writes counts too: a variable `bind:`
writes isn't `prefer-const`, and an import only the markup uses
isn't unused.

## API

```ts
import { lint, watch } from "svelte-lint";

const { diagnostics, errors } = await lint({ cwd: "/my-app", paths: ["src"] });

const watcher = await watch({
  cwd: "/my-app",
  onUpdate: ({ stage, diagnostics }) => {},
});
watcher.close();
```

`lint` takes the CLI's options
(`cwd`, `paths`, `staged`, `changed`, `fix`, `fixSuggestions`,
`typeAware`, `cache`) and returns each problem with its file, rule,
severity, message, lines and columns, offsets, fix and suggestions.
`watch` calls `onUpdate` with every watched component's problems:
first with the template and a11y problems of what changed,
then with `bun lint`'s.
A `bunfig.toml` saved with a mistake in it is a problem in that file,
and the watch goes on.

## How it works

Each component becomes a module at the same offsets:
its `<script>`s as they are, the markup blanked to spaces with its line
breaks kept, and the markup's expressions after them.
A part `bun lint` doesn't lint, in `eslint-disable` comments,
says what the markup and Svelte do to the scripts' names:
which ones the markup reads and writes, that a parent writes the props,
that `$count` reads `count`, and the names Svelte declares.
`bun lint` lints the modules in a temporary folder with your `[lint]`,
and each problem and fix maps back to the component.
The folder links to the rest of the project,
so rules that resolve imports, such as `import/no-cycle`
and `import/no-unresolved`, see the same files
and packages as in the project.
The template rules and a11y checks run on the same parse,
by [svelte-ast](https://github.com/metonym/svelte-ast),
which is bundled, so the package has no dependencies.
So do `svelte/compiler`'s warnings, from svelte-ast's port of Svelte
5's, which gives the same codes, messages and positions as `compile` in
a fraction of the time; that parse keeps the `<style>`
and the scripts' comments, which they read.

A component whose size and modification time haven't changed since the
last run isn't read; one whose content hasn't changed isn't parsed
or linted.
Results are kept in `node_modules/.cache/svelte-lint`,
keyed by svelte-lint's version, `bunfig.toml` and Bun.
With an `import/` rule, a type-aware rule or a category on,
every component is linted every run,
since a change to another file can add or fix a problem.
In CI, restore that folder between runs.

## Limitations

- A component that parses but fails the compiler's analysis,
  such as one with an invalid attribute name, isn't reported.
  Your build reports it.
- Each run, and each change in `--watch`, starts a `bun lint` process,
  which is most of the time a small change takes.
- `svelte/a11y` follows Svelte 5's checks,
  whichever Svelte the project has.
- Only components are linted for the compiler's warnings,
  not Svelte modules (`.svelte.js`, `.svelte.ts`).
  svelte-typecheck and svelte-check report those with their `svelte`
  diagnostic source.
