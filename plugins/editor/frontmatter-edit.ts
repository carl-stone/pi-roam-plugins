// Pure, line-span-aware YAML frontmatter editing for `rcarmo.editor`.
//
// Structured edits rewrite only the lines of the property they touch: comments, quoting, key
// order and unknown keys elsewhere in the block survive byte-for-byte, as does the document
// body (including leading blank lines and CRLF line endings). Anything this module cannot
// rewrite safely — nested maps, block scalars, anchors/aliases, flow maps, duplicate keys,
// multiline values, TOML — is reported as complex so the UI can refuse structured editing
// and point at raw editing in Edit mode instead of guessing.

import {
	type FrontmatterEntry,
	type FrontmatterFieldKind,
	inferFrontmatterFieldKind,
	parseMarkdownFrontmatter,
	splitFrontmatterFlowItems,
} from "./frontmatter.ts";

export type FrontmatterListStyle = "scalar" | "inline-list" | "block-list";

export interface EditableFrontmatterEntry extends FrontmatterEntry {
	readonly style: FrontmatterListStyle;
	/** 0-based first document line of this property. */
	readonly startLine: number;
	/** 0-based document line after this property's last line. */
	readonly endLine: number;
}

export type FrontmatterComplexReason = "complex" | "toml" | "unclosed";

export interface EditableFrontmatter {
	readonly format: "yaml" | "toml" | "none";
	/** True when structured editing must be refused (see `reason`). */
	readonly complex: boolean;
	readonly reason?: FrontmatterComplexReason;
	readonly entries: readonly EditableFrontmatterEntry[];
}

export type FrontmatterEdit =
	| {
			readonly type: "set";
			readonly key: string;
			readonly value: string | readonly string[];
			readonly kind?: FrontmatterFieldKind;
	  }
	| {
			readonly type: "add";
			readonly key: string;
			readonly value: string | readonly string[];
			readonly kind: FrontmatterFieldKind;
	  }
	| { readonly type: "remove"; readonly key: string }
	| { readonly type: "rename"; readonly key: string; readonly newKey: string };

export type FrontmatterEditFailure =
	| FrontmatterComplexReason
	| "duplicate-key"
	| "invalid-key"
	| "invalid-value"
	| "not-found";

export type FrontmatterEditResult =
	| { readonly ok: true; readonly markdown: string }
	| { readonly ok: false; readonly reason: FrontmatterEditFailure };

const KEY_RE = /^[A-Za-z0-9_.-]+$/;
const TAG_FIELD_KEYS = new Set(["tags", "tag", "aliases", "alias", "cssclasses", "cssclass"]);
const NUMBER_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

export function isValidFrontmatterKey(key: string): boolean {
	return KEY_RE.test(key);
}

interface SourceLine {
	readonly text: string;
	readonly ending: string;
}

function splitLines(markdown: string): SourceLine[] {
	const lines: SourceLine[] = [];
	let start = 0;
	for (let i = 0; i < markdown.length; i += 1) {
		const ch = markdown[i]!;
		if (ch === "\n" || ch === "\r") {
			const ending = ch === "\r" && markdown[i + 1] === "\n" ? "\r\n" : ch;
			lines.push({ text: markdown.slice(start, i), ending });
			i += ending.length - 1;
			start = i + 1;
		}
	}
	if (start < markdown.length || markdown.length === 0) {
		lines.push({ text: markdown.slice(start), ending: "" });
	}
	return lines;
}

function joinLines(lines: readonly SourceLine[]): string {
	return lines.map((line) => line.text + line.ending).join("");
}

function dominantEnding(lines: readonly SourceLine[]): string {
	for (const line of lines) {
		if (line.ending) return line.ending;
	}
	return "\n";
}

interface ScalarToken {
	readonly value: string;
	readonly comment?: string;
}

