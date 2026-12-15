# Video creation, editing and recovery

Verified 2026-10-19. Use only the models in the user's plan. A video request
spends plan quota; explicit video intent authorizes the requested operation,
not an unbounded collection of retries or variations.

## Routing

| Input / requested capability | Model |
| --- | --- |
| Text-only, ordinary short clip | `happyhorse-1.1-t2v` |
| One image strictly defines the starting frame | `happyhorse-1.1-i2v` |
| 1–9 images supply subjects/style, not the exact first frame | `happyhorse-1.1-r2v` |
| First+last frame, 10 images, video/audio/document/webpage inputs, advanced controls, 2 or 16–30 seconds, smart duration | `wan3.0-video` |

A named model is respected or rejected with a concrete incompatibility. To use
Wan3 for an otherwise ordinary request, explicitly name it when the user chose
Wan3. A single image used as a reference is still R2V, not I2V.

## Shared controls and HappyHorse

`--resolution 480P|720P|1080P`, `--duration <integer>`, `--seed <integer>`,
`--watermark`, `--max-wait <seconds>`, `--outdir`, `--name`, `--dry-run`,
`--submit-only`. Defaults: 720P, 5 seconds, watermark off, bounded polling for
600 seconds. Seed stabilizes results but does not guarantee identical media.

HappyHorse supports 3–15 seconds. Its T2V and R2V modes both support ratios
`16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `4:5`, `5:4`, `9:21`, `21:9`. I2V follows
the first-frame aspect and rejects `--ratio`. Prompts allow 5000 non-Chinese
characters / 2500 Chinese characters; R2V image references use `[Image 1]`, etc.

```bash
MG=~/.config/mimocode/skills/media-generation/scripts/media_gen.py
python3 "$MG" video --prompt "A quiet lake at sunrise" --ratio 16:9
python3 "$MG" video --first-frame mockup.png --prompt "The UI gently animates"
python3 "$MG" video --ref character.png --ref room.png \
  --prompt "The person in [Image 1] walks through the room in [Image 2]" --ratio 9:16
```

HappyHorse first-frame images need sides >=300 pixels, aspect <=2.5:1;
reference images need a shortest side >=400 pixels. JPG/JPEG, PNG and WEBP,
up to 20 MB each. Input can be a local file (encoded by the helper), a public
HTTP(S) URL, or image data URL. I2V can omit the prompt; R2V/T2V require one.

## Wan3: supported modes

```bash
# Text video, native audio control, up to 30 seconds.
python3 "$MG" video --model wan3.0-video --prompt "A cinematic product demonstration" --duration 20 --audio off
# Strict first and last frame; cannot mix these with any reference media.
python3 "$MG" video --first-frame start.png --last-frame end.png --prompt "A smooth transition" --duration 8
# Images plus motion/audio references.
python3 "$MG" video --ref subject.png \
  --ref-video 'https://example.org/motion.mp4' \
  --ref-audio 'https://example.org/music.wav' \
  --prompt "Image 1 follows the movement of Video 1 with Audio 1"
