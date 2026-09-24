import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
	type BashRule,
	buildRules,
	buildRuleSet,
	compileRule,
	DEFAULT_RULES,
	evaluateRule,
	extractOverride,
	extractRedirectTargets,
	isScratchPath,
	isSourceFile,
	type Rule,
	SCRATCH_PATH_PREFIXES,
	SOURCE_FILE_EXTENSION_RE,
	stripBashComments,
	stripHeredocBodies,
	stripQuotedStrings,
	testRule,
	type WriteRule,
} from "./lib.js";

// ─── Default rules ─────────────────────────────────────────────────

// ─── File-authoring default rules ───────────────────────────────────────

function defaultRule(name: string): Rule {
	const r = DEFAULT_RULES.find((r) => r.name === name);
	if (!r) throw new Error(`default rule ${name} not found`);
	return r;
}

function fires(rule: Rule, command: string): boolean {
	return evaluateRule(compileRule(rule), { command });
}

describe("default rules — no-sed-inplace", () => {
	const rule = defaultRule("no-sed-inplace");
	it("blocks plain sed -i", () => {
		assert.ok(fires(rule, "sed -i 's/foo/bar/' src/main.ts"));
	});
	it("blocks BSD sed -i ''", () => {
		assert.ok(fires(rule, "sed -i '' 's/x/y/' file.go"));
	});
	it("blocks sed -i.bak", () => {
		assert.ok(fires(rule, "sed -i.bak 's/foo/bar/' file.py"));
	});
	it("allows sed without -i", () => {
		assert.ok(!fires(rule, "sed 's/foo/bar/' file.ts"));
	});
	it("allows sed -n (line print)", () => {
		assert.ok(!fires(rule, "sed -n '1,10p' file.ts"));
	});
	it("allows piped sed", () => {
		assert.ok(!fires(rule, "git diff | sed 's/x/y/'"));
	});
});

describe("default rules — no-perl-inplace", () => {
	const rule = defaultRule("no-perl-inplace");
	it("blocks perl -i", () => {
		assert.ok(fires(rule, "perl -i -pe 's/a/b/' foo.py"));
	});
	it("blocks perl -pi", () => {
		assert.ok(fires(rule, "perl -pi -e 's/a/b/g' file.txt"));
	});
	it("allows plain perl -e", () => {
		assert.ok(!fires(rule, "perl -e 'print 1'"));
	});
});

describe("default rules — no-awk-inplace", () => {
	const rule = defaultRule("no-awk-inplace");
	it("blocks awk -i inplace", () => {
		assert.ok(fires(rule, "awk -i inplace '{print}' file.go"));
	});
	it("blocks gawk -i inplace", () => {
		assert.ok(fires(rule, "gawk -i inplace '{print}' file.go"));
	});
	it("allows plain awk", () => {
		assert.ok(!fires(rule, "awk '{print}' file.txt"));
	});
});

describe("default rules — no-heredoc-to-file", () => {
	const rule = defaultRule("no-heredoc-to-file");

	it("blocks heredoc redirected to a workspace path", () => {
		assert.ok(fires(rule, "cat <<EOF > /home/user/project/foo.ts\nx=1\nEOF"));
		assert.ok(fires(rule, "python3 <<'EOF' > script.py\nprint(1)\nEOF"));
		assert.ok(fires(rule, "cat <<-EOF >> file.ts\n\thello\n\tEOF"));
	});

	it("allows heredoc redirected to scratch dirs", () => {
		assert.ok(!fires(rule, "cat <<EOF > /tmp/foo.ts\nx=1\nEOF"));
		assert.ok(!fires(rule, "cat <<EOF > generated/api.ts\nexport {}\nEOF"));
		assert.ok(!fires(rule, "cat <<EOF > reports/digest.md\n# Report\nEOF"));
	});

	it("does NOT false-positive on `>` inside Python heredoc body (Python heredoc regression)", () => {
		const sessionCmd = `python3 - <<'EOF'
import re
unprocessed = []
if len(unprocessed) > 80:
    print("more")
EOF`;
		assert.ok(!fires(rule, sessionCmd));
	});

	it("does NOT false-positive on `>` inside bash heredoc body", () => {
		const cmd = `bash <<'EOF'
if [ $x -gt 0 ]; then echo big; fi
x=$(echo "a > b")
EOF`;
		assert.ok(!fires(rule, cmd));
	});

	it("allows heredoc piped to another command (no file redirect)", () => {
		assert.ok(!fires(rule, "cat <<EOF | grep foo\nx > y\nEOF"));
	});

	it("handles multiple heredocs — fires when ANY targets a non-scratch file", () => {
		const cmd =
			"cat <<A > /tmp/a.txt\n1\nA\ncat <<B > /home/user/project/x.ts\n2\nB";
		assert.ok(fires(rule, cmd));
	});
});

