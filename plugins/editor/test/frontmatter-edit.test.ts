import assert from "node:assert/strict";
import { it } from "node:test";
import { parseMarkdownFrontmatter } from "../frontmatter.ts";
import {
	applyFrontmatterEdit,
	type FrontmatterEdit,
	frontmatterDateInputValue,
	frontmatterDatetimeInputValue,
	mergeFrontmatterDatetimeInput,
	parseEditableFrontmatter,
} from "../frontmatter-edit.ts";

function edited(markdown: string, edit: FrontmatterEdit): string {
	const result = applyFrontmatterEdit(markdown, edit);
	assert.ok(result.ok, `expected edit to succeed, got ${result.ok ? "" : result.reason}`);
	return result.markdown;
}

function refused(markdown: string, edit: FrontmatterEdit): string {
	const result = applyFrontmatterEdit(markdown, edit);
	assert.ok(!result.ok, "expected edit to be refused");
	return result.reason;
}

const DOC = [
	"---",
	"# Keep this comment",
	'title: "Quoted: title" # trailing note',
	"created: 2026-07-07",
	"updated: 2026-07-07T21:48:00",
	"rating: 4.5",
	"draft: false",
	"unknown_custom: keep me",
	"tags:",
	"  - alpha # first tag",
	"  - beta",
	"---",
	"",
	"",
	"# Heading",
	"",
	"Body  ",
].join("\n");

it("classifies date and datetime separately and reports line spans and list styles", () => {
	const model = parseEditableFrontmatter(DOC);
	assert.equal(model.format, "yaml");
	assert.equal(model.complex, false);
	const byKey = new Map(model.entries.map((entry) => [entry.key, entry]));
	assert.equal(byKey.get("created")?.kind, "date");
	assert.equal(byKey.get("updated")?.kind, "datetime");
	assert.equal(byKey.get("rating")?.kind, "number");
	assert.equal(byKey.get("draft")?.kind, "checkbox");
	assert.equal(byKey.get("tags")?.kind, "tags");
	assert.equal(byKey.get("tags")?.style, "block-list");
	assert.deepEqual(byKey.get("tags")?.value, ["alpha", "beta"]);
	assert.equal(byKey.get("title")?.startLine, 2);
	assert.equal(byKey.get("tags")?.startLine, 8);
	assert.equal(byKey.get("tags")?.endLine, 11);

	const inline = parseEditableFrontmatter("---\naliases: [one, two]\n---\nBody\n");
	assert.equal(inline.entries[0]?.style, "inline-list");
	assert.equal(inline.entries[0]?.kind, "list");
	assert.deepEqual(inline.entries[0]?.value, ["one", "two"]);
});

it("rewrites only the edited property, preserving comments, quoting, order and body bytes", () => {
	const next = edited(DOC, { type: "set", key: "rating", value: "5", kind: "number" });
	assert.equal(next, DOC.replace("rating: 4.5", "rating: 5"));

	const retitled = edited(DOC, { type: "set", key: "title", value: "New: title", kind: "text" });
	assert.ok(retitled.includes('title: "New: title" # trailing note'));
	assert.ok(retitled.endsWith("\n\n\n# Heading\n\nBody  "));
	assert.equal(parseMarkdownFrontmatter(retitled)?.entries[0]?.value, "New: title");
});

it("quotes edited text that would otherwise change type or break YAML", () => {
	const doc = "---\ntitle: old\n---\nBody\n";
	for (const value of ["true", "42", "2026-07-07", "#hashtag", "- list item", "a # comment", "key: value", ""]) {
		const next = edited(doc, { type: "set", key: "title", value, kind: "text" });
		assert.equal(parseMarkdownFrontmatter(next)?.entries[0]?.value, value, `round-trips ${JSON.stringify(value)}`);
	}
	assert.ok(edited(doc, { type: "set", key: "title", value: "true", kind: "text" }).includes('title: "true"'));
	assert.ok(edited(doc, { type: "set", key: "title", value: "", kind: "text" }).includes('title: ""'));
	// Plain prose and URLs stay unquoted.
	const plain = edited(doc, { type: "set", key: "title", value: "Hello world", kind: "text" });
	assert.ok(plain.includes("title: Hello world"));
	assert.ok(
		edited(doc, { type: "set", key: "title", value: "https://example.com/a:b", kind: "link" }).includes(
			"title: https://example.com/a:b",
		),
	);
});

