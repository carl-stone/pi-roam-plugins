/**
 * Allowlist sanitizer for HTML rendered from Markdown (plugin READMEs,
 * changelogs, DESIGN.md, shared component guides) into the catalog site.
 *
 * Defence in depth: callers also escape raw-HTML tokens in the marked
 * renderer, so anything reaching here should already be marked-generated
 * markup plus the site's own picture/diagram wrappers. This pass strips
 * every tag/attribute outside the allowlist (script, math, form, object,
 * base, meta, iframe, on* handlers, javascript:/data: URLs, ...) so a
 * renderer change cannot silently reintroduce raw-HTML passthrough.
 * No new dependency: the input grammar is the small, well-formed subset
 * marked emits, and unknown constructs fail closed (tag dropped).
 */

const ALLOWED_TAGS = new Set([
	// CommonMark output
	"a",
	"blockquote",
	"br",
	"code",
	"del",
	"em",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"hr",
	"img",
	"input",
	"li",
	"ol",
	"p",
	"pre",
	"strong",
	"table",
	"tbody",
	"td",
	"th",
	"thead",
	"tr",
	"ul",
	// Site wrappers around rendered Markdown
	"details",
	"summary",
	"figure",
	"figcaption",
	"picture",
	"source",
	"div",
	"span",
	// Inline SVG (Pele Mermaid diagrams, icons)
	"svg",
	"g",
	"defs",
	"marker",
	"path",
	"rect",
	"circle",
	"ellipse",
	"line",
	"polyline",
	"polygon",
	"text",
	"tspan",
	"title",
	"desc",
	"use",
]);

/** Containers whose text content is dropped along with the tag. */
const DROP_CONTENT_TAGS = new Set([
	"script",
	"style",
	"iframe",
	"object",
	"form",
	"math",
	"template",
	"noscript",
	"title",
	"textarea",
	"select",
	"button",
	"video",
	"audio",
	"canvas",
	"svg-script",
]);

const ALLOWED_ATTRS = new Set([
	"class",
	"id",
	"title",
	"href",
	"src",
	"srcset",
	"alt",
	"width",
	"height",
	"align",
	"colspan",
	"rowspan",
	"start",
	"type",
	"checked",
	"disabled",
	"media",
	"loading",
	"decoding",
	"target",
	"rel",
	"lang",
	"dir",
	// SVG presentation/geometry (values are still quote-escaped on output)
	"xmlns",
	"viewbox",
	"fill",
	"fill-opacity",
	"fill-rule",
	"stroke",
	"stroke-width",
	"stroke-opacity",
	"stroke-linecap",
	"stroke-linejoin",
	"stroke-dasharray",
	"opacity",
	"transform",
	"d",
	"x",
	"y",
	"x1",
	"y1",
	"x2",
	"y2",
	"cx",
	"cy",
	"r",
	"rx",
	"ry",
	"points",
	"font-size",
	"font-family",
	"font-weight",
	"text-anchor",
	"dominant-baseline",
	"marker-end",
	"marker-start",
	"marker-mid",
	"markerwidth",
	"markerheight",
	"refx",
	"refy",
	"orient",
	"preserveaspectratio",
	"aria-hidden",
	"role",
]);

const URL_ATTRS = new Set(["href", "src", "srcset"]);
const SAFE_URL = /^(?:https?:|mailto:|#|\/|\.\.?\/|[a-z0-9])/i;

function escapeAttr(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

function decodeEntities(value: string): string {
	return value
		.replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
		.replace(/&#(\d+);?/g, (_, dec) => String.fromCodePoint(Number(dec)))
		.replaceAll("&colon;", ":")
		.replaceAll("&tab;", "\t")
		.replaceAll("&newline;", "\n")
		.replaceAll("&amp;", "&");
}

function isSafeUrl(raw: string): boolean {
	// Browsers ignore ASCII whitespace/control characters inside the scheme.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
	const url = decodeEntities(raw).replace(/[\u0000-\u0020\u007f]/g, "");
	if (/^(?:javascript|data|vbscript|file):/i.test(url)) return false;
	return SAFE_URL.test(url);
}

function sanitizeAttrs(tag: string, attrText: string): string {
	let out = "";
	const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
	for (const match of attrText.matchAll(attrRe)) {
		const name = match[1]!.toLowerCase();
		const value = match[2] ?? match[3] ?? match[4] ?? "";
		if (name.startsWith("on")) continue;
		// Only the diagram wrapper's custom property may use inline style.
		if (name === "style" && !/^--[\w-]+\s*:\s*[\d.]+(?:px|rem|em|%)\s*;?$/.test(value.trim())) continue;
		if (name !== "style" && !ALLOWED_ATTRS.has(name) && !name.startsWith("data-")) continue;
		// <use> may only reference fragments in the same document.
		if (tag === "use" && (name === "href" || name === "xlink:href")) {
			if (!decodeEntities(value).trim().startsWith("#")) continue;
		} else if (URL_ATTRS.has(name)) {
			const urls = name === "srcset" ? value.split(",").map((part) => part.trim().split(/\s+/)[0] ?? "") : [value];
			if (!urls.every((url) => url === "" || isSafeUrl(url))) continue;
		}
		if (name === "target" && value !== "_blank" && value !== "_self") continue;
		out +=
			value === "" && match[2] === undefined && match[3] === undefined && match[4] === undefined
				? ` ${match[1]}`
				: ` ${match[1]}="${escapeAttr(decodeEntities(value))}"`;
	}
	// Links opening a new tab must not get window.opener access.
	if (tag === "a" && / target="_blank"/.test(out) && !/ rel=/.test(out)) out += ' rel="noopener"';
	return out;
}

export function sanitizeHtml(html: string): string {
	let out = "";
	let rest = html;
	let dropDepth = 0;
	let dropTag = "";
	const tagRe =
		/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/;
	while (rest.length > 0) {
		const match = tagRe.exec(rest);
		if (!match) {
			if (!dropDepth) out += rest;
			break;
		}
		if (!dropDepth) out += rest.slice(0, match.index);
		rest = rest.slice(match.index + match[0].length);
		const rawTag = match[1];
		if (rawTag === undefined) continue; // comment / CDATA: dropped
		const tag = rawTag.toLowerCase();
		const closing = match[0].startsWith("</");
		const selfClosing =
			match[3] === "/" || tag === "br" || tag === "hr" || tag === "img" || tag === "input" || tag === "source";
		if (dropDepth) {
			if (tag === dropTag && !selfClosing) dropDepth += closing ? -1 : 1;
			continue;
		}
		if (DROP_CONTENT_TAGS.has(tag) && tag !== "title") {
			if (!closing && !selfClosing) {
				dropDepth = 1;
				dropTag = tag;
			}
			continue;
		}
		if (!ALLOWED_TAGS.has(tag)) continue; // strip tag, keep (sanitized) children
		if (closing) {
			if (!selfClosing) out += `</${tag}>`;
			continue;
		}
		out += `<${tag}${sanitizeAttrs(tag, match[2] ?? "")}>`;
	}
	return out;
}

/** Escape a raw-HTML token from marked so it renders as visible text. */
export function escapeRawHtml(html: string): string {
	return html.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