describe("default rules — no-redirect-source-author", () => {
	const rule = defaultRule("no-redirect-source-author");

	it("blocks echo > source-file", () => {
		assert.ok(fires(rule, "echo 'x' > src/main.ts"));
		assert.ok(fires(rule, "echo 'pkg' > package.json"));
	});

	it("blocks printf > source-file", () => {
		assert.ok(fires(rule, "printf '%s' \"$DATA\" > config.yaml"));
	});

	it("blocks cat-concat to source", () => {
		assert.ok(fires(rule, "cat a.ts b.ts > c.ts"));
	});

	it("blocks append to source", () => {
		assert.ok(fires(rule, "echo 'x' >> /home/user/project/foo.ts"));
	});

	it("allows redirect to /tmp", () => {
		assert.ok(!fires(rule, "echo 'x' > /tmp/foo.ts"));
	});

	it("allows redirect to /dev/null and /dev/stderr", () => {
		assert.ok(!fires(rule, "echo 'log' > /dev/stderr"));
		assert.ok(!fires(rule, "cat file > /dev/null"));
	});

	it("allows redirect to scratch dirs (reports, generated, dist)", () => {
		assert.ok(!fires(rule, "echo '# Report' > reports/foo.md"));
		assert.ok(!fires(rule, "echo 'autogen' > generated/api.ts"));
		assert.ok(!fires(rule, "echo 'pkg' > build/manifest.json"));
	});

	it("allows redirect to non-source extensions", () => {
		assert.ok(!fires(rule, "echo 'foo' > out.txt"));
		assert.ok(!fires(rule, "git log > /home/user/log.txt"));
		assert.ok(!fires(rule, "npm test 2>&1 > test.log"));
	});

	it("does NOT match when there's no echo/printf/cat", () => {
		assert.ok(!fires(rule, "git diff > /home/user/project/foo.patch"));
		assert.ok(!fires(rule, "node tools/codemod.mjs > out/api.ts"));
	});
});

describe("default rules — no-tee-source", () => {
	const rule = defaultRule("no-tee-source");

	it("blocks tee to source file", () => {
		assert.ok(fires(rule, "echo 'x' | tee out.json"));
		assert.ok(fires(rule, "echo 'x' | tee -a config.yml"));
	});

	it("allows tee to non-source", () => {
		assert.ok(!fires(rule, "npm test 2>&1 | tee test.log"));
	});

	it("allows tee to scratch dirs", () => {
		assert.ok(!fires(rule, "echo 'x' | tee /tmp/foo.ts"));
		assert.ok(!fires(rule, "echo 'x' | tee reports/foo.md"));
	});
});

// ─── isSourceFile / extractRedirectTargets helpers ───────────────────

describe("isSourceFile", () => {
	it("recognizes common source extensions", () => {
		assert.ok(isSourceFile("src/main.ts"));
		assert.ok(isSourceFile("src/main.tsx"));
		assert.ok(isSourceFile("foo.py"));
		assert.ok(isSourceFile("App.kt"));
		assert.ok(isSourceFile("infra.tf"));
		assert.ok(isSourceFile("README.md"));
		assert.ok(isSourceFile("config.yaml"));
	});
	it("rejects non-source extensions", () => {
		assert.ok(!isSourceFile("out.txt"));
		assert.ok(!isSourceFile("build.log"));
		assert.ok(!isSourceFile("image.png"));
		assert.ok(!isSourceFile("archive.tar.gz"));
	});
	it("is case-insensitive", () => {
		assert.ok(isSourceFile("FOO.TS"));
		assert.ok(isSourceFile("App.JSON"));
	});
	it("SOURCE_FILE_EXTENSION_RE is exported", () => {
		assert.ok(SOURCE_FILE_EXTENSION_RE instanceof RegExp);
	});
});

