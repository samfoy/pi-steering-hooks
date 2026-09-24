# Changelog

## 0.4.0

0.3.0 was published to npm from a local clone whose commits never reached GitHub, while GitHub
master moved on to the `@earendil-works` namespace. This release reconciles the two: it contains
everything in npm 0.3.0 plus the namespace migration, and fixes what 0.3.0 broke.

### Breaking

- The peer dependency is `@earendil-works/pi-coding-agent`. The 0.3.0 tarball still declared
  `@mariozechner/pi-coding-agent`.
- The `EditInput` type is `{ path, edits: [{ oldText, newText }] }`, matching pi's edit tool.
  The 0.3.0 shape `{ path, oldText, newText }` never matched what pi passes to `tool_call`, so an
  edit `test` rule written against it read `undefined`.

### Fixed

- An override comment in any `edits[].newText` of an `edit` call unblocks the rule again.
  In 0.3.0, edit overrides never worked (0.2.0 handled them correctly).
- `import { ... } from "@samfp/pi-steering-hooks"`, as documented in the README, works. 0.3.0 had
  no `main`, so every import failed with `ERR_MODULE_NOT_FOUND`. `types` points at the shipped
  `src/index.ts`.
- `pi install git:github.com/samfoy/pi-steering-hooks` works. `dist/` is committed and the build
  runs on `prepack` instead of `prepare`, which needed esbuild when dev dependencies are omitted.
- The README's install command is `pi install npm:@samfp/pi-steering-hooks`. It lacked the `npm:`
  source prefix.
- A broken `steering.json` no longer stops pi from starting. Before, the extension threw at load
  and pi exited 1. Now a rule with an invalid `pattern`, `requires` or `unless` regex, or with
  neither `pattern` nor `test`, is skipped; a `rules` that isn't an array, a `disable` that is
  neither an array nor a string (for a string, see Changed), a config that isn't an object (such
  as `null`), and malformed JSON are ignored. The other rules still apply, and each problem is
  shown as a notification at session start and, outside the interactive TUI, printed to stderr.
  A malformed project `steering.json` still falls back to `~/.pi/agent/steering.json`, and the
  message now says which config is used instead.
- A rule that throws while it is evaluated is treated as not matching, and reported the same way
  once per rule per session. Before, the exception escaped the `tool_call` handler, and pi blocks
  any tool call whose handler throws.

### Added

- `buildRuleSet` and `readConfig`, the non-throwing forms of `buildRules` and `loadConfig` that the
  extension uses. They return the problems they found instead of throwing or logging them.

### Changed

- A string `disable`, such as `"disable": "no-force-push"`, is now reported instead of silently
  ignored. As in 0.3.0 it turns off no rule; `disable` must be an array of rule names.
- Tests are no longer in the npm tarball. `CHANGELOG.md` is.
- `engines.node` is `>=22.19.0`, pi's own minimum.
- CI runs typecheck, tests and build, and checks that the committed `dist/` is up to date.
  Releases publish through npm trusted publishing.

### Known issues (unchanged since 0.3.0)

- `no-force-push` doesn't catch `git push -f`, and `no-rm-rf-slash` doesn't catch `rm -rf ~`.
- The command scanning isn't quote-aware, so some harmless commands are blocked:
  `echo "a -> b.md"` (`no-redirect-source-author`), `echo $((1<<4)) > f` (`no-heredoc-to-file`
  reads `<<4` as a heredoc), and `git commit -m "$(cat <<'EOF' … EOF)"` (`conventional-commits`
  sees `$(` rather than the message).
- Heredoc stripping is quadratic in the number of `<<` openers that have no terminator; 8,000 of
  them take about 0.6 s.
- A `steering.json` in the project root replaces the global one entirely, with no trust check, so
  a cloned repository can disable every default rule.

## 0.3.0 (npm only, 2026-05-29)

Published from a local clone. Its source first reached GitHub with 0.4.0.

### Added

- Function-form rules: `test: (input) => boolean` as an alternative to `pattern`. They can only be
  defined in code, since `steering.json` can't hold functions. `compileRule` throws if a rule has both
  forms or neither.
- Six file-authoring default rules that steer the agent toward the `write` and `edit` tools:
  `no-sed-inplace`, `no-perl-inplace`, `no-awk-inplace`, `no-heredoc-to-file`,
  `no-redirect-source-author` and `no-tee-source`. Script runs and redirects into scratch
  directories (`/tmp/`, `dist/`, `build/`, ...) are exempt. These rules block commands that
  0.2.0 allowed. Disable any of them with `"disable"` in `steering.json`.
- Exported helpers for downstream extensions: rule types, `DEFAULT_RULES`, `compileRule`,
  `buildRules`, `evaluateRule`, `testRule`, `extractOverride`, `loadConfig`, `isScratchPath`,
  `isSourceFile`, `extractRedirectTargets`, `stripHeredocBodies`, `stripQuotedStrings` and
  `stripBashComments`. They weren't importable until 0.4.0.

### Changed

- Rule regexes are compiled once at load instead of on every tool call.
- Rule names are regex-escaped when matching override comments.
- pi loads a prebuilt `dist/index.js` instead of transpiling `src/` with jiti on every start.

### Known issues (fixed in 0.4.0)

- Override comments on `edit` calls were ignored.
- The package still peered on `@mariozechner/pi-coding-agent`.
- The documented programmatic import failed.

## GitHub master after 0.2.0 (never published on its own)

- Migrated from `@mariozechner/*` to `@earendil-works/*` (shipped in 0.4.0).
- Removed the release-please workflow.

## 0.2.0 (2026-04-21)

### Fixed

- `no-force-push` allows `git push --force-with-lease`.
- Overrides work for `write` (comment in the file content) and `edit` (comment in an edit's
  `newText`), not only for `bash`.
