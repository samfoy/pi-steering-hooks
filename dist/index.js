// src/index.ts
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";

// src/lib.ts
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
var SCRATCH_PATH_PREFIXES = [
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
  "./.cache/"
];
function isScratchPath(target) {
  return SCRATCH_PATH_PREFIXES.some((p) => target.startsWith(p));
}
var SOURCE_FILE_EXTENSION_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|java|go|rs|rb|sh|zsh|bash|md|markdown|yaml|yml|json|toml|html|htm|css|scss|sass|less|vue|svelte|c|cc|cpp|cxx|h|hh|hpp|cs|kt|kts|swift|php|lua|sql|xml|tf|hcl|gradle|properties|ini|conf|cfg)$/i;
function isSourceFile(path) {
  return SOURCE_FILE_EXTENSION_RE.test(path);
}
function extractRedirectTargets(cmd) {
  const targets = [];
  for (const m of cmd.matchAll(/>>?\s*([^\s|&;<>()]+)/g)) {
    const target = m[1].replace(/^['"]|['"]$/g, "");
    if (target.startsWith("&")) continue;
    targets.push(target);
  }
  return targets;
}
function stripHeredocBodies(cmd) {
  return cmd.replace(
    /(<<[-~]?\s*['"]?(\w+)['"]?[^\n]*\n)[\s\S]*?\n\2\b/g,
    (_, opener) => opener
  );
}
function stripQuotedStrings(cmd) {
  return cmd.replace(/"[^"]*"/g, '""').replace(/'[^']*'/g, "''");
}
function stripBashComments(cmd) {
  return cmd.replace(/#.*/g, "");
}
function extractOverride(text, ruleName) {
  const escapedName = ruleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(?:#|//|/\\*|<!--|--|%%|;;)\\s*steering-override:\\s*${escapedName}\\s*[\u2014\u2013-]\\s*(.+?)\\s*(?:\\*/|-->)?\\s*$`,
    "im"
  );
  const match = text.match(pattern);
  return match ? match[1].trim() : null;
}
function compileRule(rule) {
  const hasPattern = typeof rule.pattern === "string";
  const hasTest = typeof rule.test === "function";
  if (hasPattern && hasTest) {
    throw new Error(
      `[steering-hooks] Rule "${rule.name}" has both 'pattern' and 'test' \u2014 use one or the other.`
    );
  }
  if (!hasPattern && !hasTest) {
    throw new Error(
      `[steering-hooks] Rule "${rule.name}" has neither 'pattern' nor 'test'.`
    );
  }
  const compiled = { rule };
  if (rule.pattern) compiled.patternRe = compileRegex(rule, "pattern");
  if (rule.requires) compiled.requiresRe = compileRegex(rule, "requires");
  if (rule.unless) compiled.unlessRe = compileRegex(rule, "unless");
  return compiled;
}
function compileRegex(rule, field) {
  try {
    return new RegExp(rule[field]);
  } catch (err) {
    throw new Error(
      `[steering-hooks] Rule "${rule.name}" has an invalid '${field}' regex: ${err.message}`
    );
  }
}
function selectField(rule, input) {
  if (rule.tool === "bash") {
    return input.command;
  }
  if (rule.tool === "write") {
    const w = input;
    return rule.field === "content" ? w.content : w.path;
  }
  return input.path;
}
function evaluateRule(compiled, input) {
  const { rule, patternRe, requiresRe, unlessRe } = compiled;
  if (rule.test) {
    return rule.test(input);
  }
  const value = selectField(rule, input);
  if (!patternRe || !patternRe.test(value)) return false;
  if (requiresRe && !requiresRe.test(value)) return false;
  if (unlessRe && unlessRe.test(value)) return false;
  return true;
}
function testRule(rule, value) {
  if (rule.test) {
    throw new Error(
      `[steering-hooks] testRule(rule, value) only supports pattern-form rules; rule "${rule.name}" uses 'test'.`
    );
  }
  if (!rule.pattern) return false;
  if (!new RegExp(rule.pattern).test(value)) return false;
  if (rule.requires && !new RegExp(rule.requires).test(value)) return false;
  if (rule.unless && new RegExp(rule.unless).test(value)) return false;
  return true;
}
var FILE_AUTHORING_ESCAPE_HATCHES = " Escape hatches: (a) for multi-file refactors/reports, `write` a script (e.g. `tools/refactor.py`) and run it \u2014 subprocess writes are not inspected; (b) redirect into a scratch/output dir (`/tmp/`, `dist/`, `build/`, `generated/`, `out/`, `reports/`, `coverage/`, `target/`, `.cache/`).";
var DEFAULT_RULES = [
  {
    name: "no-force-push",
    tool: "bash",
    field: "command",
    pattern: "\\bgit\\s+push\\b.*--force(?!-with-lease)",
    reason: "Force push rewrites remote history and can destroy teammates' work. Use `git push --force-with-lease` if you must, or better yet, create a new commit."
  },
  {
    name: "no-hard-reset",
    tool: "bash",
    field: "command",
    pattern: "\\bgit\\s+reset\\s+--hard\\b",
    reason: "Hard reset discards uncommitted changes permanently. Use `git stash` to save work first, or `git reset --soft` to keep changes staged."
  },
  {
    name: "no-rm-rf-slash",
    tool: "bash",
    field: "command",
    pattern: "\\brm\\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\\s+/(?:\\s|$)",
    reason: "Recursive force-delete from root is catastrophic. Specify a safe path.",
    noOverride: true
  },
  {
    name: "conventional-commits",
    tool: "bash",
    field: "command",
    pattern: `\\bgit\\s+commit\\b.*-m\\s+["'](?!(feat|fix|style|refactor|docs|test|chore|perf|ci|build|revert)(\\(.+\\))?(!)?: )`,
    reason: "Commit message must use Conventional Commits format: `type(scope): description`. Types: feat, fix, style, refactor, docs, test, chore, perf, ci, build, revert."
  },
  {
    name: "no-long-running-commands",
    tool: "bash",
    field: "command",
    pattern: "\\b(npm\\s+run\\s+dev|npm\\s+start|yarn\\s+start|yarn\\s+dev|npx\\s+.*--watch|webpack\\s+(--watch|serve)|jest\\s+--watch|nodemon|tsc\\s+--watch)\\b",
    reason: "Don't run long-running dev servers or watchers from bash \u2014 they block the agent. Use the process tool or run it in a separate terminal."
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
    pattern: `\\bsed\\b[^|]*\\s-i(?:[\\s'"]|$|\\.\\w+)`,
    reason: "Use the `edit` tool for targeted file changes. `sed -i` hides the diff, can silently mismatch, and skips LSP feedback." + FILE_AUTHORING_ESCAPE_HATCHES
  },
  {
    name: "no-perl-inplace",
    tool: "bash",
    field: "command",
    pattern: "\\bperl\\b[^|]*\\s-p?i\\b",
    reason: "Use the `edit` tool for targeted file changes. `perl -i` / `perl -pi` rewrites files without showing a diff or running through LSP." + FILE_AUTHORING_ESCAPE_HATCHES
  },
  {
    name: "no-awk-inplace",
    tool: "bash",
    field: "command",
    pattern: "\\b(?:g)?awk\\b[^|]*\\s-i\\s+inplace\\b",
    reason: "Use the `edit` tool for targeted file changes. `awk -i inplace` rewrites files without showing a diff." + FILE_AUTHORING_ESCAPE_HATCHES
  },
  {
    name: "no-heredoc-to-file",
    tool: "bash",
    reason: "Use the `write` tool to author files or `edit` for targeted changes. Heredoc-to-file (`cat <<EOF > path`, `python <<EOF > path`) hides content from diff review, skips LSP, and is fragile to shell escaping." + FILE_AUTHORING_ESCAPE_HATCHES,
    test: ({ command }) => {
      if (!/<<[-~]?\s*['"]?\w+['"]?/.test(command)) return false;
      const cleaned = stripQuotedStrings(stripHeredocBodies(command));
      return extractRedirectTargets(cleaned).some((t) => !isScratchPath(t));
    }
  },
  {
    name: "no-redirect-source-author",
    tool: "bash",
    reason: "Use the `write` tool for full-file content or `edit` for targeted changes. `echo|printf|cat \u2026 > file.<ext>` skips diff review and LSP feedback." + FILE_AUTHORING_ESCAPE_HATCHES,
    test: ({ command }) => {
      if (!/\b(?:echo|printf|cat)\b/.test(command)) return false;
      return extractRedirectTargets(command).some(
        (t) => !isScratchPath(t) && isSourceFile(t)
      );
    }
  },
  {
    name: "no-tee-source",
    tool: "bash",
    reason: "Use the `write` tool for full-file content or `edit` for targeted changes. `tee file.<ext>` skips diff review." + FILE_AUTHORING_ESCAPE_HATCHES,
    test: ({ command }) => {
      if (!/\btee\b/.test(command)) return false;
      const m = command.match(/\btee\s+(?:-a\s+)?([^\s|&;<>()]+)/);
      if (!m) return false;
      const target = m[1].replace(/^['"]|['"]$/g, "");
      if (isScratchPath(target)) return false;
      return isSourceFile(target);
    }
  }
];
function readConfig(cwd = process.cwd()) {
  const candidates = [
    join(cwd, "steering.json"),
    join(process.env.HOME || "", ".pi", "agent", "steering.json")
  ];
  const errors = [];
  for (const path of candidates) {
    if (existsSync(path)) {
      try {
        return { config: JSON.parse(readFileSync(path, "utf-8")), path, errors };
      } catch (err) {
        errors.push(`[steering-hooks] Failed to parse ${path}: ${err}`);
      }
    }
  }
  return { config: {}, errors };
}
function loadConfig(cwd = process.cwd()) {
  const { config, errors } = readConfig(cwd);
  for (const msg of errors) console.error(msg);
  return config;
}
function describeType(value) {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}
function buildRuleSet(config, defaults = DEFAULT_RULES) {
  const errors = [];
  const warnings = [];
  const isObject = typeof config === "object" && config !== null && !Array.isArray(config);
  if (!isObject) {
    errors.push(
      `[steering-hooks] Config must be a JSON object, got ${describeType(config)}. Using the default rules.`
    );
  }
  const { disable, rules: custom } = isObject ? config : {};
  let disabled = [];
  if (Array.isArray(disable)) {
    disabled = disable;
  } else if (typeof disable === "string") {
    warnings.push(
      `[steering-hooks] Config 'disable' should be an array; treating "${disable}" as ["${disable}"].`
    );
    disabled = [disable];
  } else if (disable !== void 0) {
    errors.push(
      `[steering-hooks] Config 'disable' must be an array, got ${describeType(disable)}. Ignoring it.`
    );
  }
  let customRules = [];
  if (Array.isArray(custom)) {
    customRules = custom;
  } else if (custom !== void 0) {
    errors.push(
      `[steering-hooks] Config 'rules' must be an array, got ${describeType(custom)}. Ignoring it.`
    );
  }
  const candidates = [
    ...defaults.filter((r) => !disabled.includes(r.name)),
    ...customRules
  ];
  const rules = [];
  for (const rule of candidates) {
    try {
      if (typeof rule !== "object" || rule === null) {
        throw new Error(
          `[steering-hooks] Config 'rules' entries must be objects, got ${JSON.stringify(rule)}.`
        );
      }
      rules.push(compileRule(rule));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${msg.replace(/\.?$/, ".")} Skipped the rule.`);
    }
  }
  return { rules, errors, warnings };
}
function buildRules(config, defaults = DEFAULT_RULES) {
  const { rules, errors } = buildRuleSet(config, defaults);
  if (errors.length > 0) throw new Error(errors[0]);
  return rules;
}

// src/index.ts
function index_default(pi) {
  const loaded = readConfig();
  const built = buildRuleSet(loaded.config);
  const where = loaded.path ? ` (${loaded.path})` : "";
  const errors = [...loaded.errors, ...built.errors.map((e) => e + where)];
  const warnings = built.warnings.map((w) => w + where);
  for (const msg of [...errors, ...warnings]) console.error(msg);
  const reported = /* @__PURE__ */ new Set();
  pi.on("session_start", async (_event, ctx) => {
    reported.clear();
    if (errors.length > 0) ctx.ui.notify(errors.join("\n"), "error");
    if (warnings.length > 0) ctx.ui.notify(warnings.join("\n"), "warning");
  });
  pi.on("tool_call", async (event, ctx) => {
    const fires = (compiled, input) => {
      try {
        return evaluateRule(compiled, input);
      } catch (err) {
        const { name } = compiled.rule;
        if (!reported.has(name)) {
          reported.add(name);
          ctx.ui.notify(
            `[steering-hooks] Rule "${name}" threw and is treated as not matching: ${err}`,
            "error"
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
async function checkRule(pi, compiled, event, fires) {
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
          timestamp: (/* @__PURE__ */ new Date()).toISOString()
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
          timestamp: (/* @__PURE__ */ new Date()).toISOString()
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
      const newText = Array.isArray(input.edits) ? input.edits.map((e) => e.newText || "").join("\n") : "";
      const reason = extractOverride(newText, rule.name);
      if (reason) {
        pi.appendEntry("steering-override", {
          rule: rule.name,
          reason,
          path: input.path,
          timestamp: (/* @__PURE__ */ new Date()).toISOString()
        });
        return null;
      }
    }
    return makeBlock(rule, "edit");
  }
  return null;
}
function makeBlock(rule, tool = "bash") {
  let hint = "";
  if (!rule.noOverride) {
    const target = tool === "bash" ? `# steering-override: ${rule.name} \u2014 <reason>` : tool === "write" ? `// steering-override: ${rule.name} \u2014 <reason>` : `// steering-override: ${rule.name} \u2014 <reason>`;
    const where = tool === "bash" ? "retry with" : tool === "write" ? "include a comment in the file content:" : "include a comment in the edit's newText:";
    hint = ` To override, ${where} ${target}`;
  }
  return {
    block: true,
    reason: `[steering:${rule.name}] ${rule.reason}${hint}`
  };
}
export {
  DEFAULT_RULES,
  SCRATCH_PATH_PREFIXES,
  SOURCE_FILE_EXTENSION_RE,
  buildRuleSet,
  buildRules,
  compileRule,
  index_default as default,
  evaluateRule,
  extractOverride,
  extractRedirectTargets,
  isScratchPath,
  isSourceFile,
  loadConfig,
  readConfig,
  stripBashComments,
  stripHeredocBodies,
  stripQuotedStrings,
  testRule
};
//# sourceMappingURL=index.js.map
