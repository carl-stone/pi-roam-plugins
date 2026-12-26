import { describe, expect, test } from "bun:test";
import { escapeRawHtml, sanitizeHtml } from "./scripts/lib/sanitize-html.ts";
import { assertPureCommonMark } from "./scripts/sync-catalog.ts";

describe("sanitizeHtml", () => {
	test("drops dangerous containers with their content", () => {
		for (const tag of ["script", "style", "iframe", "object", "form", "math"]) {
			expect(sanitizeHtml(`<p>ok</p><${tag}><p>evil</p></${tag}><p>fine</p>`)).toBe("<p>ok</p><p>fine</p>");
		}
		expect(sanitizeHtml("<math><mtext><script>alert(1)</script></mtext></math>ok")).toBe("ok");
	});

	test("strips void dangerous tags and event handlers", () => {
		expect(sanitizeHtml('<base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=x">hi')).toBe(
			"hi",
		);
		expect(sanitizeHtml('<img src="x.png" onerror="alert(1)" alt="x">')).toBe('<img src="x.png" alt="x">');
		expect(sanitizeHtml('<p onclick="alert(1)">hi</p>')).toBe("<p>hi</p>");
	});

	test("neutralises javascript:/data: URLs, including entity/whitespace-obfuscated ones", () => {
		expect(sanitizeHtml('<a href="javascript:alert(1)">x</a>')).toBe("<a>x</a>");
		expect(sanitizeHtml('<a href=" java\tscript:alert(1)">x</a>')).toBe("<a>x</a>");
		expect(sanitizeHtml('<a href="&#106;avascript:alert(1)">x</a>')).toBe("<a>x</a>");
		expect(sanitizeHtml('<img src="data:image/svg+xml,<svg onload=alert(1)>">')).toBe("<img>");
		expect(sanitizeHtml('<source srcset="javascript:alert(1) 1x">')).toBe("<source>");
	});

	test("keeps legitimate CommonMark and site markup", () => {
		const html =
			'<h2 id="x">T</h2><p><a href="https://example.com/?a=1&amp;b=2" target="_blank">x</a> ' +
			'<code class="language-ts">y</code></p><table><thead><tr><th align="left">H</th></tr></thead></table>' +
			'<picture><source media="(prefers-color-scheme: dark)" srcset="a-dark.png">' +
			'<img src="a.png" width="10" height="20" alt="a"></picture>' +
			'<figure class="diagram-wrap" style="--diagram-min: 320px"><svg viewBox="0 0 10 10" fill="none">' +
			'<path d="M0 0L10 10" stroke="currentColor"/></svg></figure>' +
			'<ul><li><input checked="" disabled="" type="checkbox"> done</li></ul>';
		const out = sanitizeHtml(html);
		expect(out).toContain('href="https://example.com/?a=1&amp;b=2"');
		expect(out).toContain('rel="noopener"');
		expect(out).toContain("<picture>");
		expect(out).toContain('style="--diagram-min: 320px"');
		expect(out).toContain('<svg viewBox="0 0 10 10" fill="none">');
		expect(out).toContain('type="checkbox"');
	});

	test("strips inline styles other than the diagram custom property", () => {
		expect(sanitizeHtml('<p style="color:red">x</p>')).toBe("<p>x</p>");
		expect(sanitizeHtml('<p style="--x: 1px; background:url(javascript:alert(1))">x</p>')).toBe("<p>x</p>");
	});

	test("escapeRawHtml renders raw HTML as text", () => {
		expect(escapeRawHtml('<script>alert("x")</script>')).toBe('&lt;script&gt;alert("x")&lt;/script&gt;');
	});
});

describe("assertPureCommonMark denylist", () => {
	test("rejects math/form/object/base/meta raw HTML", () => {
		for (const tag of ["math", "form", "object", "base", "meta"]) {
			expect(() => assertPureCommonMark(`# T\n\n<${tag}>x</${tag}>\n`, "bad.md")).toThrow(/raw HTML/);
		}
	});
});
