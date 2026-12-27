# Images

Images gives session agents offline tools to inspect, edit and convert workspace images. ImageMagick WASM handles raster images, and resvg renders SVGs. Both use bundled Inter and Niphra fonts or a font explicitly supplied from the workspace.

Use `rcarmo__images__tools__help` for operations and recipes, `rcarmo__images__tools__process` for one image operation, or `rcarmo__images__tools__magick` for a bounded pipeline of qualified ImageMagick operations. The paged help inventory accounts for 267 binding methods, with 190 callable operations and 64 drawing members available through typed commands. The tools accept JPEG, PNG, WebP, GIF, TIFF, AVIF and a restricted SVG subset. Output is always raster. Examples include resizing, cropping, compositing, colour adjustment, frame extraction and building a GIF from a spritesheet. GIF encoding uses ImageMagick.

Paths are relative to the conversation’s working folder. The agent needs Work on its session machine. Outputs default to a new name; replacing a regular file requires an explicit output and `overwrite: true`. Frame extraction only creates a new directory. Processing remote workspace files transfers bounded bytes to the Pi worker for local encoding. It does not install a tool on the remote machine, contact external sites or call a model.

SVG rendering accepts shapes, text, gradients and local fragment references. It refuses URLs, stylesheets, scripts, embedded images and foreign markup. Inter is the default. Choose Niphra Sans, Serif or Mono, or declare a workspace TTF or OTF for one job. This does not load system fonts or reproduce the browser’s full font fallback stack. Use `strip_metadata: true` when preparing a file to share; supported profiles can otherwise survive encoding.

The authored code is MIT. [Third-party notices](https://github.com/rcarmo/pi-roam-plugins/blob/main/plugins/images/vendor/PROVENANCE.md) document the codec, resvg and bundled font licences, exact assets and replacement instructions.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.images
```
