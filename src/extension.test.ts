import { before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { DEFAULT_RULES } from "./lib.js";
import steeringHooks from "./index.js";

// Drives the real extension factory through a stub ExtensionAPI, with HOME and
// cwd pointed at a temp dir so the maintainer's own steering.json can't leak in.

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
type Block = { block: boolean; reason: string };
type Mode = ExtensionContext["mode"];

/**
 * `config` is the project steering.json and `globalConfig`, if given, the
 * ~/.pi/agent one. Each is serialised; a string is written verbatim.
 * `mode` is pi's run mode, print by default.
 */
function loadExtension(
	config: unknown,
	{ globalConfig, mode = "print" }: { globalConfig?: unknown; mode?: Mode } = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "steering-ext-"));
	const serialise = (c: unknown) => (typeof c === "string" ? c : JSON.stringify(c));
	writeFileSync(join(dir, "steering.json"), serialise(config));
	if (globalConfig !== undefined) {
		mkdirSync(join(dir, ".pi", "agent"), { recursive: true });
		writeFileSync(join(dir, ".pi", "agent", "steering.json"), serialise(globalConfig));
	}
	const handlers = new Map<string, Handler[]>();
	const entries: Array<{ type: string; data: Record<string, unknown> }> = [];
	const notes: Array<{ message: string; type?: string }> = [];
	const pi = {
		on: (name: string, handler: Handler) => {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		appendEntry: (type: string, data: Record<string, unknown>) => {
			entries.push({ type, data });
		},
	} as unknown as ExtensionAPI;
	// As in pi, hasUI is true in the TUI and in RPC mode.
	const ctx = {
		mode,
		hasUI: mode === "tui" || mode === "rpc",
		ui: {
			notify: (message: string, type?: string) => notes.push({ message, type }),
		},
	};

	// console.error is captured at load, at session start and during tool calls.
	const stderrLines: string[] = [];
	const captureStderr = () =>
		mock.method(console, "error", (msg: unknown) => stderrLines.push(String(msg)));

	const prevCwd = process.cwd();
	const prevHome = process.env.HOME;
	const stderr = captureStderr();
	process.chdir(dir);
	process.env.HOME = dir;
	try {
		steeringHooks(pi);
	} finally {
		process.chdir(prevCwd);
		process.env.HOME = prevHome;
		stderr.mock.restore();
		rmSync(dir, { recursive: true, force: true });
	}
	const toolCall = handlers.get("tool_call") ?? [];
	assert.equal(toolCall.length, 1, "registers exactly one tool_call handler");
	const withStderr = async <T>(fn: () => Promise<T>) => {
		const stderr = captureStderr();
		try {
			return await fn();
		} finally {
			stderr.mock.restore();
		}
	};
	const call = (toolName: string, input: object) =>
		withStderr(() =>
			toolCall[0]({ type: "tool_call", toolName, toolCallId: "t1", input }, ctx),
		);
	const startSession = () =>
		withStderr(async () => {
			for (const h of handlers.get("session_start") ?? []) {
				await h({ type: "session_start", reason: "startup" }, ctx);
			}
		});
	return { call, entries, notes, startSession, stderrLines };
}

describe("extension — edit tool (pi's { path, edits[] } input)", () => {
	let ext: ReturnType<typeof loadExtension>;
	before(() => {
		ext = loadExtension({
			rules: [
				{
					name: "no-lock-edit",
					tool: "edit",
					field: "path",
					pattern: "\\.lock$",
					reason: "don't hand-edit lock files",
				},
			],
		});
	});

	it("blocks a matching path", async () => {
		const result = (await ext.call("edit", {
			path: "yarn.lock",
			edits: [{ oldText: "a", newText: "b" }],
		})) as { block: boolean; reason: string };
		assert.equal(result.block, true);
		assert.match(result.reason, /\[steering:no-lock-edit\]/);
	});

	it("honours an override comment in any edits[].newText", async () => {
		const result = await ext.call("edit", {
			path: "yarn.lock",
			edits: [
				{ oldText: "a", newText: "b" },
				{
					oldText: "c",
					newText: "# steering-override: no-lock-edit — regenerating by hand",
				},
			],
		});
		assert.equal(result, undefined);
		assert.deepEqual(
			ext.entries.map((e) => [e.type, e.data.rule, e.data.reason]),
			[["steering-override", "no-lock-edit", "regenerating by hand"]],
		);
	});

	it("passes a non-matching path", async () => {
		const result = await ext.call("edit", {
			path: "src/index.ts",
			edits: [{ oldText: "a", newText: "b" }],
		});
		assert.equal(result, undefined);
	});
});

