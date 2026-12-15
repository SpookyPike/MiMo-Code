---
name: media-generation
description: Generate and edit images or videos through the Alibaba Token Plan, and process images locally for transparent cutouts, enhancement, resizing and compositing. Use for visual assets, mockups, photo restoration, reference-based creation and video editing or animation.
---

# Media generation and image processing

Use the bundled helper for requests, model routing, downloads and provenance:

```bash
MG=~/.config/mimocode/skills/media-generation/scripts/media_gen.py
python3 "$MG" models
python3 "$MG" doctor
```

Network operations use the existing Token Plan credential and workspace host.
Do not print keys or substitute a pay-as-you-go endpoint. Model choice is driven
by requested capabilities; omit `--model` unless the user named one. An explicit
incompatible choice fails with an explanation instead of silently switching.

## Choose the operation

| Need | Operation / reference |
| --- | --- |
| New artwork, UI mockup, text-rich visual, ordinary image editing | `image`; [image workflows](references/images.md) |
| Remove background with real alpha, extract a mask, composite a product | `cutout`, `composite`; [local workflows](references/local-processing.md) |
| Improve an existing image | `enhance --mode preserve` for local filters; `--mode generative` for restoration/redrawing |
| Resize an asset | `upscale`; local Lanczos interpolation, not AI super-resolution |
| Video from text, a first frame or subject/style references | `video`; [video workflows](references/videos.md) |
| First/last frames, mixed video/audio references, document/webpage video, video editing/extension, long clips | Wan3.0 capabilities; [video workflows](references/videos.md) |
| Resume a submitted job or check its status | `task TASK_ID`; never submit again merely because polling timed out |

The supported plan models are Qwen Image 3.0 Pro, Wan 2.7 Image/Pro, Wan3.0
Video, and HappyHorse 1.1 T2V/I2V/R2V. Detailed parameter coverage, regional
caveats and official sources are in the references; load only the relevant one.

## Common commands

```bash
# Image draft; Qwen is the default for layout/text quality.
python3 "$MG" image --prompt "mobile fitness app today-screen mockup" --name today
# Edit an existing image; say exactly what must stay unchanged.
python3 "$MG" image --ref desk.png --prompt "Remove the clock; preserve the desk and lighting"
# Transparent asset: local segmentation, no generation call.
python3 "$MG" cutout --input product.png --name product-cutout
# Local contrast/clarity; generative mode can restore but may change details.
python3 "$MG" enhance --input photo.png --mode preserve
# Short video; images that START a clip use --first-frame, references use --ref.
python3 "$MG" video --first-frame mockup.png --prompt "Cards gently slide into place" --duration 5
# Inspect the exact redacted API request without using a credential or quota.
python3 "$MG" video --prompt "A quiet lake" --duration 20 --dry-run
```

## Evidence and cost

- Output defaults to `~/.local/share/mimocode/generated-media/`. Use `--outdir`
  in a repository when the requested asset belongs there. Originals are kept;
  each output has a unique filename and a private metadata sidecar.
- Stdout returns paths, selected model, parameters and status. Full redacted
  request/provenance stays in the sidecar. Inspect the actual image/video before
  presenting it; use the available image viewer or vision capability as needed.
- Start with one standard-resolution image or a 720P, 5-second video. Use
  larger batches, final quality, thinking, 4K or longer clips when the requested
  deliverable needs them. Announce long video runs before starting them.
- For existing-image background removal, resizing or simple adjustments, use
  local processing. `image --transparent` intentionally spends one generation
  operation and then performs a local cutout; it does not claim native alpha.
- Segmentation quality needs visual review. The helper verifies actual alpha
  and rejects an entirely opaque or entirely transparent cutout. A PNG filename
  alone is not evidence of transparency.
- Generative enhancement may alter identity, text or geometry. Use local
  adjustments for content-sensitive material; neither workflow invents a claim
  of recovered original detail. Editing caps at 2K-class output; Wan Pro 4K is
  for text-to-image, not editing/upscaling.

## Jobs and failures

Use `--submit-only` to persist a task ID and return immediately, then
`task TASK_ID --max-wait 600` to continue. `task TASK_ID --status-only` makes a
read-only status request. Task records live under the global output root in
`tasks/`; result links and task IDs generally expire after 24 hours. Media is
downloaded immediately on success. `video --poll-only TASK_ID` remains supported.

Generation submissions are not automatically retried after an uncertain
network outcome. Read-only polling retries transient network/rate-limit errors
within its deadline. Do not silently change model, endpoint or billed workload.

Errors are JSON on stderr: 2 input/routing, 3 credential, 4 provider/auth/quota,
5 network, 6 response schema, 7 failed/canceled/expired task, 8 polling timeout,
9 local processing/download. Relay the concrete cause and any saved task ID.
No generation request is made by `models`, `doctor`, `route`, or `--dry-run`.
