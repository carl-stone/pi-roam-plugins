# Use Images tools

Inspect or edit images from the active session’s working folder without a model call or native ImageMagick installation.

## Find and run an operation

Call `rcarmo__images__tools__help({})` for the index, or pass `operation` or `workflow` for a specific action or recipe. Use `rcarmo__images__tools__process` for one action. For example:

```js
return await tools.rcarmo__images__tools__process({
  action: "resize", input: "photo.jpg", output: "exports/preview.webp",
  width: 640, height: 640, fit: "inside", strip_metadata: true,
});
```

Inputs and overlays must be workspace-relative regular files. Use JPEG, PNG, WebP, GIF, TIFF, AVIF or a supported SVG. The codec detects input format from bytes; output is JPEG, PNG, WebP, GIF, TIFF or AVIF. Match any explicit output extension to `format`. Use `info` or `metadata` to inspect without writing. `frames` extracts PNG frames to a new directory when there is more than one frame. It never replaces a directory.

## Boundaries and side effects

Use a new path unless the person explicitly asks to replace a file. Replacement needs both `output` and `overwrite: true`. The plugin stages bytes before publishing. The filesystem API does not provide an atomic no-overwrite check or protect against an external directory change between checks. If a call is interrupted after publication begins, check the destination before retrying. Help is replay-safe; processing is not automatically replayed.

Inputs are limited to 16 MiB per file, or 5 MiB for SVG. Jobs accept at most 64 frames, 16,384 px per edge, 16 million aggregate pixels (32 million for a primary JPEG), and 32 MiB of encoded output. The Pi processes one job at a time per session worker. Remote files are read through the active execution environment and processed on the Pi. No image is sent to a provider. The result names files; use `read` separately when the model needs to see an image.

SVGs cannot use external resources, stylesheets, embedded images, scripts or host fonts. Text uses bundled Inter Regular and Bold; glyphs outside their coverage can be unavailable. Set `strip_metadata: true` for shared exports when applicable. Inspection returns profile summaries, not raw EXIF, XMP or ICC bytes.

A person must enable Images in Plugins and grant Work where needed. Images has no pane or gallery. It does not change model-tool settings.
