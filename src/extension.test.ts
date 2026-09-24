import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import steeringHooks from "./index.js";

// Drives the real extension factory through a stub ExtensionAPI, with HOME and
// cwd pointed at a temp dir so the maintainer's own steering.json can't leak in.

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function loadExtension(config: object) {
	const dir = mkdtempSync(join(tmpdir(), "steering-ext-"));
	writeFileSync(join(dir, "steering.json"), JSON.stringify(config));
	const handlers: Handler[] = [];
	const entries: Array<{ type: string; data: Record<string, unknown> }> = [];
	const pi = {
		on: (name: string, handler: Handler) => {
			if (name === "tool_call") handlers.push(handler);
		},
		appendEntry: (type: string, data: Record<string, unknown>) => {
			entries.push({ type, data });
		},
	} as unknown as ExtensionAPI;

	const prevCwd = process.cwd();
	const prevHome = process.env.HOME;
	process.chdir(dir);
	process.env.HOME = dir;
	try {
		steeringHooks(pi);
	} finally {
		process.chdir(prevCwd);
		process.env.HOME = prevHome;
		rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(handlers.length, 1, "registers exactly one tool_call handler");
	const call = (toolName: string, input: object) =>
		handlers[0]({ type: "tool_call", toolName, toolCallId: "t1", input }, {});
	return { call, entries };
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
});
