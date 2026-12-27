import { choice, nil, object, type PrimitiveSpec } from "./spec.ts";
export const compressionSpecs: readonly PrimitiveSpec[] = [
	{
		id: "image.setCompression",
		status: "adapted",
		effect: "mutate",
		args: object({ method: choice("none", "lzw", "zip") }),
		outputFormats: ["tiff"],
		result: nil,
		description: "Select none, LZW or ZIP compression for the active TIFF frame.",
		example: { method: "lzw" },
		restrictions:
			"Requires TIFF output. The selection applies to the active frame and may be lost if a later primitive replaces that frame.",
	},
];
