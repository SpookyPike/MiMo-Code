# Image generation and editing

Verified against official Model Studio documentation on 2026-10-19. These
capabilities describe the seven-model Token Plan list supplied by the user;
additional provider models are not silently added or used.

## Models and limits

| Capability | Qwen Image 3.0 Pro | Wan 2.7 Image | Wan 2.7 Image Pro |
| --- | --- | --- | --- |
| New images and prompt-directed editing | Yes | Yes | Yes |
| Input reference images | 0 for generation; 1–3 for edits | 0–9 | 0–9 |
| Ordinary outputs per request | 1–6 | 1–4 | 1–4 |
| Related/sequential set | No | Up to 12 | Up to 12 |
| Output pixel area | 512²–2048² | 768²–2048² | 768²–4096² for ordinary T2I; other modes up to 2048² |
| Resolution syntax | `width*height` or `widthxheight` | `1K`, `2K`, or explicit dimensions | Also `4K`, only ordinary T2I |
| Output aspect | At most 8:1 either direction | Same | Same |
| Region boxes | No dedicated bbox option | Up to 2 per input image | Same |
| Brand palette | No dedicated palette option | 3–10 weighted HEX colors | Same |
| Negative prompt | Yes | Not documented; use positive instructions | Same |
| Thinking | T2I/I2I with prompt rewriting | Ordinary T2I only | Same |
| Native transparent output guarantee | Not documented | Not documented | Not documented |

Pixel-area limits are not fixed maximum side lengths. For example, a panoramic
canvas can have a side longer than 2048 while staying within the allowed area.
The helper validates area and aspect, not an invented square-only restriction.
Wan editing/sets cannot use 4K; `upscale` is a separate local interpolation step.

## Ordinary generation and editing

```bash
MG=~/.config/mimocode/skills/media-generation/scripts/media_gen.py
python3 "$MG" image --prompt "Editorial infographic with precise labels" --size '1536*1024'
python3 "$MG" image --ref photo.png --prompt "Replace the background with a bright studio; preserve the product, label and shape" --size '1536*1024'
python3 "$MG" image --ref person.png --ref jacket.png --prompt "Put the jacket from image 2 on the person in image 1; preserve identity"
python3 "$MG" image --prompt "Four distinct hero concepts" --iteration --n 4
python3 "$MG" image --prompt "Final landscape artwork" --size 4K --quality final
```

Image edits can express object addition/removal, background replacement,
restoration/colorization, relighting, style changes, text correction, viewpoint
changes, reference fusion and new framing/expanded compositions. State what
must stay fixed. These remain generative operations: inspect identity, lettering,
geometry and unchanged regions; do not promise pixel-exact preservation or a
fixed-canvas masked edit that the API does not expose.

Use `--quality final` for an explicit larger/thinking pass. New-image defaults are one
1024² Qwen or 1K Wan draft with thinking disabled. Qwen edits leave framing
automatic unless a canvas size is requested; Wan tiers follow input aspect. The option controls size and
thinking, not a fictional provider quality parameter.

### Qwen controls

- `--negative '<unwanted elements>'`, `--seed 42`, `--n 1..6`.
- `--extend-mode direct`: prompt enhancement for generation and editing.
- `--extend-mode agent`: more elaborate enhancement for text-to-image only.
- `--extend-mode off`: send the prompt directly, with thinking disabled.
- `--thinking on|off|auto`: auto enables thinking only for final quality.
  Explicit thinking on with rewriting off is rejected.
- `--watermark` enables the provider watermark; the helper defaults it off.

Qwen accepts JPG/JPEG, PNG, BMP, TIFF, WEBP and GIF input, up to 10 MB per
image. Input sides are 1–8000 pixels and aspect at most 10:1; 384–2048 sides
are recommended. The helper requires a single frame for animated inputs.

### Wan region editing

```bash
python3 "$MG" image --ref desk.png \
  --prompt "Remove the clock in the specified region; preserve the rest" \
  --bbox '[[[100,80,220,200]]]'
```

`--bbox` accepts inline JSON or a JSON file. There is one entry per reference
image, with up to two `[x1,y1,x2,y2]` boxes. Coordinates use the original image
pixels; `[]` means that reference has no region boxes. A box is not an exact
segmentation mask.

### Sequential sets and palettes

```bash
python3 "$MG" image --prompt "The same character across six scenes: ..." --sequential --n 6 --size 2K
python3 "$MG" image --prompt "Brand poster" \
  --palette '[{"hex":"#112233","ratio":"50.00%"},{"hex":"#EEDDCC","ratio":"30.00%"},{"hex":"#FF8800","ratio":"20.00%"}]'
```

A set's `--n` is a ceiling; the service may return fewer images. Palettes cannot
be combined with sequential mode. Ratios need two decimal places and a total
of exactly 100.00%. Thinking is unavailable for reference-image edits and sets.
Wan prompts are limited to 5000 characters. Reference inputs accept JPG/JPEG,
PNG, BMP and WEBP, at most 20 MB, sides 240–8000 pixels, aspect at most 8:1.
Transparent inputs must first be composited onto an opaque background.

## Enhancement and transparent assets

```bash
# Content-preserving local adjustments (no provider quota).
python3 "$MG" enhance --input old-photo.png --mode preserve --denoise 3
# Generative restoration (may redraw details; standard editing limits apply).
python3 "$MG" enhance --input old-photo.png --mode generative \
  --prompt "Remove scratches and colorize naturally; preserve the person's features"
# Existing image -> verified transparent PNG, without a generation call.
python3 "$MG" cutout --input product.png
# New asset -> generation + local cutout; the original generation is also kept.
python3 "$MG" image --prompt "A single isolated ceramic vase, fully visible" --transparent
```

`--transparent` is local postprocessing, not a claim that these plan models
have native alpha generation. Keep a simple, contrasting generated background
for easier segmentation. `cutout` does not generate or redraw the subject.
See [local processing](local-processing.md) for masks, matting and compositing.

## Sources

- [Qwen image API](https://help.aliyun.com/en/model-studio/qwen-image-generation-and-editing-api-reference)
- [Qwen editing examples](https://help.aliyun.com/en/model-studio/qwen-image-edit-guide)
- [Wan image API](https://help.aliyun.com/en/model-studio/wan-image-generation-and-editing-api-reference)
- [Token Plan photo restoration](https://help.aliyun.com/en/model-studio/token-plan-playbook-old-photo)