describe("extension — bash dispatch and config", () => {
	let ext: ReturnType<typeof loadExtension>;
	before(() => {
		ext = loadExtension({ disable: ["conventional-commits"] });
	});

	it("blocks a default bash rule", async () => {
		const result = (await ext.call("bash", {
			command: "git push --force origin main",
		})) as { block: boolean; reason: string };
		assert.equal(result.block, true);
		assert.match(result.reason, /\[steering:no-force-push\]/);
	});

	it("respects `disable` from steering.json", async () => {
		const result = await ext.call("bash", { command: 'git commit -m "wip"' });
		assert.equal(result, undefined);
	});

	it("ignores tools it has no rules for", async () => {
		const result = await ext.call("read", { path: "/etc/passwd" });
		assert.equal(result, undefined);
	});

	it("reports nothing for a valid config", async () => {
		await ext.startSession();
		assert.deepEqual(ext.notes, []);
		assert.deepEqual(ext.stderrLines, []);
	});
});

// ─── Fail-open on config and rule errors ───────────────────────────

/** The extension still loads, the defaults still block, harmless calls pass. */
async function assertStillWorking(ext: ReturnType<typeof loadExtension>) {
	const forced = (await ext.call("bash", {
		command: "git push --force origin main",
	})) as Block;
	assert.equal(forced?.block, true);
	assert.match(forced.reason, /\[steering:no-force-push\]/);
	assert.equal(await ext.call("bash", { command: "ls -la" }), undefined);
}

/** The error reached a notify("error") and stderr at session_start. */
async function assertSurfaced(
	ext: ReturnType<typeof loadExtension>,
	pattern: RegExp,
) {
	await ext.startSession();
	assert.ok(
		ext.stderrLines.some((l) => pattern.test(l)),
		`stderr: ${JSON.stringify(ext.stderrLines)}`,
	);
	const errors = ext.notes.filter((n) => n.type === "error");
	assert.equal(errors.length, 1, JSON.stringify(ext.notes));
	assert.match(errors[0].message, pattern);
}

describe("extension — fails open on config errors", () => {
	const noCurl = {
		name: "no-curl",
		tool: "bash",
		pattern: "\\bcurl\\b",
		reason: "no curl",
	};

	async function assertNoCurlApplies(ext: ReturnType<typeof loadExtension>) {
		const result = (await ext.call("bash", { command: "curl x.test" })) as Block;
		assert.equal(result?.block, true);
		assert.match(result.reason, /\[steering:no-curl\]/);
	}

	for (const field of ["pattern", "requires", "unless"]) {
		it(`skips a rule with an invalid '${field}' regex`, async () => {
			const bad = { name: "bad-regex", tool: "bash", pattern: "x", reason: "r" };
			const ext = loadExtension({ rules: [{ ...bad, [field]: "(" }, noCurl] });
			await assertStillWorking(ext);
			await assertNoCurlApplies(ext);
			await assertSurfaced(
				ext,
				new RegExp(`Rule "bad-regex" has an invalid '${field}' regex`),
			);
		});
	}

	it("ignores a non-array `rules` and keeps the other fields", async () => {
		const ext = loadExtension({
			disable: ["conventional-commits"],
			rules: noCurl,
		});
		await assertStillWorking(ext);
		assert.equal(await ext.call("bash", { command: 'git commit -m "wip"' }), undefined);
		assert.equal(await ext.call("bash", { command: "curl x.test" }), undefined);
		await assertSurfaced(ext, /'rules' must be an array, got object/);
	});

	it("uses the default rules for a null config", async () => {
		const ext = loadExtension(null);
		await assertStillWorking(ext);
		await assertSurfaced(ext, /Config must be a JSON object, got null/);
	});

	it("skips a rule with neither `pattern` nor `test`", async () => {
		const ext = loadExtension({
			rules: [{ name: "no-body", tool: "bash", reason: "r" }, noCurl],
		});
		await assertStillWorking(ext);
		await assertNoCurlApplies(ext);
		await assertSurfaced(ext, /Rule "no-body" has neither 'pattern' nor 'test'/);
	});

	it("uses the default rules for malformed JSON", async () => {
		const ext = loadExtension('{ "disable": ["no-force-push" ');
		await assertStillWorking(ext);
		await assertSurfaced(ext, /Failed to parse .*steering\.json: .* Using the default rules\.$/);
	});

	it("uses the global config when the project one is malformed", async () => {
		const ext = loadExtension('{ "disable": ["no-force-push" ', {
			globalConfig: { rules: [noCurl] },
		});
		await assertNoCurlApplies(ext);
		await assertStillWorking(ext);
		await assertSurfaced(
			ext,
			/Failed to parse .*steering\.json: .* Using ~\/\.pi\/agent\/steering\.json instead\.$/,
		);
	});

	it("ignores a string `disable`, so every rule stays on", async () => {
		const ext = loadExtension({ disable: "conventional-commits" });
		await assertStillWorking(ext);
		const commit = (await ext.call("bash", { command: 'git commit -m "wip"' })) as Block;
		assert.equal(commit?.block, true);
		assert.match(commit.reason, /\[steering:conventional-commits\]/);
		await assertSurfaced(ext, /"disable" must be an array of rule names; ignoring it/);
		assert.deepEqual(
			ext.notes.map((n) => n.type),
			["error"],
		);
	});
});