describe("extractRedirectTargets", () => {
	it("extracts > and >> targets", () => {
		assert.deepEqual(
			extractRedirectTargets("echo 'x' > foo.ts && echo 'y' >> bar.md"),
			["foo.ts", "bar.md"],
		);
	});
	it("strips surrounding quotes", () => {
		assert.deepEqual(
			extractRedirectTargets("cat <<EOF > 'foo.ts'"),
			["foo.ts"],
		);
	});
	it("skips fd dups", () => {
		assert.deepEqual(extractRedirectTargets("echo 'x' >&2"), []);
		assert.deepEqual(extractRedirectTargets("cmd 2>&1 > out.log"), ["out.log"]);
	});
	it("returns empty for commands without redirects", () => {
		assert.deepEqual(extractRedirectTargets("ls -la"), []);
	});
});

// ─── buildRules invariants ──────────────────────────────────────

describe("DEFAULT_RULES integrity", () => {
	it("all default rules have unique names", () => {
		const names = DEFAULT_RULES.map((r) => r.name);
		assert.equal(new Set(names).size, names.length);
	});
	it("all default rules compile cleanly", () => {
		for (const rule of DEFAULT_RULES) {
			assert.doesNotThrow(() => compileRule(rule));
		}
	});
	it("includes the file-authoring rules added in 0.3.0", () => {
		const names = DEFAULT_RULES.map((r) => r.name);
		for (const expected of [
			"no-sed-inplace",
			"no-perl-inplace",
			"no-awk-inplace",
			"no-heredoc-to-file",
			"no-redirect-source-author",
			"no-tee-source",
		]) {
			assert.ok(names.includes(expected), `missing default rule: ${expected}`);
		}
	});
});

// ─── Existing tests below ────────────────────────────────────

describe("default rules — no-force-push", () => {
	const rule = DEFAULT_RULES.find((r) => r.name === "no-force-push")!;
	it("blocks git push --force", () => {
		assert.ok(testRule(rule, "git push --force origin main"));
	});
	it("allows git push --force-with-lease", () => {
		assert.ok(!testRule(rule, "git push --force-with-lease origin main"));
	});
	it("allows normal git push", () => {
		assert.ok(!testRule(rule, "git push origin main"));
	});
});

describe("default rules — no-hard-reset", () => {
	const rule = DEFAULT_RULES.find((r) => r.name === "no-hard-reset")!;
	it("blocks git reset --hard", () => {
		assert.ok(testRule(rule, "git reset --hard HEAD~1"));
	});
	it("allows git reset --soft", () => {
		assert.ok(!testRule(rule, "git reset --soft HEAD~1"));
	});
});

describe("default rules — no-rm-rf-slash", () => {
	const rule = DEFAULT_RULES.find((r) => r.name === "no-rm-rf-slash")!;
	it("blocks rm -rf /", () => {
		assert.ok(testRule(rule, "rm -rf /"));
	});
	it("blocks rm -rf / with extra flags", () => {
		assert.ok(testRule(rule, "rm -rf / --no-preserve-root"));
	});
	it("allows rm -rf on a safe path", () => {
		assert.ok(!testRule(rule, "rm -rf ./build"));
	});
	it("allows rm -rf on absolute safe path", () => {
		assert.ok(!testRule(rule, "rm -rf /tmp/build"));
	});
});

describe("default rules — conventional-commits", () => {
	const rule = DEFAULT_RULES.find((r) => r.name === "conventional-commits")!;
	it("blocks non-conventional commit", () => {
		assert.ok(testRule(rule, 'git commit -m "updated stuff"'));
	});
	it("allows conventional commit", () => {
		assert.ok(!testRule(rule, 'git commit -m "feat: add new feature"'));
	});
	it("allows scoped conventional commit", () => {
		assert.ok(!testRule(rule, 'git commit -m "fix(auth): handle token expiry"'));
	});
	it("allows breaking change conventional commit", () => {
		assert.ok(!testRule(rule, 'git commit -m "feat!: drop Node 14 support"'));
	});
	it("ignores git commit without -m", () => {
		assert.ok(!testRule(rule, "git commit --amend"));
	});
});

describe("default rules — no-long-running-commands", () => {
	const rule = DEFAULT_RULES.find((r) => r.name === "no-long-running-commands")!;
	it("blocks npm run dev", () => {
		assert.ok(testRule(rule, "npm run dev"));
	});
	it("blocks npm start", () => {
		assert.ok(testRule(rule, "npm start"));
	});
	it("blocks jest --watch", () => {
		assert.ok(testRule(rule, "jest --watch"));
	});
	it("blocks nodemon", () => {
		assert.ok(testRule(rule, "nodemon server.js"));
	});
	it("allows npm run build", () => {
		assert.ok(!testRule(rule, "npm run build"));
	});
	it("allows jest without --watch", () => {
		assert.ok(!testRule(rule, "jest --coverage"));
	});
});

