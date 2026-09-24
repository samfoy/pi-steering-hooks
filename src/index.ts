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

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";

import {
	buildRules,
	type CompiledRule,
	evaluateRule,
	extractOverride,
	loadConfig,
} from "./lib.js";

// Re-export public API so downstream extensions / tooling can build on top.
export {
	type BashInput,
	type BashRule,
	buildRules,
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
	const config = loadConfig();
	const rules = buildRules(config);

	pi.on("tool_call", async (event, _ctx) => {
		for (const compiled of rules) {
			const result = await checkRule(pi, compiled, event);
			if (result) return result;
		}
	});
}

interface BlockResult {
	block: true;
	reason: string;
}

/**
 * Evaluate a single compiled rule against the event. Returns a block result
 * if the rule fires and isn't overridden; null otherwise.
 */
async function checkRule(
	pi: ExtensionAPI,
	compiled: CompiledRule,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	event: any,
): Promise<BlockResult | null> {
	const { rule } = compiled;

	if (rule.tool === "bash" && isToolCallEventType("bash", event)) {
		const input = event.input;
		if (!evaluateRule(compiled, input)) return null;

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
		if (!evaluateRule(compiled, input)) return null;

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
		if (!evaluateRule(compiled, input)) return null;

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