it("validates typed values and clears date, datetime and number to an empty property", () => {
	assert.ok(edited(DOC, { type: "set", key: "draft", value: "true", kind: "checkbox" }).includes("draft: true"));
	assert.ok(edited(DOC, { type: "set", key: "created", value: "", kind: "date" }).includes("created:\n"));
	assert.ok(
		edited(DOC, { type: "set", key: "updated", value: "2026-08-01T09:30", kind: "datetime" }).includes(
			"updated: 2026-08-01T09:30",
		),
	);
	assert.equal(refused(DOC, { type: "set", key: "created", value: "2026-02-30", kind: "date" }), "invalid-value");
	assert.equal(refused(DOC, { type: "set", key: "rating", value: "high", kind: "number" }), "invalid-value");
	assert.equal(refused(DOC, { type: "set", key: "draft", value: "yes", kind: "checkbox" }), "invalid-value");
});

it("edits tags as a block list, keeps surviving item comments, and preserves inline style", () => {
	const next = edited(DOC, { type: "set", key: "tags", value: ["beta", "alpha", "#gamma"], kind: "tags" });
	assert.ok(next.includes("tags:\n  - beta\n  - alpha # first tag\n  - gamma\n---"));

	const inlineDoc = "---\naliases: [one, two] # names\n---\nBody\n";
	const inlineNext = edited(inlineDoc, { type: "set", key: "aliases", value: ["one", "a, b"], kind: "list" });
	assert.equal(inlineNext, '---\naliases: [one, "a, b"] # names\n---\nBody\n');

	const scalarDoc = "---\ntags: alpha, beta\n---\nBody\n";
	assert.equal(
		edited(scalarDoc, { type: "set", key: "tags", value: ["alpha"], kind: "tags" }),
		"---\ntags:\n  - alpha\n---\nBody\n",
	);
	assert.ok(edited(DOC, { type: "set", key: "tags", value: [], kind: "tags" }).includes("tags: []"));
});

it("adds, removes and renames properties without touching neighbouring lines", () => {
	const added = edited(DOC, { type: "add", key: "status", value: "in progress", kind: "text" });
	assert.ok(added.includes("  - beta\nstatus: in progress\n---"));
	assert.equal(refused(DOC, { type: "add", key: "title", value: "x", kind: "text" }), "duplicate-key");
	assert.equal(refused(DOC, { type: "add", key: "not a key", value: "x", kind: "text" }), "invalid-key");

	const removed = edited(DOC, { type: "remove", key: "rating" });
	assert.equal(removed, DOC.replace("rating: 4.5\n", ""));
	assert.equal(refused(DOC, { type: "remove", key: "missing" }), "not-found");

	const renamed = edited(DOC, { type: "rename", key: "title", newKey: "headline" });
	assert.ok(renamed.includes('headline: "Quoted: title" # trailing note'));
	assert.equal(refused(DOC, { type: "rename", key: "title", newKey: "created" }), "duplicate-key");
	assert.equal(refused(DOC, { type: "rename", key: "title", newKey: "two words" }), "invalid-key");
	assert.equal(edited(DOC, { type: "rename", key: "title", newKey: "title" }), DOC);
});

