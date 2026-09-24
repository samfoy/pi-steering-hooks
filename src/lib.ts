/**
 * pi-steering-hooks — pure logic.
 *
 * This module has no `@earendil-works/pi-coding-agent` peer-dep imports so it
 * can be unit-tested in isolation. The pi-extension entry point lives in
 * `index.ts` and imports from here.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// ─── Tool input shapes ─────────────────────────────────────────────

export interface BashInput {
	command: string;
	timeout?: number;
}

export interface WriteInput {
	path: string;
	content: string;
}

/** Matches pi's EditToolInput: one call can carry several replacements. */
export interface EditInput {
	path: string;
	edits: Array<{ oldText: string; newText: string }>;
}

// ─── Rule types ────────────────────────────────────────────────────

interface CommonRuleFields {
	/** Unique rule identifier. */
	name: string;
	/** Message shown to the agent when the rule blocks. */
	reason: string;
	/** If true, no `# steering-override:` comment can bypass this rule. */
	noOverride?: boolean;
	/** Regex (string) — if it matches the selected `field`, the rule fires. */
	pattern?: string;
	/** Regex that must ALSO match for the rule to fire (AND condition). */
	requires?: string;
	/** Regex exemption — if this matches, the rule does NOT fire. */
	unless?: string;
}

export interface BashRule extends CommonRuleFields {
	tool: "bash";
	field?: "command";
	/**
	 * Procedural test. Mutually exclusive with `pattern`.
	 * Receives the raw bash input. Returns true if the rule fires (block).
	 */
	test?: (input: BashInput) => boolean;
}

export interface WriteRule extends CommonRuleFields {
	tool: "write";
	field?: "path" | "content";
	test?: (input: WriteInput) => boolean;
}

export interface EditRule extends CommonRuleFields {
	tool: "edit";
	field?: "path";
	test?: (input: EditInput) => boolean;
}

export type Rule = BashRule | WriteRule | EditRule;

/**
 * Compiled rule: pattern/requires/unless pre-parsed into RegExp objects so we
 * don't pay regex-compile cost on every tool call.
 */
export interface CompiledRule {
	rule: Rule;
	patternRe?: RegExp;
	requiresRe?: RegExp;
	unlessRe?: RegExp;
}

export interface SteeringConfig {
	/** Disable specific default rules by name. */
	disable?: string[];
	/** Additional custom rules (pattern-form only — JSON can't carry functions). */
	rules?: Rule[];
}

// ─── Path / shell helpers (exported for downstream extensions) ─────

/**
 * Path prefixes treated as scratch / generated output. Redirects into these
 * directories bypass the file-authoring rules — they're for build artifacts,
 * reports, codemod output, temp files, etc.
 *
 * Source files live under `src/`, `lib/`, `app/`, etc. — never these.
 */
export const SCRATCH_PATH_PREFIXES: readonly string[] = [
	"/tmp/",
	"/dev/",
	"dist/",
	"./dist/",
	"build/",
	"./build/",
	"generated/",
	"./generated/",
	"out/",
	"./out/",
	"reports/",
	"./reports/",
	"coverage/",
	"./coverage/",
	"target/",
	"./target/",
	".cache/",
	"./.cache/",
];

/**
 * True if `target` is rooted in a scratch/output directory (top-level prefix
 * only — `src/generated/foo.ts` is NOT considered scratch).
 */
export function isScratchPath(target: string): boolean {
	return SCRATCH_PATH_PREFIXES.some((p) => target.startsWith(p));
}

/**
 * Common source-file extensions the file-authoring rules treat as
 * "author via the write/edit tool, not via shell redirects". Matches at
 * end-of-string, case-insensitive.
 *
 * Exposed so downstream rules / extensions can extend or override.
 */
export const SOURCE_FILE_EXTENSION_RE =
	/\.(ts|tsx|js|jsx|mjs|cjs|py|java|go|rs|rb|sh|zsh|bash|md|markdown|yaml|yml|json|toml|html|htm|css|scss|sass|less|vue|svelte|c|cc|cpp|cxx|h|hh|hpp|cs|kt|kts|swift|php|lua|sql|xml|tf|hcl|gradle|properties|ini|conf|cfg)$/i;

/** True if `path` ends with a recognized source-file extension. */
export function isSourceFile(path: string): boolean {
	return SOURCE_FILE_EXTENSION_RE.test(path);
}

