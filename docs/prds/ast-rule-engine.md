# PRD — AST-based rule engine via `unbash`

**Status:** Draft, not scheduled. It was queued for v0.4.0 (additive) and v0.5.0 (migration); 0.4.0 shipped as a reconciliation release without it, so the version numbers below are placeholders.
**Author:** Sam Painter
**Last updated:** 2026-05-15

## Summary

Add bash AST parsing (via [`unbash`](https://github.com/webpro-nl/unbash)) as a first-class option for rule authors in `@samfp/pi-steering-hooks`, alongside the existing pattern-form (regex) and function-form (`test: (input) => boolean`) rules. Procedural rules that currently rely on ad-hoc string preprocessing (heredoc-body stripping, quoted-string stripping, etc.) become correct-by-construction when written against the AST.

## Motivation

The `0.3.0` release ships three procedural rules that all share the same shape:

1. Quick string check ("does this command even contain a heredoc / a redirect / `tee`?")
2. Multi-stage string preprocessing (`stripHeredocBodies`, `stripQuotedStrings`)
3. Regex match for the actual structural pattern (`>`, `>>`, `tee <target>`)

**But it's not just the procedural rules** — the v0.2.0 *pattern-form* defaults have the same class of bug today. They run raw regex against the unmodified command string, which means they false-positive on every command that *mentions* the pattern in a string literal. A spot-check against the existing defaults:

| Default rule | False-positives on |
|---|---|
| `no-force-push` | `echo "would run: git push --force"`, `# git push --force`, heredocs containing the phrase, `git commit -m "stop using git push --force"`, `review-cli submit --description "Disallow git push --force in agents"` (← you'd literally get blocked submitting a code review *about* the rule) |
| `no-hard-reset` | Same shape: any command that mentions `git reset --hard` in a string |
| `conventional-commits` | Multi-`-m` commit messages (`-m "feat: x" -m "body"`); `\"`-escaped quotes; multi-line messages |
| `no-long-running-commands` | Documentation/README content mentioning `npm run dev` etc. |

A quick PoC against `no-force-push` showed **AST 9/9, regex 4/9** on a representative case set. The 5 misses are all false positives — i.e. the rule blocks legitimate work, which is the kind of friction that makes users disable the extension.

Known specific bugs already shipped:

- **`0.3.0` shipped a fix** for `no-heredoc-to-file` false-positiving on `if x > 80:` inside a Python heredoc body — the `> 80:` was being misread as a shell redirect. The fix was a careful regex that strips heredoc bodies while preserving the opener line. This is the kind of bug that's easy to ship and hard to catch.
- A private overlay extension carries `no-git-push` with a 7-stage `.replace()` chain (comments, double quotes, single quotes, heredocs, echo args, cat redirects, commit messages) just to avoid false positives on commands that *mention* "git push" in documentation or commit messages.
- `review-requires-task-link` parses `--description "..."` with three fallback regex variants (double-quoted, single-quoted, unquoted) and inspects the captured value. There's no good way to do this in a single regex.

The root cause: **bash is a structured language and we're treating it as a string.** The fix is structural — parse it.

## Goals

1. Make procedural rules **easier to write correctly**. Rule authors describe structure, not strings.
2. Eliminate the entire class of "this rule false-positives on text inside quotes/heredocs/comments/commit-messages" bugs.
3. Enable rules that inspect captured argument values (flag values, redirect targets, command substitutions, parameter expansions).
4. Keep the package small — no native deps, no WASM, no meaningful bundle expansion.
5. Keep the rule format declarative-when-possible. Only reach for AST when needed.
6. Stay backward-compatible — existing rule formats keep working unchanged.

## Non-goals

- Replacing pattern-form rules. Simple regex rules (`no-rm-rf-slash`, `no-perl-inplace`) stay regex.
- Cross-shell support. Bash only — that's what pi's bash tool executes.
- Static analysis beyond guardrails (no type inference, no taint tracking, no flow-sensitive checks).
- Implementing a parser ourselves. We adopt `unbash`.

## Proposed approach

### Parser choice

`unbash` (by [Lars Kappert / webpro](https://github.com/webpro-nl)). Authored by the maintainer of `knip`, recently active.

| Parser | Bundle | Deps | Lang | Notes |
|---|---|---|---|---|
| **`unbash`** | **53 kB minified / 13 kB gzipped** (177 kB unpacked, dist only) | **0** runtime, **0** native | Pure TypeScript, ESM, ISC license | v3.0.0 (2025); rich typed AST; **2–20 µs/parse** measured across 16 representative inputs; tolerant (returns `errors[]`, never throws); 30★, last push 2026-04-21 |
| `bash-parser` | ~2 MB | many (incl. deprecated `babylon@6`) | JavaScript | Last meaningful release 2017; missing `[[ ]]`, arithmetic, process subst |
| `@ericcornelissen/bash-parser` | similar | similar | JavaScript | Maintenance fork; **explicitly deprecated 2025-12-31** |
| `sh-syntax` (mvdan/sh WASM) | 842 kB unpacked | WASM runtime | Go → WASM | Excellent parser. WASM init dominates short-input parsing (~2000× slower than unbash on short inputs per their own benchmarks). Strong choice if you wanted multi-dialect or formatting; we want neither |
| `tree-sitter-bash` (native binding) | 20.3 MB unpacked | `node-gyp` / `node-addon-api` / `node-gyp-build` | C grammar | Hard *no*: native deps will break for downstream pi users on platforms without prebuilts |
| `web-tree-sitter` + bash WASM | 4.5 MB | WASM bootstrap | C → WASM | Overkill; CST not AST (more nodes to walk); 8–16× slower than unbash per benchmarks. Worth it only for incremental parsing, which we don't need |
| `shellcheck` (Haskell) | external binary | host runtime | — | Linter, not embeddable parser. Subprocess cost dominates |

`unbash` wins on every axis we care about: tiny bundle, zero deps, pure JS install, modern TS API, tolerant error handling, and parse performance well under the cost of pi's existing hook plumbing.

### Performance budget

Measured against 16 representative bash commands (simple commands, pipelines, heredocs, complex multi-line embedded scripts, malformed input, command substitutions, and worst-case nested heredocs):

```
2–20 µs/parse, with most real-world commands clustering 4–16 µs
```

Pi's `tool_call` hook overhead is roughly 10–100× this (event dispatch + extension iteration + handler IO). Parse-on-every-call is effectively free. **No need to memoize, batch, or async-defer.**

For pathological inputs (huge multi-megabyte commands), we can cap parse at, say, 256 kB and fall back to "don't block, log warning" above that.

### API additions

#### Re-exports

Rule authors should not need a separate `unbash` install. Re-export the relevant surface from `@samfp/pi-steering-hooks`:

```ts
export {
  parse,
  type Script,
  type Statement,
  type Command,
  type Pipeline,
  type AndOr,
  type Redirect,
  type Word,
  type WordPart,
} from "unbash";
```

#### AST walking helpers

The 80% case is "find all commands matching X" or "get all redirect targets". Ship typed helpers so most rule code stays declarative:

```ts
/**
 * Visit every node in the AST. Visitor returns void; mutation not supported.
 */
export function walkAst(
  node: unknown,
  visitor: (node: AstNode, ancestors: AstNode[]) => void,
): void;

/**
 * Find every Command node, optionally filtered by predicate.
 * Walks into pipelines, AndOr, subshells, function bodies, etc.
 */
export function findCommands(
  script: Script,
  predicate?: (c: Command) => boolean,
): Command[];

/** Resolve a Command's name (first word's resolved value, or undefined). */
export function getCommandName(c: Command): string | undefined;

/**
 * Resolve a Command's arguments to their string values (with quotes
 * unwrapped, but parameter expansions left as text).
 */
export function getCommandArgs(c: Command): string[];

/**
 * Find a flag's value in a Command's args, e.g. `getFlagValue(cmd, "--description")`.
 * Handles `--flag value`, `--flag=value`, and short-flag clusters.
 */
export function getFlagValue(c: Command, flag: string): string | undefined;

/**
 * Collect every redirect across the entire script (top-level + nested).
 * Each entry knows its operator (`>`, `>>`, `<<`, etc.) and target.
 */
export function getRedirects(script: Script): Array<{
  operator: Redirect["operator"];
  target: string | undefined;
  fromCommand?: Command;
}>;

/**
 * Collect heredoc bodies as raw strings — useful only if a rule actually
 * wants to inspect what's *inside* a heredoc (rare).
 */
export function getHeredocBodies(script: Script): string[];
```

#### `testAst` rule field (optional)

Function-form rules can already call `parse()` themselves today. But if we expect ≥2 AST rules in `DEFAULT_RULES`, we can amortize one parse per tool call:

```ts
export interface Rule {
  // ... existing fields ...

  // 0.3.0:
  test?: (input: ToolInput) => boolean;

  // 0.4.0 — receives the parsed AST in addition to the raw input.
  // Mutually exclusive with `pattern` and `test`.
  testAst?: (script: Script, input: ToolInput) => boolean;
}
```

The runtime parses once per bash call (only if any active rule uses `testAst`) and threads the same `Script` through every AST rule. If `parse()` errors, all `testAst` rules see `script.errors`-populated AST and decide individually — most will fail-open.

**Open question:** is the amortization worth the extra API surface, given parse cost is 3µs? Maybe just have `test()` rules call `parse()` directly. Decide at implementation time.

### Migration plan for existing rules

A spot-survey of all 11 default rules indicates ~7–9 of them have measurable correctness wins from AST. The simple-pattern rules (`no-rm-rf-slash`, `no-perl-inplace`, `no-awk-inplace`) gain little; switching them is fine but produces no behavior change.

| Rule | Current | After Phase 4 | Wins |
|---|---|---|---|
| `no-force-push` | pattern (raw regex) | `testAst` | Stops false-positives on `echo`/comments/heredoc/commit-msg/`review-cli --description` |
| `no-hard-reset` | pattern (raw regex) | `testAst` | Same |
| `no-rm-rf-slash` | pattern | unchanged | Already correct |
| `conventional-commits` | pattern | `testAst` | Multi-`-m` support; `\"`-escaped quote tolerance; multi-line message handling |
| `no-long-running-commands` | pattern | `testAst` | Stops false-positives on docs/README content |
| `no-sed-inplace` | pattern (`[^\|]` hack) | `testAst` | Per-Command match makes the `[^\|]` hack unnecessary |
| `no-perl-inplace` | pattern | unchanged | Trivially correct |
| `no-awk-inplace` | pattern | unchanged | Trivially correct |
| `no-heredoc-to-file` | `test` (procedural strip-then-regex) | `testAst` | Heredoc body and `>file` redirect are first-class `Redirect` nodes — no body-stripping pre-step needed |
| `no-redirect-source-author` | `test` | `testAst` | Walk Commands named `echo`/`printf`/`cat` with redirects; `target.value` is already unquoted |
| `no-tee-source` | `test` | `testAst` | Walk Commands named `tee`; `suffix[0].value` is already unquoted |

That private overlay's two procedural rules become straightforward AST examples worth shipping in README:

| Rule | Current location | After Phase 4 |
|---|---|---|
| `no-git-push` | local extension (private overlay) | README example using `findCommands`. Could optionally publish as a sibling overlay package. |
| `review-requires-task-link` | local extension (private overlay) | Same — README example or sibling package. |

Both are too opinionated for the generic package's `DEFAULT_RULES` (they assume a project-specific review CLI), but become trivial 5-line AST functions worth showing as canonical examples.

### Backward compatibility

| What | Compat |
|---|---|
| `pattern: string` rules | Unchanged |
| `requires` / `unless` | Unchanged |
| `test: Function` rules | Unchanged — still supported indefinitely |
| `disable: []` config | Unchanged |
| Custom rules in `steering.json` | Unchanged (cannot use `testAst` from JSON anyway — it's a function) |
| Default rule names | Unchanged |
| Override comment syntax | Unchanged |

No breaking changes. Adding `unbash` as a runtime dep is the only consumer-visible change. If we ship as `0.4.0`, semver allows it; if a user objects to bundle expansion, mitigation options:

- **Lazy-load** `unbash` via dynamic `import("unbash")` only when an AST rule is encountered. Default `DEFAULT_RULES` would then load `unbash` since `no-heredoc-to-file` etc. would migrate. So this only helps if we keep the existing `test`-form versions as the path-of-default and add AST as opt-in.
- **Peer dep** instead of direct dep. Users `npm install unbash` separately. Awkward for the smooth-onboarding story.
- Just accept the 177 kB. It's small.

Default recommendation: **direct dep, accept the 177 kB.** Lazy-load only if specific user feedback says bundle is a problem.

### A simpler alternative for user pattern rules: `scope`

Full AST helps the most for *built-in* rules where we control the migration. For user-supplied pattern rules in `steering.json`, the same false-positive class can be addressed without any JS code:

```json
{
  "name": "no-foo",
  "tool": "bash",
  "pattern": "\\bfoo\\b",
  "scope": "command"  // ← new
}
```

With `scope: "command"`, the rule pattern is matched against `cmd.name.value + " " + cmd.suffix.values.join(" ")` for each AST `Command` node, instead of the raw input. This automatically excludes quoted strings, heredoc bodies, and comments from the match — because they're not Command nodes.

Valid values:

- `"raw"` (default — today's behavior; matches against the unmodified command string)
- `"command"` (matches per-Command — fixes most false-positives without writing JS)
- `"command-name"` (matches against just `cmd.name.value` — strict command-only)

This gives users in `steering.json` a way to opt into AST-correctness without learning the AST API. The built-in defaults can ship with `scope: "command"` set, fixing the existing-rule false-positives flagged in Motivation without changing the rule format.

**Independent of `testAst`:** `scope` is a preprocessor for pattern rules; `testAst` is a procedural form. They compose — a rule has either pattern + optional scope, or test, or testAst.

### Failure handling

```ts
const script = parse(cmd);
if (script.errors?.length) {
  // Fail open by default. Log via appendEntry for diagnosis.
  pi.appendEntry("steering-parse-error", {
    errors: script.errors,
    command: cmd.slice(0, 200),
    timestamp: new Date().toISOString(),
  });
  return null;  // don't block
}
```

Configurable via `steering.json`:

```json
{
  "parseFailureMode": "fail-open"  // | "fail-closed"
}
```

Default `fail-open` — never block a valid user command because of a parser bug. Document the contract in README.

### Testing strategy

1. **Unit-test each AST helper.** `findCommands` for nested pipelines / AndOr / subshells / function bodies. `getRedirects` across multi-statement scripts. `getFlagValue` for `--flag value`, `--flag=value`, `-f value`, and absent flags.
2. **Each AST-form default rule** needs a fires/allows pair plus the regression cases the current `test`-form rules cover (the Python-heredoc `if x > 80:` false positive especially).
3. **Snapshot tests against a corpus.** Pull a handful of public bash scripts (e.g. from popular npm package.json scripts, common dotfiles) and snapshot their parsed AST shape so we notice if `unbash` updates change semantics under us.
4. **Performance regression test.** Assert that 1000 parses of a representative command set complete under (e.g.) 50ms. Catches anyone accidentally introducing memoization-breaking changes.

### Documentation

README additions:

- "Three rule forms" section: pattern (simple regex), function (any procedural code), AST (`testAst` with parsed Script). Decision tree for which to use when.
- "AST cookbook" section with 4-5 examples:
  1. Block command X regardless of args
  2. Block command X with specific flag values
  3. Block redirects to non-scratch paths
  4. Block heredocs that target source files
  5. Block command X unless `--flag` value matches a pattern (the `review-requires-task-link` shape)
- Migration guide for v0.3.0 procedural rules to AST form.

## Risks

1. **`unbash` maturity.** v3.0.0 is recent; we depend on it staying maintained. **Mitigation:** thin wrapper layer (our exported helpers don't leak `unbash` types into rule authors' code more than necessary, so swap-out is feasible). Also: it's pure TS, ~177 kB; forking is realistic if it dies. The AST surface area we use is small (`Command`, `Redirect`, `Word.value`) so adapting to `sh-syntax` or `web-tree-sitter` later is cheap.

2. **Bundle size growth.** 13 kB gzipped (53 kB minified) for an `npm install`-shipped extension. **Mitigation:** see backward-compat section. Default: just ship it.

3. **Three paradigms.** README needs to clearly steer users: pattern (with optional `scope`) for declarative, `test` for procedural-with-string-input, `testAst` for procedural-with-AST. **Mitigation:** decision tree + cookbook. Most rule authors stop at pattern.

4. **`unbash` AST shape changes between versions.** A v3→v4 bump could break our helpers. **Mitigation:** pin to `^3`, write integration tests that exercise enough surface to catch shape drift early.

5. **AST blindness on string-eval'd commands.** `eval "$(printf 'git push --force')"` parses as an `eval` Command with one DoubleQuoted arg. The AST can't see *into* the string; the inner `git push --force` is opaque. Same for `bash -c "git push --force"`. **Mitigation:** none cleanly; this is a fundamental limit of static parsing. Document it. For high-stakes rules consider also walking string literals with a fallback regex (the current behavior is essentially this fallback).

6. **Parse-error handling drift.** If we default fail-open, a malicious or buggy input can dodge a rule by being unparseable. **Mitigation:** document the contract; offer `fail-closed` for high-stakes rules; specifically *log* every parse error so we notice patterns. (Note: `unbash` is tolerant and rarely produces unparseable output — it returns errors *as data* on a partial AST.)

7. **Implementation cost.** ~3 hours for Phase 4a (deps + helpers + tests), ~3 hours for Phase 4b (rule migration), ~2 hours for docs/cookbook. ~8 hours total. Plus optional ~1 hour for the `scope` preprocessor on pattern rules.

## Relationship to issue #2 / cad0p's fork

Issue #2 ([cad0p/pi-steering-hooks `feat/pr5-walker-producer-unification`](https://github.com/cad0p/pi-steering-hooks)) proposed an AST walker coupled with command-level cwd resolution and a monorepo restructure (sibling `packages/unbash-walker`). I deferred it pending a concrete cwd use case ("do you have a rule today that actually needs command-level cwd resolution and couldn't be expressed with session-level cwd?"). That bar still applies to the cwd feature.

**This PRD is scoped narrower than that proposal.** It justifies AST adoption on **rule-correctness grounds alone** — the existing v0.2.0 defaults false-positive on quoted/comment/heredoc text *today*, demonstrated in <30 LOC. The cwd-resolution feature is a separate question that can ride on top of the AST infrastructure once we have it, *if* a use case materializes.

Explicit non-decisions in this PRD:

- **No monorepo restructure.** Keep `pi-steering-hooks` a single package. Adding `packages/` adds tooling overhead for no current benefit.
- **No new public sub-package** (`unbash-walker` etc.). Internalize the helpers as `lib.ts` exports. Less surface area to support; users who want to AST-walk on their own can `import { parse } from "@samfp/pi-steering-hooks"`.
- **No effective-cwd / per-command cwd resolution** in this PRD. Add later if and only if a specific rule motivates it.

If cad0p's PR is still open at implementation time, we can take the AST helper code and leave the structural changes. Acknowledge the contribution; don't take the design surface.

## Rollout phases

| Phase | Version | Scope |
|---|---|---|
| **4a** | `0.4.0` | Add `unbash` dep. Export `parse` + 6 AST helpers + types. Add `testAst` field to `Rule`. Add unit tests for helpers. **No behavior changes to existing rules.** |
| **4b** | `0.5.0` | Migrate `no-heredoc-to-file`, `no-redirect-source-author`, `no-tee-source` from `test` to `testAst`. Behavior should be identical (regression tests cover this). Net: cleaner code, false-positives structurally impossible. |
| **4c** | `1.0.0` | Stabilize public API. Lock `testAst` and helper names as commitments. Bump to 1.0.0 to signal API stability. |

We can stop after 4a if 4b reveals issues. Or skip 4b entirely and just expose the helpers for downstream rule authors — dogfood it ourselves on the private overlay rules first (`no-git-push`, `review-requires-task-link`) before migrating defaults.

## Open questions

1. **`testAst` vs `test` + `parse()`.** With parse cost at 2–20µs, is the amortization worth a new field? Maybe just have rule authors call `parse()` themselves and skip the extra API. Decide at implementation: count AST rules in `DEFAULT_RULES` first — if ≥3, ship `testAst`; if 1–2, just expose `parse()` and `findCommands()`.

2. **`scope` preprocessor scope (pun intended).** Should `scope: "command"` ship in 0.4.0 alongside the AST helpers, or wait? It's the smaller, JSON-friendly fix that delivers most of the false-positive win for declarative rules. Argument for shipping together: defaults can adopt it immediately. Argument for waiting: requires a parse on every match, which means we're paying the AST cost everywhere even for users who never write a `testAst` rule. **Recommendation: ship together.** The 13kB / sub-20µs cost is paid by the existing defaults adopting it.

3. **Project-specific rules sibling package?** `no-git-push` (push through a project-specific review CLI instead) and `review-requires-task-link` are too opinionated for the generic package. Options:
   - (a) Leave them in the local extension — current state.
   - (b) Document them as README examples but don't ship.
   - (c) Publish a sibling overlay package (private or public) that depends on `@samfp/pi-steering-hooks`.
   - **Recommendation:** (b). Sibling package is over-engineered for a 2-rule overlay; README examples make the point.

4. **`steering.json` → AST?** JSON can't carry functions, so `testAst` rules can only come from code. Should we add a *limited* declarative-AST language to JSON, e.g. `{ "matchCommand": "git", "matchArgs": ["push"], "unless": "..." }`? Probably overkill given that `scope: "command"` already addresses 80% of the user-facing benefit. Defer indefinitely.

5. **Lazy-load vs direct dep.** Decided in Backward compatibility — direct dep, accept 13 kB gzipped. Revisit if user feedback demands.

6. **Memoize parse() within a single tool call?** A single tool-call hook only fires once per command, so memoization at this layer is unnecessary. The `testAst` amortization (parse once, share across rules) is the only relevant case — see open question 1.

7. **Failure mode: `eval "$(...)"` and `bash -c "..."`.** AST is structurally blind to commands assembled at runtime via string interpolation. Document; consider an opt-in deep-walk that also matches inside string literals as a fallback for high-stakes rules (`no-rm-rf-slash` etc., though that one is already trivial regex).

## References

- `unbash` — https://github.com/webpro-nl/unbash
- npm — https://www.npmjs.com/package/unbash
- Issue #2 (cad0p's prior AST-walker proposal): see GitHub issues on this repo
- cad0p's fork with `packages/unbash-walker`: https://github.com/cad0p/pi-steering-hooks/tree/feat/pr5-walker-producer-unification
- Python-heredoc false positive (Phase 1 fix): commit "feat: function-form rules + exported shell/path helpers"
- File-authoring rules (Phase 2): commit "feat: file-authoring guardrails (in-place edits, heredoc-to-file, etc.)"
- "Steering Accuracy Beats Prompts" (the design philosophy this whole package follows): https://strandsagents.com/blog/steering-accuracy-beats-prompts-workflows/
- Prototypes that informed this PRD:
  - In-session POC: 10/11 on `no-git-push` and 10/10 on `review-requires-task-link` against current regex-based test cases, including all known false positives.
  - Subagent research POC (`/tmp/unbash-test/poc.mjs`): head-to-head AST 9/9 vs regex 4/9 on `no-force-push`, demonstrating the existing-default false-positive class.
