# Images

Images gives session agents offline tools to inspect, edit and convert workspace images. It uses PiClaw’s ImageMagick WASM codec, with resvg and bundled Inter Regular and Bold for SVG rendering and text overlays.

Use `rcarmo__images__tools__help` for operations and recipes, `rcarmo__images__tools__process` for a single PiClaw-style edit, or `rcarmo__images__tools__magick` for a bounded pipeline of qualified ImageMagick operations. The paged help inventory accounts for 267 binding methods, with 190 callable operations and 64 drawing members available through typed commands. The tools accept JPEG, PNG, WebP, GIF, TIFF, AVIF and a restricted SVG subset. Output is always raster. Examples include resizing, cropping, compositing, colour adjustment, frame extraction and building a GIF from a spritesheet. GIF encoding uses ImageMagick, as in the pinned PiClaw build.

Paths are relative to the conversation’s working folder. The agent needs Work on its session machine. Outputs default to a new name; replacing a regular file requires an explicit output and `overwrite: true`. Frame extraction only creates a new directory. Processing remote workspace files transfers bounded bytes to the Pi worker for local encoding. It does not install a tool on the remote machine, contact external sites or call a model.

SVG rendering uses bundled fonts only. It accepts shapes, text, gradients and local fragment references; external resources, stylesheets, scripts, embedded images and foreign markup are refused. Inter does not have the full multilingual fallback set used by PiClaw. Use `strip_metadata: true` when preparing a file to share; supported profiles can otherwise survive encoding.

The authored code is MIT. [Third-party notices](./vendor/PROVENANCE.md) document the codec, resvg and Inter licences, exact assets and replacement instructions.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.images
```
