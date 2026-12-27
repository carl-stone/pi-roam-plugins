import { MagickColors, MagickGeometry } from "@imagemagick/magick-wasm";
import { n, type PrimitiveHandlers } from "./primitives-api.ts";

export const geometryHandlers: PrimitiveHandlers = {
	"image.autoOrient": ({ image }) => {
		image().autoOrient();
		return null;
	},
	"image.flip": ({ image }) => {
		image().flip();
		return null;
	},
	"image.flop": ({ image }) => {
		image().flop();
		return null;
	},
	"image.transpose": ({ image, checkExtent }) => {
		const frame = image();
		checkExtent(frame.height, frame.width);
		frame.transpose();
		return null;
	},
	"image.transverse": ({ image, checkExtent }) => {
		const frame = image();
		checkExtent(frame.height, frame.width);
		frame.transverse();
		return null;
	},
	"image.rotate": ({ image, checkExtent }, args) => {
		const frame = image(),
			angle = n(args, "degrees"),
			radians = ((angle % 180) * Math.PI) / 180;
		const c = Math.abs(Math.cos(radians)),
			s = Math.abs(Math.sin(radians));
		checkExtent(
			Math.max(1, Math.ceil(frame.width * c + frame.height * s)),
			Math.max(1, Math.ceil(frame.width * s + frame.height * c)),
		);
		frame.backgroundColor = MagickColors.Transparent;
		frame.rotate(angle);
		frame.resetPage();
		return null;
	},
	"image.crop": ({ image, checkExtent }, args) => {
		const frame = image(),
			x = n(args, "x"),
			y = n(args, "y"),
			w = n(args, "width"),
			h = n(args, "height");
		checkExtent(w, h);
		if (x + w > frame.width || y + h > frame.height) throw Error("Crop is outside the active frame");
		frame.crop(new MagickGeometry(x, y, w, h));
		frame.resetPage();
		return null;
	},
	"image.resize": ({ image, checkExtent }, args) => {
		const w = n(args, "width"),
			h = n(args, "height");
		checkExtent(w, h);
		image().resize(new MagickGeometry(w, h));
		return null;
	},
	"image.resetPage": ({ image }) => {
		image().resetPage();
		return null;
	},
	"image.trim": ({ image }) => {
		image().trim();
		return null;
	},
	"image.strip": ({ image }) => {
		image().strip();
		return null;
	},
};