/** Parses one simple YAML scalar (plain, single- or double-quoted) plus an optional trailing comment. */
function parseScalarToken(raw: string): ScalarToken | null {
	const trimmed = raw.trim();
	if (!trimmed) return { value: "" };
	if (trimmed.startsWith("#")) return { value: "", comment: trimmed };

	const quote = trimmed[0]!;
	if (quote === '"' || quote === "'") {
		let i = 1;
		while (i < trimmed.length) {
			const ch = trimmed[i]!;
			if (quote === '"' && ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === quote) {
				if (quote === "'" && trimmed[i + 1] === "'") {
					i += 2;
					continue;
				}
				break;
			}
			i += 1;
		}
		if (i >= trimmed.length) return null; // Unterminated quote: a multiline scalar.
		const token = trimmed.slice(0, i + 1);
		const rest = trimmed.slice(i + 1).trim();
		if (rest && !rest.startsWith("#")) return null;
		let value: string;
		if (quote === "'") {
			value = token.slice(1, -1).replaceAll("''", "'");
		} else {
			try {
				value = JSON.parse(token) as string;
			} catch {
				value = token
					.slice(1, -1)
					.replaceAll('\\"', '"')
					.replaceAll("\\n", "\n")
					.replaceAll("\\t", "\t")
					.replaceAll("\\\\", "\\");
			}
		}
		return rest ? { value, comment: rest } : { value };
	}

	const commentMatch = /\s+(#.*)$/.exec(trimmed);
	const body = commentMatch ? trimmed.slice(0, commentMatch.index).trimEnd() : trimmed;
	const comment = commentMatch?.[1];
	if (!body) return comment ? { value: "", comment } : { value: "" };
	// Plain scalars this module will not guess at: anchors, aliases, tags, block scalars,
	// flow collections, and `key: value`-shaped text (invalid unquoted YAML).
	if (/^[&*!|>{]/.test(body)) return null;
	if (/^(?:[-?:]\s|[-?:]$)/.test(body)) return null;
	if (body.includes(": ") || body.endsWith(":")) return null;
	return comment ? { value: body, comment } : { value: body };
}

function parseInlineList(raw: string): { items: string[]; comment?: string } | null {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("[")) return null;
	let quote: string | null = null;
	let close = -1;
	for (let i = 1; i < trimmed.length; i += 1) {
		const ch = trimmed[i]!;
		if (quote) {
			if (quote === '"' && ch === "\\") i += 1;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === "]") {
			close = i;
			break;
		}
	}
	if (close < 0) return null; // Flow list spanning lines.
	const rest = trimmed.slice(close + 1).trim();
	if (rest && !rest.startsWith("#")) return null;
	const inner = trimmed.slice(1, close).trim();
	if (!inner) return rest ? { items: [], comment: rest } : { items: [] };
	const parts = splitFrontmatterFlowItems(inner);
	if (!parts) return null;
	const items: string[] = [];
	for (const part of parts) {
		const token = parseScalarToken(part);
		if (!token || token.comment || token.value === "") return null;
		items.push(token.value);
	}
	return rest ? { items, comment: rest } : { items };
}

interface InternalEntry extends EditableFrontmatterEntry {
	readonly comment?: string;
	readonly indent: string;
	readonly itemComments: readonly (string | undefined)[];
}

interface InternalModel {
	readonly format: "yaml" | "toml" | "none";
	readonly complex: boolean;
	readonly reason?: FrontmatterComplexReason;
	readonly entries: readonly InternalEntry[];
	readonly lines: readonly SourceLine[];
	readonly closeLine: number;
}

function cleanListItems(key: string, items: readonly string[]): string[] {
	const isTagField = TAG_FIELD_KEYS.has(key.toLowerCase());
	return items.map((item) => (isTagField ? item.replace(/^#/, "").trim() : item));
}

function listKind(key: string): FrontmatterFieldKind {
	const lower = key.toLowerCase();
	return lower === "tags" || lower === "tag" ? "tags" : "list";
}

function analyzeYaml(lines: readonly SourceLine[], closeLine: number): InternalModel {
	const entries: InternalEntry[] = [];
	const seen = new Set<string>();
	const complex: InternalModel = { format: "yaml", complex: true, reason: "complex", entries: [], lines, closeLine };

	let i = 1;
	while (i < closeLine) {
		const text = lines[i]!.text;
		const trimmed = text.trim();
		if (!trimmed || trimmed.startsWith("#")) {
			i += 1;
			continue;
		}
		if (/^\s/.test(text)) return complex; // Nested map, continuation line, or stray list item.
		const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(text);
		if (!match) return complex; // Quoted/spaced key, merge key, directive, …
		const key = match[1]!;
		if (seen.has(key)) return complex;
		seen.add(key);
		const rest = match[2]!;

		if (rest.trim() === "" || rest.trim().startsWith("#")) {
			const comment = rest.trim().startsWith("#") ? rest.trim() : undefined;
			const items: string[] = [];
			const itemComments: (string | undefined)[] = [];
			let indent: string | undefined;
			let j = i + 1;
			let lastItemLine = -1;
			while (j < closeLine) {
				const next = lines[j]!.text;
				const bullet = /^([ ]*)-(\s+)(.*)$/.exec(next) ?? /^([ ]*)-$/.exec(next);
				if (bullet) {
					if (indent === undefined) indent = bullet[1]!;
					else if (bullet[1] !== indent) return complex;
					const token = parseScalarToken(bullet[3] ?? "");
					if (!token) return complex;
					// `- name: value` is a list of maps, not a list of scalars.
					if (/^[^:\s][^:]*:(\s|$)/.test(token.value) && !/^https?:\/\//i.test(token.value)) return complex;
					items.push(token.value);
					itemComments.push(token.comment);
					lastItemLine = j;
					j += 1;
					continue;
				}
				if (!next.trim() || next.trim().startsWith("#")) {
					// Blank/comment lines before or between items would be lost on rewrite.
					// Trailing ones after the last item stay outside the entry span.
					let k = j + 1;
					while (k < closeLine && (!lines[k]!.text.trim() || lines[k]!.text.trim().startsWith("#"))) k += 1;
					if (k < closeLine && /^([ ]*)-(\s|$)/.test(lines[k]!.text)) return complex;
					break;
				}
				break;
			}
			if (items.length > 0) {
				entries.push({
					key,
					value: cleanListItems(key, items),
					kind: listKind(key),
					style: "block-list",
					startLine: i,
					endLine: lastItemLine + 1,
					indent: indent ?? "  ",
					itemComments,
					...(comment ? { comment } : {}),
				});
				i = lastItemLine + 1;
				continue;
			}
			entries.push({
				key,
				value: TAG_FIELD_KEYS.has(key.toLowerCase()) ? [] : "",
				kind: TAG_FIELD_KEYS.has(key.toLowerCase()) ? listKind(key) : inferFrontmatterFieldKind(key, ""),
				style: "scalar",
				startLine: i,
				endLine: i + 1,
				indent: "  ",
				itemComments: [],
				...(comment ? { comment } : {}),
			});
			i += 1;
			continue;
		}

		if (rest.trim().startsWith("[")) {
			const inline = parseInlineList(rest);
			if (!inline) return complex;
			entries.push({
				key,
				value: cleanListItems(key, inline.items),
				kind: listKind(key),
				style: "inline-list",
				startLine: i,
				endLine: i + 1,
				indent: "  ",
				itemComments: [],
				...(inline.comment ? { comment: inline.comment } : {}),
			});
			i += 1;
			continue;
		}

		const token = parseScalarToken(rest);
		if (!token) return complex;
		if (TAG_FIELD_KEYS.has(key.toLowerCase())) {
			const parts = token.value
				.split(/[,\s]+/)
				.map((part) => part.replace(/^#/, "").trim())
				.filter((part) => part.length > 0);
			entries.push({
				key,
				value: parts,
				kind: listKind(key),
				style: "scalar",
				startLine: i,
				endLine: i + 1,
				indent: "  ",
				itemComments: [],
				...(token.comment ? { comment: token.comment } : {}),
			});
		} else {
			entries.push({
				key,
				value: token.value,
				kind: inferFrontmatterFieldKind(key, token.value),
				style: "scalar",
				startLine: i,
				endLine: i + 1,
				indent: "  ",
				itemComments: [],
				...(token.comment ? { comment: token.comment } : {}),
			});
		}
		i += 1;
	}

	return { format: "yaml", complex: false, entries, lines, closeLine };
}

function analyze(markdown: string): InternalModel {
	const lines = splitLines(markdown);
	const first = lines[0]?.text ?? "";
	const fence = first.replace(/^\uFEFF/, "").trim();
	if (/^%(?:YAML|TAG)\b/.test(fence) || /^(?:---|\+\+\+)\s+#/.test(fence)) {
		// Directives or a commented fence: frontmatter-shaped, but not a shape to rewrite.
		return { format: "yaml", complex: true, reason: "complex", entries: [], lines, closeLine: -1 };
	}
	if (fence !== "---" && fence !== "+++") {
		return { format: "none", complex: false, entries: [], lines, closeLine: -1 };
	}
	if (first.startsWith("\uFEFF")) {
		return {
			format: fence === "+++" ? "toml" : "yaml",
			complex: true,
			reason: "complex",
			entries: [],
			lines,
			closeLine: -1,
		};
	}
	let closeLine = -1;
	for (let i = 1; i < lines.length; i += 1) {
		const candidate = lines[i]!.text.trim();
		if (candidate === fence || (fence === "---" && candidate === "...")) {
			closeLine = i;
			break;
		}
	}
	if (closeLine < 0) {
		return {
			format: fence === "+++" ? "toml" : "yaml",
			complex: true,
			reason: "unclosed",
			entries: [],
			lines,
			closeLine: -1,
		};
	}
	if (fence === "+++") {
		const parsed = parseMarkdownFrontmatter(markdown);
		const entries: InternalEntry[] = (parsed?.entries ?? []).map((entry) => ({
			...entry,
			style: Array.isArray(entry.value) ? "inline-list" : "scalar",
			startLine: 0,
			endLine: 0,
			indent: "  ",
			itemComments: [],
		}));
		return { format: "toml", complex: true, reason: "toml", entries, lines, closeLine };
	}
	return analyzeYaml(lines, closeLine);
}

/** Line-span-aware editable model of a document's frontmatter (see module comment). */
export function parseEditableFrontmatter(markdown: string): EditableFrontmatter {
	const model = analyze(markdown);
	return {
		format: model.format,
		complex: model.complex,
		...(model.reason ? { reason: model.reason } : {}),
		entries: model.entries.map(({ key, value, kind, style, startLine, endLine }) => ({
			key,
			value,
			kind,
			style,
			startLine,
			endLine,
		})),
	};
}

function isRealDate(year: number, month: number, day: number): boolean {
	if (month < 1 || month > 12 || day < 1) return false;
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
	return day <= days;
}

function needsQuoting(value: string, inline: boolean): boolean {
	if (value === "") return true;
	if (value !== value.trim()) return true;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters must be escaped in YAML.
	if (/[\u0000-\u001F\u007F]/.test(value)) return true;
	if (/^[!&*[\]{},#|>@`%"']/.test(value)) return true;
	if (/^[-?:](\s|$)/.test(value)) return true;
	if (value.includes(": ") || value.endsWith(":")) return true;
	if (value.includes(" #")) return true;
	if (/[[\]{}]/.test(value)) return true;
	if (inline && value.includes(",")) return true;
	if (/^(?:true|false|null|~|yes|no|on|off)$/i.test(value)) return true;
	if (NUMBER_RE.test(value)) return true;
	if (DATE_RE.test(value) || DATETIME_RE.test(value)) return true;
	if (value === "---" || value === "...") return true;
	return false;
}

function serializeTextScalar(value: string, inline = false): string {
	return needsQuoting(value, inline) ? JSON.stringify(value) : value;
}

/** Serializes one property to YAML lines (no line endings), or null when the value is invalid for its kind. */
function serializeEntryLines(
	key: string,
	value: string | readonly string[],
	kind: FrontmatterFieldKind,
	style: FrontmatterListStyle,
	indent: string,
): string[] | null {
	if (typeof value !== "string" || kind === "tags" || kind === "list") {
		const rawItems: readonly string[] =
			typeof value !== "string" ? value : kind === "tags" ? value.split(/[,\s]+/) : value.trim() ? [value] : [];
		const items = rawItems
			.map((item) => (kind === "tags" ? item.trim().replace(/^#/, "") : item.trim()))
			.filter((item) => item.length > 0);
		if (items.length === 0) return [`${key}: []`];
		if (style === "inline-list") {
			return [`${key}: [${items.map((item) => serializeTextScalar(item, true)).join(", ")}]`];
		}
		return [`${key}:`, ...items.map((item) => `${indent}- ${serializeTextScalar(item)}`)];
	}

	const scalar = value.trim();
	switch (kind) {
		case "checkbox":
			if (!/^(?:true|false)$/i.test(scalar)) return null;
			return [`${key}: ${scalar.toLowerCase()}`];
		case "number":
			if (scalar === "") return [`${key}:`];
			if (!NUMBER_RE.test(scalar)) return null;
			return [`${key}: ${scalar}`];
		case "date": {
			if (scalar === "") return [`${key}:`];
			const m = DATE_RE.exec(scalar);
			if (!m || !isRealDate(Number(m[1]), Number(m[2]), Number(m[3]))) return null;
			return [`${key}: ${scalar}`];
		}
		case "datetime": {
			if (scalar === "") return [`${key}:`];
			const m = DATETIME_RE.exec(scalar);
			if (
				!m ||
				!isRealDate(Number(m[1]), Number(m[2]), Number(m[3])) ||
				Number(m[4]) > 23 ||
				Number(m[5]) > 59 ||
				(m[6] !== undefined && Number(m[6]) > 60)
			) {
				return null;
			}
			return [`${key}: ${scalar.replace(/\s/, "T")}`];
		}
		default:
			// Preserve the author's spacing inside text; only the ends are trimmed by YAML anyway.
			return [`${key}: ${serializeTextScalar(value.trim() === "" ? "" : value.replace(/^\s+|\s+$/g, ""))}`];
	}
}

function withComment(lines: string[], comment: string | undefined): string[] {
	if (!comment || lines.length === 0) return lines;
	const [first, ...rest] = lines as [string, ...string[]];
	return [`${first} ${comment}`, ...rest];
}

/**
 * Applies one structured frontmatter edit, preserving every untouched line byte-for-byte.
 * Adding a property to a document without frontmatter creates a YAML block at the top and
 * leaves the original document untouched below it.
 */
export function applyFrontmatterEdit(markdown: string, edit: FrontmatterEdit): FrontmatterEditResult {
	const model = analyze(markdown);
	const ending = dominantEnding(model.lines);

	if (edit.type === "add" && model.format === "none") {
		if (!isValidFrontmatterKey(edit.key)) return { ok: false, reason: "invalid-key" };
		const entryLines = serializeEntryLines(edit.key, edit.value, edit.kind, "scalar", "  ");
		if (!entryLines) return { ok: false, reason: "invalid-value" };
		const block = ["---", ...entryLines, "---", ""].map((text) => text + ending).join("");
		return { ok: true, markdown: markdown === "" ? block.trimEnd() + ending : block + markdown };
	}

	if (model.complex) return { ok: false, reason: model.reason ?? "complex" };

	const lines = [...model.lines];

	if (edit.type === "add") {
		if (!isValidFrontmatterKey(edit.key)) return { ok: false, reason: "invalid-key" };
		if (model.entries.some((entry) => entry.key === edit.key)) return { ok: false, reason: "duplicate-key" };
		const entryLines = serializeEntryLines(edit.key, edit.value, edit.kind, "scalar", "  ");
		if (!entryLines) return { ok: false, reason: "invalid-value" };
		lines.splice(model.closeLine, 0, ...entryLines.map((text) => ({ text, ending })));
		return { ok: true, markdown: joinLines(lines) };
	}

	const entry = model.entries.find((candidate) => candidate.key === edit.key);
	if (!entry) return { ok: false, reason: "not-found" };

	if (edit.type === "remove") {
		lines.splice(entry.startLine, entry.endLine - entry.startLine);
		return { ok: true, markdown: joinLines(lines) };
	}

	if (edit.type === "rename") {
		if (!isValidFrontmatterKey(edit.newKey)) return { ok: false, reason: "invalid-key" };
		if (edit.newKey === edit.key) return { ok: true, markdown };
		if (model.entries.some((candidate) => candidate.key === edit.newKey)) {
			return { ok: false, reason: "duplicate-key" };
		}
		const line = lines[entry.startLine]!;
		lines[entry.startLine] = { ...line, text: line.text.replace(/^[A-Za-z0-9_.-]+/, edit.newKey) };
		return { ok: true, markdown: joinLines(lines) };
	}

	const kind =
		edit.kind ??
		(Array.isArray(edit.value) ? (entry.kind === "tags" || entry.kind === "list" ? entry.kind : "list") : entry.kind);
	const serialized = serializeEntryLines(entry.key, edit.value, kind, entry.style, entry.indent);
	if (!serialized) return { ok: false, reason: "invalid-value" };

	let nextLines = withComment(serialized, entry.comment);
	if (entry.style === "block-list" && nextLines.length > 1 && Array.isArray(edit.value)) {
		// Keep trailing comments on block-list items that survive the edit.
		const unused = new Map<string, (string | undefined)[]>();
		const oldItems = Array.isArray(entry.value) ? entry.value : [];
		oldItems.forEach((item, index) => {
			const queue = unused.get(item) ?? [];
			queue.push(entry.itemComments[index]);
			unused.set(item, queue);
		});
		const newItems = edit.value
			.map((item) => (kind === "tags" ? item.trim().replace(/^#/, "") : item.trim()))
			.filter((item) => item.length > 0);
		nextLines = nextLines.map((text, index) => {
			if (index === 0) return text;
			const item = newItems[index - 1];
			const comment = item === undefined ? undefined : unused.get(item)?.shift();
			return comment ? `${text} ${comment}` : text;
		});
	}

	const entryEnding = lines[entry.startLine]?.ending || ending;
	lines.splice(
		entry.startLine,
		entry.endLine - entry.startLine,
		...nextLines.map((text) => ({ text, ending: entryEnding })),
	);
	return { ok: true, markdown: joinLines(lines) };
}

/** `YYYY-MM-DD` for an `<input type="date">`, from an ISO or slash frontmatter date/datetime. */
export function frontmatterDateInputValue(value: string): string {
	const trimmed = value.trim();
	const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
	if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
	const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/.exec(trimmed);
	if (slash) {
		const year = slash[3]!.length === 2 ? `20${slash[3]}` : slash[3]!;
		return `${year}-${slash[1]!.padStart(2, "0")}-${slash[2]!.padStart(2, "0")}`;
	}
	return "";
}

/** `YYYY-MM-DDTHH:MM` for an `<input type="datetime-local">`, keeping the written wall time. */
export function frontmatterDatetimeInputValue(value: string): string {
	const trimmed = value.trim();
	const iso = DATETIME_RE.exec(trimmed);
	if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}T${iso[4]}:${iso[5]}`;
	const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)?$/i.exec(trimmed);
	if (slash) {
		let hour = Number(slash[4]);
		const ampm = slash[6]?.toUpperCase();
		if (ampm === "PM" && hour < 12) hour += 12;
		if (ampm === "AM" && hour === 12) hour = 0;
		const date = frontmatterDateInputValue(trimmed);
		return date ? `${date}T${String(hour).padStart(2, "0")}:${slash[5]}` : "";
	}
	const date = frontmatterDateInputValue(trimmed);
	return date ? `${date}T00:00` : "";
}

/**
 * Merges a `datetime-local` value back into the original frontmatter datetime, preserving any
 * seconds and UTC offset the picker cannot show.
 */
export function mergeFrontmatterDatetimeInput(original: string, input: string): string {
	if (!input) return "";
	const m = DATETIME_RE.exec(original.trim());
	if (!m) return input;
	const seconds = m[6] !== undefined ? `:${m[6]}` : "";
	const offset = m[7] ?? "";
	return `${input}${seconds}${offset}`;
}