/**
 * Extract all `>` / `>>` redirect targets from a bash command. Strips
 * surrounding quotes and skips fd dups (`&1`, `&2`). Doesn't strip heredoc
 * bodies or quoted strings — callers should pre-process if needed.
 */
export function extractRedirectTargets(cmd: string): string[] {
	const targets: string[] = [];
	for (const m of cmd.matchAll(/>>?\s*([^\s|&;<>()]+)/g)) {
		const target = m[1].replace(/^['"]|['"]$/g, "");
		if (target.startsWith("&")) continue;
		targets.push(target);
	}
	return targets;
}

/**
 * Strip heredoc BODIES from a bash command, preserving the opener line.
 *
 * A heredoc body often contains `>`, `|`, `&` characters that look like shell
 * metacharacters but are part of the embedded script (e.g. Python's
 * `if x > 80:`). Stripping the body before scanning for shell redirects
 * prevents false positives. The opener line is kept because real shell
 * redirects often live there: `cat <<EOF > path/to/file`.
 *
 * Handles `<<EOF`, `<<'EOF'`, `<<"EOF"`, `<<-EOF`, `<<~EOF`. Uses a
 * backreference so each heredoc is paired with its own terminator.
 *
 * Known limitation: doesn't handle `<<-EOF` with leading-tab terminator
 * indentation (would need to also strip leading tabs from terminator match).
 */
export function stripHeredocBodies(cmd: string): string {
	return cmd.replace(
		/(<<[-~]?\s*['"]?(\w+)['"]?[^\n]*\n)[\s\S]*?\n\2\b/g,
		(_, opener) => opener,
	);
}

/**
 * Strip single-quoted and double-quoted strings from a bash command,
 * replacing them with empty quote pairs. Useful before scanning for shell
 * metacharacters that might be inside argument strings (e.g. `grep '>' file`
 * shouldn't trigger a redirect rule).
 *
 * Known limitation: no escape handling — `"a\"b"` will end the match early.
 * Covers common cases where an agent constructs a command with quoted args.
 */
export function stripQuotedStrings(cmd: string): string {
	return cmd.replace(/"[^"]*"/g, '""').replace(/'[^']*'/g, "''");
}

/**
 * Strip `#` comments (rest-of-line) from a bash command. Use AFTER stripping
 * quotes/heredocs so `#` inside strings or heredoc bodies isn't treated as a
 * comment.
 */
export function stripBashComments(cmd: string): string {
	return cmd.replace(/#.*/g, "");
}

// ─── Override extraction ───────────────────────────────────────────

/**
 * Search text for a `steering-override:<rule-name> — <reason>` comment.
 * Supports common comment leaders: `# // /* <!-- -- %% ;;`.
 * Returns the reason string if found, or null.
 */
export function extractOverride(text: string, ruleName: string): string | null {
	// Escape regex special chars in rule name (rule names can contain hyphens
	// which are fine, but be defensive).
	const escapedName = ruleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = new RegExp(
		`(?:#|//|/\\*|<!--|--|%%|;;)\\s*steering-override:\\s*${escapedName}\\s*[—–-]\\s*(.+?)\\s*(?:\\*/|-->)?\\s*$`,
		"im",
	);
	const match = text.match(pattern);
	return match ? match[1].trim() : null;
}

// ─── Rule compilation & evaluation ─────────────────────────────────

/**
 * Pre-compile a rule's regex strings into RegExp objects. Throws if the rule
 * is malformed (both `pattern` and `test`, or neither).
 */
export function compileRule(rule: Rule): CompiledRule {
	const hasPattern = typeof rule.pattern === "string";
	const hasTest = typeof rule.test === "function";

	if (hasPattern && hasTest) {
		throw new Error(
			`[steering-hooks] Rule "${rule.name}" has both 'pattern' and 'test' — use one or the other.`,
		);
	}
	if (!hasPattern && !hasTest) {
		throw new Error(
			`[steering-hooks] Rule "${rule.name}" has neither 'pattern' nor 'test'.`,
		);
	}

	const compiled: CompiledRule = { rule };
	if (rule.pattern) compiled.patternRe = compileRegex(rule, "pattern");
	if (rule.requires) compiled.requiresRe = compileRegex(rule, "requires");
	if (rule.unless) compiled.unlessRe = compileRegex(rule, "unless");
	return compiled;
}

function compileRegex(
	rule: Rule,
	field: "pattern" | "requires" | "unless",
): RegExp {
	try {
		return new RegExp(rule[field] as string);
	} catch (err) {
		throw new Error(
			`[steering-hooks] Rule "${rule.name}" has an invalid '${field}' regex: ${(err as Error).message}`,
		);
	}
}

/**
 * Pick the input field a pattern-form rule should test against.
 * - bash: command (only valid field)
 * - write: path (default) or content
 * - edit: path
 */
function selectField(
	rule: Rule,
	input: BashInput | WriteInput | EditInput,
): string {
	if (rule.tool === "bash") {
		return (input as BashInput).command;
	}
	if (rule.tool === "write") {
		const w = input as WriteInput;
		return rule.field === "content" ? w.content : w.path;
	}
	// edit
	return (input as EditInput).path;
}

/**
 * Evaluate a compiled rule against tool input. Returns true if the rule fires
 * (i.e. the call should be blocked, modulo override checks).
 */
export function evaluateRule(
	compiled: CompiledRule,
	input: BashInput | WriteInput | EditInput,
): boolean {
	const { rule, patternRe, requiresRe, unlessRe } = compiled;

	if (rule.test) {
		// Procedural form. Type-cast is safe because dispatcher matches tool.
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		return (rule.test as (i: any) => boolean)(input);
	}

	const value = selectField(rule, input);
	if (!patternRe || !patternRe.test(value)) return false;
	if (requiresRe && !requiresRe.test(value)) return false;
	if (unlessRe && unlessRe.test(value)) return false;
	return true;
}

/**
 * Backward-compatible test: takes a rule and a single string value (not an
 * input object). For pattern-form rules only. Used by tests and by callers
 * that already extracted the field.
 */
export function testRule(rule: Rule, value: string): boolean {
	if (rule.test) {
		throw new Error(
			`[steering-hooks] testRule(rule, value) only supports pattern-form rules; rule "${rule.name}" uses 'test'.`,
		);
	}
	if (!rule.pattern) return false;
	if (!new RegExp(rule.pattern).test(value)) return false;
	if (rule.requires && !new RegExp(rule.requires).test(value)) return false;
	if (rule.unless && new RegExp(rule.unless).test(value)) return false;
	return true;
}

// ─── Default rules ─────────────────────────────────────────────────

/**
 * Common message appended to file-authoring rule reasons. Explains the two
 * structural escape hatches (script pattern, scratch directory). The
 * one-off override hint is appended separately by the runtime.
 */
const FILE_AUTHORING_ESCAPE_HATCHES =
	" Escape hatches: (a) for multi-file refactors/reports, `write` a script (e.g. `tools/refactor.py`) and run it — subprocess writes are not inspected; (b) redirect into a scratch/output dir (`/tmp/`, `dist/`, `build/`, `generated/`, `out/`, `reports/`, `coverage/`, `target/`, `.cache/`).";

export const DEFAULT_RULES: Rule[] = [
	{
		name: "no-force-push",
		tool: "bash",
		field: "command",
		pattern: "\\bgit\\s+push\\b.*--force(?!-with-lease)",
		reason:
			"Force push rewrites remote history and can destroy teammates' work. Use `git push --force-with-lease` if you must, or better yet, create a new commit.",
	},
	{
		name: "no-hard-reset",
		tool: "bash",
		field: "command",
		pattern: "\\bgit\\s+reset\\s+--hard\\b",
		reason:
			"Hard reset discards uncommitted changes permanently. Use `git stash` to save work first, or `git reset --soft` to keep changes staged.",
	},
	{
		name: "no-rm-rf-slash",
		tool: "bash",
		field: "command",
		pattern: "\\brm\\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\\s+/(?:\\s|$)",
		reason:
			"Recursive force-delete from root is catastrophic. Specify a safe path.",
		noOverride: true,
	},
	{
		name: "conventional-commits",
		tool: "bash",
		field: "command",
		pattern:
			"\\bgit\\s+commit\\b.*-m\\s+[\"'](?!(feat|fix|style|refactor|docs|test|chore|perf|ci|build|revert)(\\(.+\\))?(!)?: )",
		reason:
			"Commit message must use Conventional Commits format: `type(scope): description`. Types: feat, fix, style, refactor, docs, test, chore, perf, ci, build, revert.",
	},
	{
		name: "no-long-running-commands",
		tool: "bash",
		field: "command",
		pattern:
			"\\b(npm\\s+run\\s+dev|npm\\s+start|yarn\\s+start|yarn\\s+dev|npx\\s+.*--watch|webpack\\s+(--watch|serve)|jest\\s+--watch|nodemon|tsc\\s+--watch)\\b",
		reason:
			"Don't run long-running dev servers or watchers from bash — they block the agent. Use the process tool or run it in a separate terminal.",
	},
	// ── File-authoring rules ─────────────────────────────────────────
	// These steer the agent toward the `write` and `edit` tools (which show
	// diffs, run through LSP, and are easier to review) instead of bash
	// commands that author files invisibly.
	//
	// Escape hatches:
	//   (a) Run a script (`python tools/refactor.py`, `bash scripts/gen.sh`)
	//       — subprocess writes are not inspected.
	//   (b) Redirect into a scratch dir (`/tmp/`, `dist/`, `build/`,
	//       `generated/`, `out/`, `reports/`, `coverage/`, `target/`,
	//       `.cache/`) for build artifacts and reports.
	//   (c) Per-command override: `# steering-override: <rule> — <reason>`.
	{
		name: "no-sed-inplace",
		tool: "bash",
		field: "command",
		// Match `sed -i` with optional argument (-i'', -i.bak, -i ' ', etc.).
		pattern: "\\bsed\\b[^|]*\\s-i(?:[\\s'\"]|$|\\.\\w+)",
		reason:
			"Use the `edit` tool for targeted file changes. `sed -i` hides the diff, can silently mismatch, and skips LSP feedback." +
			FILE_AUTHORING_ESCAPE_HATCHES,
	},
	{
		name: "no-perl-inplace",
		tool: "bash",
		field: "command",
		pattern: "\\bperl\\b[^|]*\\s-p?i\\b",
		reason:
			"Use the `edit` tool for targeted file changes. `perl -i` / `perl -pi` rewrites files without showing a diff or running through LSP." +
			FILE_AUTHORING_ESCAPE_HATCHES,
	},
	{
		name: "no-awk-inplace",
		tool: "bash",
		field: "command",
		pattern: "\\b(?:g)?awk\\b[^|]*\\s-i\\s+inplace\\b",
		reason:
			"Use the `edit` tool for targeted file changes. `awk -i inplace` rewrites files without showing a diff." +
			FILE_AUTHORING_ESCAPE_HATCHES,
	},
	{
		name: "no-heredoc-to-file",
		tool: "bash",
		reason:
			"Use the `write` tool to author files or `edit` for targeted changes. Heredoc-to-file (`cat <<EOF > path`, `python <<EOF > path`) hides content from diff review, skips LSP, and is fragile to shell escaping." +
			FILE_AUTHORING_ESCAPE_HATCHES,
		test: ({ command }) => {
			if (!/<<[-~]?\s*['"]?\w+['"]?/.test(command)) return false;
			// Strip heredoc bodies (so embedded `>` chars in the script don't
			// false-positive) and quoted strings (so `grep '>' file` doesn't
			// trigger). Then look for outer-shell redirects to non-scratch paths.
			const cleaned = stripQuotedStrings(stripHeredocBodies(command));
			return extractRedirectTargets(cleaned).some((t) => !isScratchPath(t));
		},
	},
	{
		name: "no-redirect-source-author",
		tool: "bash",
		reason:
			"Use the `write` tool for full-file content or `edit` for targeted changes. `echo|printf|cat … > file.<ext>` skips diff review and LSP feedback." +
			FILE_AUTHORING_ESCAPE_HATCHES,
		test: ({ command }) => {
			if (!/\b(?:echo|printf|cat)\b/.test(command)) return false;
			return extractRedirectTargets(command).some(
				(t) => !isScratchPath(t) && isSourceFile(t),
			);
		},
	},
	{
		name: "no-tee-source",
		tool: "bash",
		reason:
			"Use the `write` tool for full-file content or `edit` for targeted changes. `tee file.<ext>` skips diff review." +
			FILE_AUTHORING_ESCAPE_HATCHES,
		test: ({ command }) => {
			if (!/\btee\b/.test(command)) return false;
			const m = command.match(/\btee\s+(?:-a\s+)?([^\s|&;<>()]+)/);
			if (!m) return false;
			const target = m[1].replace(/^['"]|['"]$/g, "");
			if (isScratchPath(target)) return false;
			return isSourceFile(target);
		},
	},
];

// ─── Config loading ────────────────────────────────────────────────

/**
 * Read steering.json from project root or `~/.pi/agent/`, never throwing.
 * The first file that parses wins; a file that fails to parse is reported in
 * `errors`, with what is used instead, and the next location is tried.
 * `config` is `{}` if none parses. The parsed value is not validated here;
 * `buildRuleSet` does that.
 */
export function readConfig(cwd: string = process.cwd()): {
	config: unknown;
	path?: string;
	errors: string[];
} {
	const candidates = [
		join(cwd, "steering.json"),
		join(process.env.HOME || "", ".pi", "agent", "steering.json"),
	];

	const failures: string[] = [];
	for (const path of candidates) {
		if (existsSync(path)) {
			try {
				const config = JSON.parse(readFileSync(path, "utf-8"));
				// Only the global file can parse after an earlier one failed.
				const errors = failures.map((f) => `${f} Using ~/.pi/agent/steering.json instead.`);
				return { config, path, errors };
			} catch (err) {
				failures.push(`[steering-hooks] Failed to parse ${path}: ${String(err).replace(/\.?$/, ".")}`);
			}
		}
	}
	return { config: {}, errors: failures.map((f) => `${f} Using the default rules.`) };
}

/**
 * Load steering.json from project root or `~/.pi/agent/`. Returns empty config
 * if no file is found or parsing fails; parse failures are logged to stderr.
 */
export function loadConfig(cwd: string = process.cwd()): SteeringConfig {
	const { config, errors } = readConfig(cwd);
	// eslint-disable-next-line no-console
	for (const msg of errors) console.error(msg);
	return config as SteeringConfig;
}

function describeType(value: unknown): string {
	return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

/**
 * Combine default rules + config overrides and pre-compile them, never
 * throwing. A malformed config field or rule is skipped and reported in
 * `errors`; the remaining rules still apply.
 */
export function buildRuleSet(
	config: unknown,
	defaults: Rule[] = DEFAULT_RULES,
): { rules: CompiledRule[]; errors: string[] } {
	const errors: string[] = [];

	const isObject =
		typeof config === "object" && config !== null && !Array.isArray(config);
	if (!isObject) {
		errors.push(
			`[steering-hooks] Config must be a JSON object, got ${describeType(config)}. Using the default rules.`,
		);
	}
	const { disable, rules: custom } = (isObject ? config : {}) as {
		disable?: unknown;
		rules?: unknown;
	};

	// Ignoring a malformed `disable` keeps every rule on, the safe side.
	let disabled: unknown[] = [];
	if (Array.isArray(disable)) {
		disabled = disable;
	} else if (disable !== undefined) {
		errors.push(
			`[steering-hooks] Config "disable" must be an array of rule names; ignoring it (got ${describeType(disable)}).`,
		);
	}

	let customRules: unknown[] = [];
	if (Array.isArray(custom)) {
		customRules = custom;
	} else if (custom !== undefined) {
		errors.push(
			`[steering-hooks] Config 'rules' must be an array, got ${describeType(custom)}. Ignoring it.`,
		);
	}

	const candidates = [
		...defaults.filter((r) => !disabled.includes(r.name)),
		...customRules,
	];
	const rules: CompiledRule[] = [];
	for (const rule of candidates) {
		try {
			if (typeof rule !== "object" || rule === null) {
				throw new Error(
					`[steering-hooks] Config 'rules' entries must be objects, got ${JSON.stringify(rule)}.`,
				);
			}
			rules.push(compileRule(rule as Rule));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			errors.push(`${msg.replace(/\.?$/, ".")} Skipped the rule.`);
		}
	}
	return { rules, errors };
}

/**
 * Combine default rules + config overrides, validate, and pre-compile.
 * Throws on the first malformed field or rule; `buildRuleSet` skips them
 * instead.
 */
export function buildRules(
	config: SteeringConfig,
	defaults: Rule[] = DEFAULT_RULES,
): CompiledRule[] {
	const { rules, errors } = buildRuleSet(config, defaults);
	if (errors.length > 0) throw new Error(errors[0]);
	return rules;
}