it("creates frontmatter when a document has none, leaving the document untouched below it", () => {
	assert.equal(
		edited("\n\n# Heading\n", { type: "add", key: "tags", value: ["alpha", "beta"], kind: "tags" }),
		"---\ntags:\n  - alpha\n  - beta\n---\n\n\n\n# Heading\n",
	);
	assert.equal(edited("", { type: "add", key: "title", value: "Note", kind: "text" }), "---\ntitle: Note\n---\n");
	assert.equal(
		edited("---\n# only a comment\n---\nBody\n", { type: "add", key: "done", value: "false", kind: "checkbox" }),
		"---\n# only a comment\ndone: false\n---\nBody\n",
	);
	assert.equal(
		edited("---\n---\nBody", { type: "add", key: "due", value: "2026-08-01", kind: "date" }),
		"---\ndue: 2026-08-01\n---\nBody",
	);
});

it("refuses structured editing for complex YAML and TOML", () => {
	const complexDocs = [
		"---\nauthor:\n  name: Ada\n---\nBody\n",
		"---\nsummary: |\n  multi\n  line\n---\nBody\n",
		"---\nbase: &base value\ncopy: *base\n---\nBody\n",
		"---\nmeta: {a: 1}\n---\nBody\n",
		"---\ntitle: one\ntitle: two\n---\nBody\n",
		"---\ntags: [alpha,\n  beta]\n---\nBody\n",
		"---\nitems:\n  - name: first\n---\nBody\n",
	];
	for (const doc of complexDocs) {
		assert.equal(parseEditableFrontmatter(doc).complex, true, doc);
		assert.equal(refused(doc, { type: "add", key: "status", value: "x", kind: "text" }), "complex", doc);
	}

	const toml = '+++\ntitle = "Note"\ntags = ["alpha"]\n+++\nBody\n';
	const tomlModel = parseEditableFrontmatter(toml);
	assert.equal(tomlModel.format, "toml");
	assert.equal(tomlModel.complex, true);
	assert.equal(tomlModel.entries[0]?.key, "title");
	assert.equal(refused(toml, { type: "set", key: "title", value: "Other" }), "toml");

	assert.equal(parseEditableFrontmatter("---\ntitle: unclosed\n").reason, "unclosed");
	assert.equal(
		refused("---\ntitle: unclosed\n", { type: "add", key: "status", value: "x", kind: "text" }),
		"unclosed",
	);
});

it("preserves CRLF line endings and a body without a final newline", () => {
	const crlf = "---\r\ntitle: Old\r\ntags:\r\n  - alpha\r\n---\r\n\r\nBody without newline";
	const next = edited(crlf, { type: "set", key: "tags", value: ["alpha", "beta"], kind: "tags" });
	assert.equal(next, "---\r\ntitle: Old\r\ntags:\r\n  - alpha\r\n  - beta\r\n---\r\n\r\nBody without newline");
	assert.ok(!/(?<!\r)\n/.test(next));

	const created = edited("# Heading\r\n\r\nText\r\n", { type: "add", key: "title", value: "Note", kind: "text" });
	assert.equal(created, "---\r\ntitle: Note\r\n---\r\n\r\n# Heading\r\n\r\nText\r\n");
});

it("converts frontmatter dates for native pickers and preserves seconds and offsets", () => {
	assert.equal(frontmatterDateInputValue("2026-07-07T21:48:00"), "2026-07-07");
	assert.equal(frontmatterDateInputValue("07/07/2026, 09:48 PM"), "2026-07-07");
	assert.equal(frontmatterDatetimeInputValue("2026-07-07T21:48:00+02:00"), "2026-07-07T21:48");
	assert.equal(frontmatterDatetimeInputValue("07/07/2026, 09:48 PM"), "2026-07-07T21:48");
	assert.equal(frontmatterDatetimeInputValue("2026-07-07"), "2026-07-07T00:00");
	assert.equal(
		mergeFrontmatterDatetimeInput("2026-07-07T21:48:00+02:00", "2026-07-08T10:00"),
		"2026-07-08T10:00:00+02:00",
	);
	assert.equal(mergeFrontmatterDatetimeInput("2026-07-07T21:48", ""), "");
});