// ─── requires/unless ───────────────────────────────────────────────

describe("requires/unless conditions", () => {
	it("requires condition must also match", () => {
		const rule: BashRule = {
			name: "test",
			tool: "bash",
			field: "command",
			pattern: "\\baws\\s",
			requires: "s3",
			reason: "test",
		};
		assert.ok(testRule(rule, "aws s3 ls"));
		assert.ok(!testRule(rule, "aws ec2 describe-instances"));
	});

	it("unless condition exempts the match", () => {
		const rule: BashRule = {
			name: "test",
			tool: "bash",
			field: "command",
			pattern: "\\baws\\s",
			unless: "--profile",
			reason: "test",
		};
		assert.ok(testRule(rule, "aws s3 ls"));
		assert.ok(!testRule(rule, "aws s3 ls --profile prod"));
	});
});

// ─── Override extraction ───────────────────────────────────────────

describe("override extraction", () => {
	it("extracts override reason with em dash", () => {
		const reason = extractOverride(
			"git push --force # steering-override: no-force-push — deploying hotfix",
			"no-force-push",
		);
		assert.equal(reason, "deploying hotfix");
	});

	it("extracts override reason with en dash", () => {
		const reason = extractOverride(
			"git push --force # steering-override: no-force-push – deploying hotfix",
			"no-force-push",
		);
		assert.equal(reason, "deploying hotfix");
	});

	it("returns null when no override present", () => {
		assert.equal(extractOverride("git push --force", "no-force-push"), null);
	});

	it("returns null for wrong rule name", () => {
		const reason = extractOverride(
			"git push --force # steering-override: other-rule — reason",
			"no-force-push",
		);
		assert.equal(reason, null);
	});

	it("extracts override with // comment syntax", () => {
		const reason = extractOverride(
			'const x = 1;\n// steering-override: no-env-write — needed for config',
			"no-env-write",
		);
		assert.equal(reason, "needed for config");
	});

	it("extracts override with /* */ comment syntax", () => {
		const reason = extractOverride(
			'/* steering-override: no-env-write — needed for config */\nconst x = 1;',
			"no-env-write",
		);
		assert.equal(reason, "needed for config");
	});

	it("extracts override with <!-- --> comment syntax", () => {
		const reason = extractOverride(
			'<!-- steering-override: no-html-edit — fixing layout -->\n<div>hello</div>',
			"no-html-edit",
		);
		assert.equal(reason, "fixing layout");
	});

	it("extracts override from multiline content", () => {
		const content = `line 1
line 2
# steering-override: my-rule — good reason
line 4`;
		assert.equal(extractOverride(content, "my-rule"), "good reason");
	});
});

// ─── Path & shell helpers ──────────────────────────────────────────

describe("isScratchPath", () => {
	it("recognizes /tmp/ and /dev/", () => {
		assert.ok(isScratchPath("/tmp/foo.ts"));
		assert.ok(isScratchPath("/dev/null"));
		assert.ok(isScratchPath("/dev/stderr"));
	});

	it("recognizes top-level build dirs", () => {
		assert.ok(isScratchPath("dist/index.js"));
		assert.ok(isScratchPath("build/manifest.json"));
		assert.ok(isScratchPath("generated/api.ts"));
		assert.ok(isScratchPath("reports/digest.md"));
		assert.ok(isScratchPath("coverage/lcov.info"));
		assert.ok(isScratchPath("target/release/foo"));
		assert.ok(isScratchPath("./.cache/v1.json"));
	});

	it("does NOT match scratch dirs as substrings", () => {
		// `src/generated/x.ts` should NOT bypass — generated isn't top-level.
		assert.ok(!isScratchPath("src/generated/x.ts"));
		assert.ok(!isScratchPath("packages/build/foo.ts"));
		assert.ok(!isScratchPath("my-out/foo.ts"));
	});

	it("rejects normal source paths", () => {
		assert.ok(!isScratchPath("src/main.ts"));
		assert.ok(!isScratchPath("/home/user/project/foo/bar.ts"));
		assert.ok(!isScratchPath("README.md"));
	});

	it("SCRATCH_PATH_PREFIXES is non-empty and immutable-shaped", () => {
		assert.ok(SCRATCH_PATH_PREFIXES.length > 0);
		assert.ok(SCRATCH_PATH_PREFIXES.includes("/tmp/"));
	});
});

