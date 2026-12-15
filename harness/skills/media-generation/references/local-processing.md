# Local cutouts, enhancement and compositing

These operations run on the machine. They do not upload the image or consume
Token Plan generation quota. They preserve the original file and write unique
PNG outputs plus private metadata. Local segmentation changes the alpha/matte;
it does not generate a replacement subject. Visual edge review is still needed.

## Runtime

Installed in `~/.local/share/mimocode/media-tools/venv/`, separate from project
and system packages: rembg 2.0.85 with CPU ONNX Runtime and Pillow. The default
`isnet-general-use` segmentation model is already cached. Other selected models
may download their weights on first use; no image is sent with that download.
`python3 media_gen.py doctor` reports dependencies/cache without a provider call.
The network helper remains stdlib-based; local commands dispatch to this runtime.
Installed package versions are recorded in the runtime's `requirements.lock`.

## Remove a background or produce a mask

```bash
MG=~/.config/mimocode/skills/media-generation/scripts/media_gen.py
python3 "$MG" cutout --input product.png
python3 "$MG" cutout --input portrait.jpg --alpha-matting
python3 "$MG" cutout --input product.png --mask-only
python3 "$MG" cutout --input product.png --mask alpha-mask.png
python3 "$MG" inspect --input cutout.png --require-transparency
```

Models: `isnet-general-use` (default general purpose), `u2net` (general),
`u2netp` (small/fast, lower detail), `u2net_human_seg` (people), `isnet-anime`
(illustrated subjects). This selector chooses a local segmentation model,
not a plan generation model. Automatic route choice does not silently switch
from a user-named generator to a segmentation service.

For difficult hair/soft edges, `--alpha-matting` can improve the matte but costs
more CPU time. Optional controls: `--foreground-threshold` (240),
`--background-threshold` (10), `--erode-size` (10), `--post-process-mask`.
A supplied mask bypasses segmentation and applies its grayscale alpha directly:
white keeps, black removes, gray gives partial coverage. It must match the
oriented input's dimensions. Existing alpha is multiplied by the supplied mask.

Cutout outputs are rejected if entirely opaque or entirely transparent. Inspect
reports real alpha extrema, transparent/soft/opaque pixel counts and dimensions.
A valid alpha channel proves transparency, not perfect segmentation. Look for
missing hair, product holes, shadows, halos and discarded text. Mask-only mode
writes a grayscale mask and does not claim it is a transparent RGBA asset.

## Enhancement and resizing

```bash
python3 "$MG" enhance --input photo.png --mode preserve --denoise 3 --contrast 1.05 --sharpness 1.2
python3 "$MG" enhance --input photo.png --mode preserve --brightness 1.1 --color 1.05 --autocontrast
python3 "$MG" upscale --input cutout.png --scale 2
python3 "$MG" upscale --input cutout.png --width 2400
```

Preserve enhancement defaults to brightness/color 1.0, contrast 1.03 and
sharpness 1.15. Factors range 0–5. Denoise is an optional median filter of size
3 or 5 and can soften detail. These are deterministic adjustments, not AI
restoration; alpha is preserved. `enhance-local` exposes the same local engine.
For generative reconstruction use `enhance --mode generative` and inspect any
changes to faces, labels and geometry.

`upscale` uses Lanczos interpolation and preserves alpha. It accepts a scale
(up to 8), a width, a height, or explicit width and height. Supplying just one
dimension preserves aspect; supplying both intentionally changes it. Outputs
are capped at 100 million pixels. It does not recover unknown original detail
or claim learned super-resolution.

## Background replacement without redrawing the subject

```bash
python3 "$MG" composite --input cutout.png --color '#F5F0E8'
python3 "$MG" composite --input cutout.png --background studio.png
```

Use a cutout as input; an opaque input naturally covers the background. A
background image is fitted/cropped to the foreground canvas. This is local
compositing; generative relighting/contact shadows require a separate image edit.

## Sources

- [rembg upstream API, models and matting guidance](https://github.com/danielgatis/rembg)
- [Pillow image operations](https://pillow.readthedocs.io/en/stable/reference/ImageOps.html)
- [Pillow enhancement factors](https://pillow.readthedocs.io/en/stable/reference/ImageEnhance.html)
