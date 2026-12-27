// Rendering and text layout adapted from PiClaw v4.1.3 (MIT). See vendor/PROVENANCE.md.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { initWasm, Resvg, type ResvgRenderOptions } from "@resvg/resvg-wasm";
import { SaxesParser } from "saxes";
import { MAX_EDGE, MAX_OUTPUT, MAX_PIXELS, MAX_SVG } from "./limits.ts";

const svgNamespace = "http://www.w3.org/2000/svg";
const xlink = "http://www.w3.org/1999/xlink";
const allowed = new Set(
	(
		"svg g defs symbol use path rect circle ellipse line polyline polygon text tspan textPath " +
		"linearGradient radialGradient stop clipPath mask pattern marker title desc filter feBlend feColorMatrix " +
		"feComponentTransfer feFuncR feFuncG feFuncB feFuncA feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap " +
		"feDistantLight feDropShadow feFlood feGaussianBlur feMerge feMergeNode feMorphology feOffset fePointLight " +
		"feSpecularLighting feSpotLight feTile feTurbulence"
	).split(" "),
);
const fragment = /^#[A-Za-z_][\w.:-]{0,255}$/;

export function validateSvg(bytes: Uint8Array): string {
	if (!bytes.length || bytes.length > MAX_SVG) throw Error("SVG exceeds the 5 MiB input limit");
	const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	const parser = new SaxesParser({ xmlns: true });
	let depth = 0;
	let elements = 0;
	let attributes = 0;
	let characters = 0;
	const reject = () => {
		throw Error("SVG is outside the offline subset (no external references, stylesheets or active content)");
	};
	parser.on("doctype", reject);
	parser.on("processinginstruction", reject);
	parser.on("error", reject);
	parser.on("opentag", (tag) => {
		if (
			++elements > 12_000 ||
			++depth > 64 ||
			tag.uri !== svgNamespace ||
			!allowed.has(tag.local) ||
			(elements === 1 && tag.local !== "svg")
		)
			reject();
		for (const { local, uri, value } of Object.values(tag.attributes)) {
			if (++attributes > 60_000 || value.length > 512_000) reject();
			if (uri === "http://www.w3.org/2000/xmlns/") continue;
			if (uri === "http://www.w3.org/XML/1998/namespace" && ["space", "lang"].includes(local)) continue;
			if (
				(uri && !(uri === xlink && local === "href")) ||
				/^on/i.test(local) ||
				local === "style" ||
				local === "src"
			)
				reject();
			if (local === "href" && !fragment.test(value)) reject();
			// Only local paint server, mask, gradient and filter references are accepted.
			if (/url\s*\(/i.test(value) && !/^url\(\s*#[A-Za-z_][\w.:-]{0,255}\s*\)$/.test(value)) reject();
			if (/[\\@]/.test(value)) reject();
		}
	});
	parser.on("closetag", () => {
		depth--;
	});
	const countText = (value: string) => {
		characters += value.length;
		if (characters > 1024 * 1024) reject();
	};
	parser.on("text", countText);
	parser.on("cdata", countText);
	parser.write(text).close();
	if (!elements) reject();
	return text;
}

let rendererSetup: Promise<ResvgRenderOptions> | undefined;
function baseOptions(): Promise<ResvgRenderOptions> {
	rendererSetup ??= (async () => {
		const wasm = createRequire(import.meta.url).resolve("@resvg/resvg-wasm/index_bg.wasm");
		const [module, regular, bold] = await Promise.all([
			readFile(wasm),
			readFile(fileURLToPath(new URL("../vendor/fonts/Inter-Regular.ttf", import.meta.url))),
			readFile(fileURLToPath(new URL("../vendor/fonts/Inter-Bold.ttf", import.meta.url))),
		]);
		await initWasm(module);
		return { dpi: 96, font: { fontBuffers: [regular, bold], defaultFontFamily: "Inter", sansSerifFamily: "Inter" } };
	})();
	return rendererSetup;
}
function checkSize(width: number, height: number) {
	if (
		!Number.isSafeInteger(width * height) ||
		width < 1 ||
		height < 1 ||
		width > MAX_EDGE ||
		height > MAX_EDGE ||
		width * height > MAX_PIXELS
	) {
		throw Error("SVG raster dimensions exceed the pixel budget");
	}
}
function encode(renderer: InstanceType<typeof Resvg>) {
	if (renderer.imagesToResolve().length) throw Error("SVG external resources are unavailable");
	checkSize(renderer.width, renderer.height);
	const rendered = renderer.render();
	try {
		checkSize(rendered.width, rendered.height);
		const bytes = rendered.asPng();
		if (bytes.length > MAX_OUTPUT) throw Error("SVG raster exceeds the output budget");
		return bytes;
	} finally {
		rendered.free();
	}
}
function render(text: string, opts: ResvgRenderOptions) {
	const renderer = new Resvg(text, opts);
	try {
		return encode(renderer);
	} finally {
		renderer.free();
	}
}
export async function svgRaster(bytes: Uint8Array, width?: number, height?: number, density = 72) {
	const text = validateSvg(bytes);
	const options = await baseOptions();
	const layout = new Resvg(text, options);
	try {
		checkSize(layout.width, layout.height);
		const densityScale = density / 72;
		const fitScale = Math.min(width ? width / layout.width : Infinity, height ? height / layout.height : Infinity);
		const scale = Number.isFinite(fitScale) ? fitScale : densityScale;
		if (scale === 1) return encode(layout);
		checkSize(Math.max(1, Math.round(layout.width * scale)), Math.max(1, Math.round(layout.height * scale)));
		return render(text, { ...options, fitTo: { mode: "zoom", value: scale } });
	} finally {
		layout.free();
	}
}
function escapeXml(text: string) {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}
export async function textRaster(text: string, size: number, color: string) {
	if (!/^#[0-9a-f]{6}$/i.test(color)) throw Error("Text colour must be a hexadecimal RGB colour");
	const width = Math.min(MAX_EDGE, 20 + text.length * size * 2);
	const height = size * 2;
	checkSize(width, height);
	const source = `<svg xmlns="${svgNamespace}" width="${width}" height="${height}"><text x="10" y="${size}" font-family="Inter" font-size="${size}" fill="${color}">${escapeXml(text)}</text></svg>`;
	const options = await baseOptions();
	const layout = new Resvg(source, options);
	try {
		const bounds = layout.getBBox();
		if (!bounds) throw Error("Text has no glyphs available in the bundled font");
		try {
			const right = Math.min(width, Math.ceil(bounds.x + bounds.width));
			const bottom = Math.min(height, Math.ceil(bounds.y + bounds.height));
			if (right < 1 || bottom < 1) throw Error("Text has empty raster bounds");
			return render(source, { ...options, crop: { left: 0, top: 0, right, bottom } });
		} finally {
			bounds.free();
		}
	} finally {
		layout.free();
	}
}
