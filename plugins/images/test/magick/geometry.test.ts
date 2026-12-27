import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { magickRunner } from "../../run-codec.ts";

const real = magickRunner(fileURLToPath(new URL("../../", import.meta.url)));
const fixture = new PNG({ width: 8, height: 6 });
for (let y = 0; y < fixture.height; y++)
	for (let x = 0; x < fixture.width; x++) fixture.data.set([x * 26, y * 34, 128, 255], (y * fixture.width + x) * 4);
const input = PNG.sync.write(fixture);

it("runs a sequential Magick pipeline and checks the geometry and pixels", async () => {
	const result = await real(
		{
			action: "magick",
			inputs: [{ type: "png", length: input.length }],
			sources: [],
			format: "png",
			steps: [
				{ op: "image.crop", args: { x: 1, y: 1, width: 5, height: 3 } },
				{ op: "image.flop", args: {} },
				{ op: "image.transpose", args: {} },
				{ op: "image.resetPage", args: {} },
				{ op: "image.strip", args: {} },
			],
		},
		[input],
		undefined,
	);
	assert.deepEqual([result.width, result.height, result.frames], [3, 5, 1]);
	const raster = PNG.sync.read(Buffer.from(result.bytes!));
	assert.deepEqual([...raster.data.subarray(0, 4)], [130, 34, 128, 255]);
	assert.deepEqual([...raster.data.subarray(-4)], [26, 102, 128, 255]);
});

it("qualifies rotation, flip, transverse, resize and trim, and checks a generated canvas", async () => {
	const result = await real(
		{
			action: "magick",
			inputs: [{ type: "png", length: input.length }],
			sources: [],
			format: "png",
			steps: [
				{ op: "image.flip", args: {} },
				{ op: "image.transverse", args: {} },
				{ op: "image.rotate", args: { degrees: 90 } },
				{ op: "image.resize", args: { width: 4, height: 3 } },
			],
		},
		[input],
		undefined,
	);
	assert.deepEqual([result.width, result.height], [4, 3]);
	const pixels = PNG.sync.read(Buffer.from(result.bytes!)).data;
	assert.notEqual(pixels[0], pixels.at(-4));
	const canvas = await real(
		{
			action: "magick",
			inputs: [],
			sources: [],
			canvas: { width: 6, height: 5, color: "#c02080" },
			format: "png",
			steps: [{ op: "image.trim", args: {} }],
		},
		[],
		undefined,
	);
	assert.deepEqual([canvas.width, canvas.height], [1, 1]);
});

it("auto-orients a JPEG from its actual orientation tag", async () => {
	const encoded = await real(
		{
			action: "magick",
			inputs: [{ type: "png", length: input.length }],
			sources: [],
			format: "jpeg",
			steps: [{ op: "image.strip", args: {} }],
		},
		[input],
		undefined,
	);
	const exif = Buffer.from([
		255, 225, 0, 34, 69, 120, 105, 102, 0, 0, 73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 18, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0,
		0, 0, 0,
	]);
	const jpeg = Buffer.from(encoded.bytes!);
	const oriented = Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
	const result = await real(
		{
			action: "magick",
			inputs: [{ type: "jpeg", length: oriented.length }],
			sources: [],
			format: "png",
			steps: [{ op: "image.autoOrient", args: {} }],
		},
		[oriented],
		undefined,
	);
	assert.deepEqual([result.width, result.height], [6, 8]);
});