describe("stripHeredocBodies", () => {
	it("strips a simple <<EOF body", () => {
		const cmd = "cat <<EOF\nbody line\nEOF";
		const stripped = stripHeredocBodies(cmd);
		assert.ok(!stripped.includes("body line"));
		assert.ok(stripped.includes("<<EOF"));
	});

	it("preserves the opener line including same-line redirects", () => {
		const cmd = "cat <<EOF > /home/user/project/foo.ts\nx=1\nEOF";
		const stripped = stripHeredocBodies(cmd);
		assert.ok(stripped.includes("> /home/user/project/foo.ts"));
		assert.ok(!stripped.includes("x=1"));
	});

	it("handles quoted heredoc terminators (<<'EOF')", () => {
		const cmd = "python3 - <<'EOF'\nif x > 80:\n  pass\nEOF";
		const stripped = stripHeredocBodies(cmd);
		assert.ok(!stripped.includes("if x > 80"));
	});

	it("handles multiple heredocs with different terminators", () => {
		const cmd = "cat <<A\nbody1 with > char\nA\ncat <<B\nbody2\nB";
		const stripped = stripHeredocBodies(cmd);
		assert.ok(!stripped.includes("body1"));
		assert.ok(!stripped.includes("body2"));
	});

	it("doesn't match `EOF` mid-line as a terminator", () => {
		const cmd = "cat <<EOF\nthis line has EOFish text\nactual content\nEOF";
		const stripped = stripHeredocBodies(cmd);
		// Body should be stripped entirely.
		assert.ok(!stripped.includes("EOFish"));
		assert.ok(!stripped.includes("actual content"));
	});
});

describe("stripQuotedStrings", () => {
	it("strips double-quoted strings", () => {
		assert.equal(stripQuotedStrings('echo "hello > world"'), 'echo ""');
	});
	it("strips single-quoted strings", () => {
		assert.equal(stripQuotedStrings("grep '>' file"), "grep '' file");
	});
	it("preserves non-quoted content", () => {
		assert.equal(
			stripQuotedStrings("ls /tmp && echo done"),
			"ls /tmp && echo done",
		);
	});
});

describe("stripBashComments", () => {
	it("strips trailing # comments", () => {
		assert.equal(stripBashComments("ls -la # listing"), "ls -la ");
	});
});

// ─── Function-form rules ───────────────────────────────────────────

describe("function-form rules", () => {
	it("test() runs instead of pattern", () => {
		const rule: BashRule = {
			name: "no-foo",
			tool: "bash",
			reason: "no foo",
			test: ({ command }) => command.includes("foo"),
		};
		const compiled = compileRule(rule);
		assert.ok(evaluateRule(compiled, { command: "echo foo" }));
		assert.ok(!evaluateRule(compiled, { command: "echo bar" }));
	});

	it("test() rules have full input shape", () => {
		const rule: WriteRule = {
			name: "no-secret-write",
			tool: "write",
			reason: "no secret write",
			test: ({ path, content }) =>
				path.endsWith(".env") && content.includes("SECRET"),
		};
		const compiled = compileRule(rule);
		assert.ok(
			evaluateRule(compiled, { path: ".env", content: "SECRET=abc" }),
		);
		assert.ok(
			!evaluateRule(compiled, { path: ".env", content: "FOO=bar" }),
		);
		assert.ok(
			!evaluateRule(compiled, { path: "main.ts", content: "SECRET=abc" }),
		);
	});

	it("rejects rules with both pattern and test", () => {
		const rule: BashRule = {
			name: "bad",
			tool: "bash",
			reason: "bad",
			pattern: "foo",
			test: () => true,
		};
		assert.throws(() => compileRule(rule), /both 'pattern' and 'test'/);
	});

	it("rejects rules with neither pattern nor test", () => {
		const rule: BashRule = {
			name: "bad",
			tool: "bash",
			reason: "bad",
		};
		assert.throws(() => compileRule(rule), /neither 'pattern' nor 'test'/);
	});

	it("testRule throws on function-form rules", () => {
		const rule: BashRule = {
			name: "fn",
			tool: "bash",
			reason: "fn",
			test: () => true,
		};
		assert.throws(() => testRule(rule, "anything"), /only supports pattern-form/);
	});
});