# Edit / extend an existing video.
python3 "$MG" video --ref-video 'https://example.org/clip.mp4' --video-mode edit --prompt "Change the scene to clay animation"
python3 "$MG" video --ref-video 'https://example.org/clip.mp4' --video-mode extend --prompt "The character continues walking" --duration 5
# Source-document / public-webpage video.
python3 "$MG" video --file 'https://example.org/product.pdf' --prompt "Make a product explainer"
python3 "$MG" video --link 'https://example.org/product' --prompt "Summarize the product visually"
```

Example URLs must be replaced with actual accessible media. The helper does
not upload private videos/audio/documents to an arbitrary file-sharing site.
For these types supply public HTTP(S) or provider-generated temporary OSS URLs;
local images are encoded directly. Upload local non-image media with the bundled provider upload command:

```bash
python3 "$MG" upload --input clip.mp4 --kind video
python3 "$MG" upload --input music.wav --kind audio
python3 "$MG" upload --input product.pdf --kind file
# Then pass the returned oss:// URL to --ref-video, --ref-audio or --file.
```

Uploads use the same Token Plan workspace, select Wan3.0, and send the file to
provider-issued temporary private storage. Returned URLs expire after 48 hours
and must be used with the same account/model. Temporary policy/access credentials
are neither printed nor saved. The helper automatically adds the required OSS
resource-resolution header on the subsequent model request. `upload --dry-run`
validates the local file and describes the operation without uploading it.
Provider availability of the upload endpoint is still checked at runtime; it
does not silently switch to another region, paid endpoint or file-sharing host.

Wan3 options:

- `--duration 2..30` or `-1` for service-chosen duration. Smart duration can
  increase the billed workload; use it when the requested result needs it.
- `--audio on|off|auto`: auto leaves the service default. Applies to output
  audio; the reference audio belongs in `--ref-audio`.
- `--prompt-extend on|off|auto`: documents and webpages require rewriting on.
- `--ratio adaptive|21:9|16:9|4:3|1:1|3:4|9:16`. Extension requires adaptive.
- `--video-mode edit|extend` requires video input and adds that explicit intent
  to the prompt. Omit this flag for general motion/subject reference generation.
- `--input-video-seconds <total>` supplies known total reference-video duration
  for preflight validation. Input video plus output must fit within 30 seconds.
  When omitted, remote durations and format constraints are checked by the API.
- `--media-json <inline-JSON-or-file>` passes an ordered array of `type`/`url`
  objects. It cannot mix with individual input flags. Use it when reference
  order matters. Image and video numbering are counted separately.

Wan3 media limits:

| Input type | Limit |
| --- | --- |
| `first_frame`, `last_frame` | At most one each; last frame needs first |
| `reference_image` | At most 10 |
| `reference_video` | At most 5; each 1–15 s; combined <=15 s; MP4/MOV, <=100 MB each, >=16 fps |
| `reference_audio` | At most 5; each 1–15 s; combined <=15 s; WAV/MP3, <=15 MB each |
| `file` | At most one, <=100 MB, <=50 pages where applicable |
| `link` | At most one public page; no authenticated browsing |

First/last frames cannot mix with references, documents or links. Documents and
links are mutually exclusive; either can accompany image/video/audio references
for reference generation. Editing/extension accepts video with optional image
and audio references, not document/link sources. Images use JPG/JPEG, PNG, BMP
or WEBP, 240–8000 pixel sides, aspect <=8:1, <=20 MB; no transparent images.

Supported document formats include PDF, TXT/MD, DOC/DOCX, XLS/XLSX, PPT/PPTX,
KEY, PAGES and NUMBERS. Wan3 prompts allow up to 20,000 characters; media-only
requests are also supported. Output is MP4/H.264, documented at 30 fps; there
is no invented fps control. Availability and preview behavior depend on region.

## Durable jobs

```bash
python3 "$MG" video --prompt "A quiet lake" --submit-only
python3 "$MG" task <returned-task-id> --status-only
python3 "$MG" task <returned-task-id> --max-wait 600
# Legacy interface also resumes without requiring a new prompt.
python3 "$MG" video --poll-only <returned-task-id>
```

Submission saves a private task record before polling. A timeout means the
job may still run; resume the same ID. Generation submissions are never retried
automatically after an uncertain outcome. Read-only polling may retry transient
errors. Result URLs and task queries typically expire after 24 hours; the helper
downloads completed media immediately. For external image tasks without a local
record, use `task ID --kind image`. `--dry-run` never submits or polls.

## Sources

- [Wan3 complete API and material combinations](https://help.aliyun.com/en/model-studio/wan3-video-generation-api-reference)
- [HappyHorse text-to-video](https://www.alibabacloud.com/help/en/model-studio/happyhorse-text-to-video-api-reference)
- [HappyHorse first-frame video](https://help.aliyun.com/en/model-studio/happyhorse-image-to-video-api-reference)
- [HappyHorse reference video](https://help.aliyun.com/en/model-studio/happyhorse-reference-to-video-api-reference)

- [Provider temporary uploads](https://help.aliyun.com/en/model-studio/get-temporary-file-url)

## Recover a successful response without regeneration

If a download or local cutout fails after the provider finished, successful
responses are retained privately in the task record or the output root's
`requests/` directory. While result URLs are still valid:

```bash
python3 "$MG" recover --record /absolute/path/to/saved-request.json
```

This downloads the existing result and repeats any requested local cutout. It
makes no generation submission. Recovery does not extend an expired result URL.
