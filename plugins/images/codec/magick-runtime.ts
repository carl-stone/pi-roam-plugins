// Fixed ImageMagick policy adapted from PiClaw v4.1.3 (MIT). See vendor/PROVENANCE.md.
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { ConfigurationFiles, initializeImageMagick, Magick, ResourceLimits } from "@imagemagick/magick-wasm";
import { MAX_EDGE, MAX_FRAMES, MAX_JPEG_PIXELS, MAX_PIXELS } from "./limits.ts";

// A production child owns one job. Tests using the public bindings share this preparation per process.
let init: Promise<unknown> | undefined;
export function initialiseMagick(camera = false): Promise<unknown> {
	init ??= load(camera);
	return init;
}

async function load(camera: boolean) {
	const config = ConfigurationFiles.default;
	config.policy.data = `<?xml version="1.0"?><policymap>
		<policy domain="delegate" rights="none" pattern="*"/>
		<policy domain="filter" rights="none" pattern="*"/>
		<policy domain="path" rights="none" pattern="*"/>
		<policy domain="path" rights="read|write" pattern="/tmp/magick-*"/>
		<policy domain="path" rights="read" pattern="/fonts/Inter-Regular.ttf"/>
		<policy domain="path" rights="read" pattern="/fonts/Inter-Bold.ttf"/>
		<policy domain="coder" rights="none" pattern="*"/>
		<policy domain="coder" rights="read|write" pattern="{JPEG,PNG,GIF,WEBP,TIFF,AVIF,HEIC}"/>
		<policy domain="coder" rights="read" pattern="XC"/>
	</policymap>`;
	await initializeImageMagick(await readFile(new URL("../vendor/raster-codec-scalar.wasm", import.meta.url)), config);
	ResourceLimits.width = BigInt(MAX_EDGE);
	ResourceLimits.height = BigInt(MAX_EDGE);
	ResourceLimits.area = BigInt(camera ? MAX_JPEG_PIXELS : MAX_PIXELS);
	ResourceLimits.disk = 0n;
	ResourceLimits.memory = (camera ? 256n : 128n) * 1024n * 1024n;
	ResourceLimits.maxMemoryRequest = (camera ? 192n : 64n) * 1024n * 1024n;
	ResourceLimits.maxProfileSize = 5n * 1024n * 1024n;
	ResourceLimits.listLength = BigInt(MAX_FRAMES + 1);
	ResourceLimits.time = 5n;
}

const fonts = new Set<string>();
export function interFont(weight: "regular" | "bold" = "regular") {
	const name = weight === "bold" ? "Inter-Bold.ttf" : "Inter-Regular.ttf";
	if (!fonts.has(name)) {
		Magick.addFont(name, readFileSync(new URL(`../vendor/fonts/${name}`, import.meta.url)));
		fonts.add(name);
	}
	return name;
}