// ─── buildRules ────────────────────────────────────────────────────

describe("buildRules", () => {
	it("includes all defaults by default", () => {
		const compiled = buildRules({});
		assert.equal(compiled.length, DEFAULT_RULES.length);
	});

	it("disables named defaults", () => {
		const compiled = buildRules({ disable: ["no-force-push"] });
		assert.ok(!compiled.find((c) => c.rule.name === "no-force-push"));
	});

	it("appends custom rules", () => {
		const custom: Rule = {
			name: "custom",
			tool: "bash",
			field: "command",
			pattern: "foo",
			reason: "no foo",
		};
		const compiled = buildRules({ rules: [custom] });
		assert.ok(compiled.find((c) => c.rule.name === "custom"));
	});

	it("pre-compiles regexes once", () => {
		const compiled = buildRules({});
		const forcePush = compiled.find((c) => c.rule.name === "no-force-push");
		assert.ok(forcePush?.patternRe instanceof RegExp);
	});

	it("still throws on a malformed rule", () => {
		const bad = { name: "bad", tool: "bash", reason: "r", pattern: "(" } as Rule;
		assert.throws(() => buildRules({ rules: [bad] }), /invalid 'pattern' regex/);
	});
});

describe("buildRuleSet", () => {
	const names = (set: ReturnType<typeof buildRuleSet>) =>
		set.rules.map((c) => c.rule.name);
	const defaults = DEFAULT_RULES.map((r) => r.name);
	const good: Rule = { name: "good", tool: "bash", pattern: "x", reason: "r" };

	it("skips a bad rule, keeps the rest, and reports it", () => {
		const bad = { name: "bad", tool: "bash", reason: "r" } as Rule;
		const set = buildRuleSet({ rules: [bad, null, good] });
		assert.deepEqual(names(set), [...defaults, "good"]);
		assert.equal(set.errors.length, 2);
		assert.match(set.errors[0], /Rule "bad" has neither 'pattern' nor 'test'\. Skipped the rule\./);
		assert.match(set.errors[1], /'rules' entries must be objects, got null/);
	});

	it("falls back to the defaults for a non-object config", () => {
		for (const config of [null, [], "x", 3]) {
			const set = buildRuleSet(config);
			assert.deepEqual(names(set), defaults);
			assert.match(set.errors[0], /Config must be a JSON object/);
		}
	});

	it("ignores a non-array `rules` or `disable`", () => {
		const set = buildRuleSet({ rules: "good", disable: { a: 1 } });
		assert.deepEqual(names(set), defaults);
		assert.equal(set.errors.length, 2);
	});

	it("ignores a string `disable`, so no rule is turned off", () => {
		const set = buildRuleSet({ disable: "no-force-push" });
		assert.deepEqual(names(set), defaults);
		assert.equal(set.errors.length, 1);
		assert.match(set.errors[0], /"disable" must be an array of rule names; ignoring it/);
	});
});

// ─── Write/Edit override scenarios ─────────────────────────────────

describe("write tool override scenarios", () => {
	const noEnvWrite: WriteRule = {
		name: "no-env-write",
		tool: "write",
		field: "content",
		pattern: "SECRET_KEY",
		reason: "no secrets",
	};

	it("write rule triggers on matching content", () => {
		assert.ok(testRule(noEnvWrite, "SECRET_KEY=abc123"));
	});

	it("write override is extractable from content", () => {
		const content =
			"# steering-override: no-env-write — placeholder for testing\nSECRET_KEY=placeholder";
		assert.equal(
			extractOverride(content, "no-env-write"),
			"placeholder for testing",
		);
	});
});

describe("edit tool override scenarios", () => {
	const noProtectedEdit: Rule = {
		name: "no-protected-edit",
		tool: "edit",
		field: "path",
		pattern: "\\.lock$",
		reason: "don't manually edit lock files",
	};

	it("edit rule triggers on matching path", () => {
		assert.ok(testRule(noProtectedEdit, "package-lock.json.lock"));
		assert.ok(!testRule(noProtectedEdit, "src/index.ts"));
	});

	it("edit override is extractable from newText", () => {
		const newText =
			"updated: true\n// steering-override: no-protected-edit — fixing corrupted lock";
		assert.equal(
			extractOverride(newText, "no-protected-edit"),
			"fixing corrupted lock",
		);
	});
});