/** Function rules only exist in code, so put one that throws ahead of the defaults. */
function loadWithThrowingRule(mode?: Mode) {
	DEFAULT_RULES.unshift({
		name: "throws",
		tool: "bash",
		reason: "r",
		test: () => {
			throw new Error("kaput");
		},
	});
	try {
		return loadExtension({}, { mode });
	} finally {
		DEFAULT_RULES.shift();
	}
}

describe("extension — fails open on a rule that throws", () => {
	let ext: ReturnType<typeof loadExtension>;
	before(() => {
		ext = loadWithThrowingRule();
	});

	it("treats the rule as not matching and still applies the others", async () => {
		await ext.startSession();
		await assertStillWorking(ext);
	});

	it("reports once per rule per session, by notify and on stderr", async () => {
		await ext.call("bash", { command: "ls" });
		const errors = () => ext.notes.filter((n) => n.type === "error");
		assert.equal(errors().length, 1, JSON.stringify(ext.notes));
		assert.match(errors()[0].message, /^\[steering-hooks\] Rule "throws" threw .*kaput/);
		// notify is a no-op in print and json mode, so stderr is the only report there.
		assert.deepEqual(ext.stderrLines, [errors()[0].message]);

		await ext.startSession();
		await ext.call("bash", { command: "ls" });
		assert.equal(errors().length, 2, "a new session reports it again");
		assert.equal(ext.stderrLines.length, 2, JSON.stringify(ext.stderrLines));
	});
});

// ─── Reporting per run mode ────────────────────────────────────────

describe("extension — reports on stderr only outside the TUI", () => {
	const configError = /Config must be a JSON object, got null/;
	const ruleThrew = /^\[steering-hooks\] Rule "throws" threw .*kaput/;
	const errorNotes = (ext: ReturnType<typeof loadExtension>) =>
		ext.notes.filter((n) => n.type === "error").map((n) => n.message);

	it("TUI: a config error is a notification and stderr stays empty", async () => {
		const ext = loadExtension(null, { mode: "tui" });
		await ext.startSession();
		assert.deepEqual(ext.stderrLines, []);
		assert.equal(errorNotes(ext).length, 1, JSON.stringify(ext.notes));
		assert.match(errorNotes(ext)[0], configError);
	});

	it("TUI: a rule that throws is a notification and stderr stays empty", async () => {
		const ext = loadWithThrowingRule("tui");
		await ext.startSession();
		await ext.call("bash", { command: "ls" });
		assert.deepEqual(ext.stderrLines, []);
		assert.equal(errorNotes(ext).length, 1, JSON.stringify(ext.notes));
		assert.match(errorNotes(ext)[0], ruleThrew);
	});

	for (const mode of ["print", "json", "rpc"] as const) {
		it(`${mode}: a config error also reaches stderr`, async () => {
			const ext = loadExtension(null, { mode });
			await ext.startSession();
			assert.equal(ext.stderrLines.length, 1, JSON.stringify(ext.stderrLines));
			assert.match(ext.stderrLines[0], configError);
			assert.deepEqual(errorNotes(ext), ext.stderrLines);
		});

		it(`${mode}: a rule that throws also reaches stderr`, async () => {
			const ext = loadWithThrowingRule(mode);
			await ext.startSession();
			await ext.call("bash", { command: "ls" });
			assert.equal(ext.stderrLines.length, 1, JSON.stringify(ext.stderrLines));
			assert.match(ext.stderrLines[0], ruleThrew);
			assert.deepEqual(errorNotes(ext), ext.stderrLines);
		});
	}
});
