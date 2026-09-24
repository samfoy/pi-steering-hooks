/**
 * pi-steering-hooks — pi-extension entry point.
 *
 * Wires the pure logic in `lib.ts` into pi's `tool_call` hook. Re-exports
 * the public API so consumers can `import { Rule, isScratchPath, ... }`
 * directly from `@samfp/pi-steering-hooks`.
 *
 * Inspired by: https://strandsagents.com/blog/steering-accuracy-beats-prompts-workflows/
 *
 * Configuration:
 *   Place a `steering.json` in your project root or ~/.pi/agent/ to
 *   add custom rules or disable defaults. See README for format.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";

import {
	type BashInput,
	buildRuleSet,
	type CompiledRule,
	type EditInput,
	evaluateRule,
	extractOverride,
	readConfig,
	type WriteInput,
} from "./lib.js";

// Re-export public API so downstream extensions / tooling can build on top.
export {
	type BashInput,
	type BashRule,
	buildRules,
	buildRuleSet,
	compileRule,
	type CompiledRule,
	DEFAULT_RULES,
	type EditInput,
	type EditRule,
	evaluateRule,
	extractOverride,
	extractRedirectTargets,
	isScratchPath,
	isSourceFile,
	loadConfig,
	readConfig,
	type Rule,
	SCRATCH_PATH_PREFIXES,
	SOURCE_FILE_EXTENSION_RE,
	type SteeringConfig,
	stripBashComments,
	stripHeredocBodies,
	stripQuotedStrings,
	testRule,
	type WriteInput,
	type WriteRule,
} from "./lib.js";

// ─── Extension entry point ─────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	// Config problems fail open: a bad field or rule is skipped and reported,
	// and every other rule still applies.
	const loaded = readConfig();
	const built = buildRuleSet(loaded.config);
	const where = loaded.path ? ` (${loaded.path})` : "";
	const errors = [...loaded.errors, ...built.errors.map((e) => e + where)];

	// Rules whose evaluation threw this session, so each is reported once.
	const reported = new Set<string>();

	// notify is a no-op in print and json mode, so stderr reports there too. In the
	// TUI, notify shows the message and a raw stderr write would corrupt the screen.
	const report = (ctx: ExtensionContext, msg: string) => {
		ctx.ui.notify(msg, "error");
		// eslint-disable-next-line no-console
		if (ctx.mode !== "tui") console.error(msg);
	};

	pi.on("session_start", async (_event, ctx) => {
		reported.clear();
		if (errors.length > 0) report(ctx, errors.join("\n"));
	});

	pi.on("tool_call", async (event, ctx) => {
		const fires: Evaluate = (compiled, input) => {
			try {
				return evaluateRule(compiled, input);
			} catch (err) {
				const { name } = compiled.rule;
				if (!reported.has(name)) {
					reported.add(name);
					report(
						ctx,
						`[steering-hooks] Rule "${name}" threw and is treated as not matching: ${err}`,
					);
				}
				return false;
			}
		};
		for (const compiled of built.rules) {
			const result = await checkRule(pi, compiled, event, fires);
			if (result) return result;
		}
	});
}

interface BlockResult {
	block: true;
	reason: string;
}

type Evaluate = (
	compiled: CompiledRule,
	input: BashInput | WriteInput | EditInput,
) => boolean;

/**
 * Evaluate a single compiled rule against the event. Returns a block result
 * if the rule fires and isn't overridden; null otherwise.
 */
async function checkRule(
	pi: ExtensionAPI,
	compiled: CompiledRule,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	event: any,
	fires: Evaluate,
): Promise<BlockResult | null> {
	const { rule } = compiled;

	if (rule.tool === "bash" && isToolCallEventType("bash", event)) {
		const input = event.input;
		if (!fires(compiled, input)) return null;

		if (!rule.noOverride) {
			const reason = extractOverride(input.command, rule.name);
			if (reason) {
				pi.appendEntry("steering-override", {
					rule: rule.name,
					reason,
					command: input.command,
					timestamp: new Date().toISOString(),
				});
				return null;
			}
		}

		return makeBlock(rule);
	}

	if (rule.tool === "write" && isToolCallEventType("write", event)) {
		const input = event.input;
		if (!fires(compiled, input)) return null;

		if (!rule.noOverride) {
			const reason = extractOverride(input.content || "", rule.name);
			if (reason) {
				pi.appendEntry("steering-override", {
					rule: rule.name,
					reason,
					path: input.path,
					timestamp: new Date().toISOString(),
				});
				return null;
			}
		}

		return makeBlock(rule, "write");
	}

	if (rule.tool === "edit" && isToolCallEventType("edit", event)) {
		const input = event.input;
		if (!fires(compiled, input)) return null;

		if (!rule.noOverride) {
			const newText = Array.isArray(input.edits)
				? input.edits.map((e) => e.newText || "").join("\n")
				: "";
			const reason = extractOverride(newText, rule.name);
			if (reason) {
				pi.appendEntry("steering-override", {
					rule: rule.name,
					reason,
					path: input.path,
					timestamp: new Date().toISOString(),
				});
				return null;
			}
		}

		return makeBlock(rule, "edit");
	}

	return null;
}

function makeBlock(
	rule: { name: string; reason: string; noOverride?: boolean },
	tool: "bash" | "write" | "edit" = "bash",
): BlockResult {
	let hint = "";
	if (!rule.noOverride) {
		const target =
			tool === "bash"
				? `# steering-override: ${rule.name} — <reason>`
				: tool === "write"
					? `// steering-override: ${rule.name} — <reason>`
					: `// steering-override: ${rule.name} — <reason>`;
		const where =
			tool === "bash"
				? "retry with"
				: tool === "write"
					? "include a comment in the file content:"
					: "include a comment in the edit's newText:";
		hint = ` To override, ${where} ${target}`;
	}
	return {
		block: true,
		reason: `[steering:${rule.name}] ${rule.reason}${hint}`,
	};
}
