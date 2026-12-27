import type { ImageProcessParams } from "../contract.ts";
import type { RasterFormat } from "./limits.ts";
export type Operation = Omit<ImageProcessParams, "input" | "output" | "overlay" | "overwrite">;
export type InputFormat = RasterFormat | "svg";
export type RasterCodecRequest = {
	action: "edit";
	input: RasterFormat;
	format: RasterFormat;
	bytes: Uint8Array;
	maxPixels: number;
	operation: Operation;
	autoOrient?: boolean;
	layer?: { bytes: Uint8Array; input: RasterFormat };
};
export type RasterCodecResult = {
	width: number;
	height: number;
	frames: number;
	bytes?: Uint8Array;
	images?: Uint8Array[];
	info?: Record<string, number | boolean | string | null | number[] | undefined>;
};
export type Job = {
	action: "process";
	input: InputFormat;
	format: RasterFormat;
	operation: Operation;
	overlay?: InputFormat;
};
