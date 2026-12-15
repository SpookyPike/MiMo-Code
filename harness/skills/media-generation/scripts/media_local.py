#!/usr/bin/env python3
"""Local media processing. No image uploads, provider calls, or generation quota."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import sys
import uuid

OUTPUT_ROOT = Path(os.environ.get("MIMOCODE_MEDIA_DIR", str(Path.home() / ".local/share/mimocode/generated-media")))
LOCAL_MODELS = ("isnet-general-use", "u2net", "u2netp", "u2net_human_seg", "isnet-anime")


def pillow():
    try:
        from PIL import Image, ImageChops, ImageEnhance, ImageFilter, ImageOps
        return Image, ImageChops, ImageEnhance, ImageFilter, ImageOps
    except ImportError as exc:
        raise ValueError("Pillow is missing; use the installed media-tools virtual environment") from exc


def load_image(path):
    Image, _, _, _, ImageOps = pillow()
    p = Path(path).expanduser().resolve()
    if not p.is_file():
        raise ValueError(f"Input image does not exist: {p}")
    with Image.open(p) as im:
        if getattr(im, "n_frames", 1) != 1:
            raise ValueError("Animated/multi-frame inputs need an explicitly selected frame")
        im.load()
        return ImageOps.exif_transpose(im).copy(), p


def image_info(path, require_transparency=False):
    image, p = load_image(path)
    alpha = image.convert("RGBA").getchannel("A")
    hist = alpha.histogram()
    total = image.width * image.height
    info = dict(path=str(p), bytes=p.stat().st_size, width=image.width, height=image.height,
                mode=image.mode, sha256=hashlib.sha256(p.read_bytes()).hexdigest(),
                has_alpha_channel=("A" in image.getbands() or "transparency" in image.info),
                alpha_min=alpha.getextrema()[0], alpha_max=alpha.getextrema()[1],
                transparent_pixels=hist[0], soft_edge_pixels=sum(hist[1:255]),
                opaque_pixels=hist[255], total_pixels=total)
    info["has_transparency"] = info["alpha_min"] < 255
    info["usable_cutout"] = info["alpha_min"] < 255 and info["alpha_max"] > 0
    if require_transparency and not info["usable_cutout"]:
        raise ValueError("Output is fully opaque or fully transparent; not a usable transparent cutout")
    return info


def write_json(path, data):
    path = Path(path)
    with path.open("x", encoding="utf-8") as stream:
        os.chmod(path, 0o600)
        json.dump(data, stream, ensure_ascii=False, indent=2)
        stream.write("\n")


def save_result(image, args, operation, parameters, source, require_transparency=False):
    root = Path(args.outdir).expanduser() if args.outdir else OUTPUT_ROOT / datetime.now().strftime("%Y%m%d")
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    import re
    name = re.sub(r"[^A-Za-z0-9._-]", "-", args.name or operation)[:80]
    stem = datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + name + "-" + uuid.uuid4().hex[:8]
    dest = root / (stem + ".png")
    with dest.open("xb") as stream:
        os.chmod(dest, 0o600)
        image.save(stream, format="PNG")
    try:
        info = image_info(dest, require_transparency)
    except Exception:
        dest.unlink(missing_ok=True)
        raise
    meta_path = root / (stem + ".meta.json")
    result = dict(status="completed", operation=operation, backend="local", provider_calls=0,
                  created_at=datetime.now(timezone.utc).isoformat(), input=str(source),
                  input_sha256=hashlib.sha256(source.read_bytes()).hexdigest(),
                  parameters=parameters, files=[info], metadata_path=str(meta_path.resolve()))
    write_json(meta_path, result)
    return result


def cutout(args):
    image, source = load_image(args.input)
    Image, ImageChops, _, _, _ = pillow()
    if args.mask:
        if args.alpha_matting or args.post_process_mask:
            raise ValueError("A supplied mask is applied directly; matting/post-processing flags require rembg")
        mask, _ = load_image(args.mask)
        if mask.size != image.size:
            raise ValueError("Mask size must match the input image after orientation correction")
        mask = mask.convert("L")
        result = image.convert("RGBA")
        result.putalpha(ImageChops.multiply(result.getchannel("A"), mask))
        backend = "user-mask"
    else:
        try:
            from rembg import new_session, remove
        except ImportError as exc:
            raise ValueError("rembg is unavailable; use ~/.local/share/mimocode/media-tools/venv/bin/python") from exc
        os.environ.setdefault("OMP_NUM_THREADS", "4")
        session = new_session(args.model, providers=["CPUExecutionProvider"])
        result = remove(image.convert("RGBA"), session=session,
                        alpha_matting=args.alpha_matting,
                        alpha_matting_foreground_threshold=args.foreground_threshold,
                        alpha_matting_background_threshold=args.background_threshold,
                        alpha_matting_erode_size=args.erode_size,
                        post_process_mask=args.post_process_mask)
        if isinstance(result, bytes):
            from io import BytesIO
            result = Image.open(BytesIO(result)).copy()
        result = result.convert("RGBA")
        backend = args.model
    if args.mask_only:
        # A mask is evidence, not an RGBA cutout; report its mode accurately.
        result = result.getchannel("A")
    return save_result(result, args, "mask" if args.mask_only else "cutout",
                       dict(model=backend, alpha_matting=args.alpha_matting,
                            foreground_threshold=args.foreground_threshold,
                            background_threshold=args.background_threshold, erode_size=args.erode_size,
                            mask_path=str(Path(args.mask).expanduser().resolve()) if args.mask else None,
                            mask_sha256=hashlib.sha256(Path(args.mask).expanduser().read_bytes()).hexdigest() if args.mask else None,
                            post_process_mask=args.post_process_mask, mask_only=args.mask_only),
                       source, require_transparency=not args.mask_only)


def enhance(args):
    image, source = load_image(args.input)
    _, _, ImageEnhance, ImageFilter, ImageOps = pillow()
    alpha = image.convert("RGBA").getchannel("A")
    rgb = image.convert("RGB")
    if args.denoise:
        rgb = rgb.filter(ImageFilter.MedianFilter(args.denoise))
    if args.autocontrast:
        rgb = ImageOps.autocontrast(rgb, cutoff=0.5)
    for name, cls in (("brightness", ImageEnhance.Brightness), ("contrast", ImageEnhance.Contrast),
                      ("color", ImageEnhance.Color), ("sharpness", ImageEnhance.Sharpness)):
        value = getattr(args, name)
        if not math.isfinite(value) or not 0 <= value <= 5:
            raise ValueError(f"{name} must be finite and between 0 and 5")
        rgb = cls(rgb).enhance(value)
    rgb.putalpha(alpha)
    params = {key: getattr(args, key) for key in ("brightness", "contrast", "color", "sharpness", "denoise", "autocontrast")}
    params["method"] = "deterministic filters; no invented detail or AI super-resolution"
    return save_result(rgb, args, "enhance-preserve", params, source)


def upscale(args):
    image, source = load_image(args.input)
    Image, _, _, _, _ = pillow()
    if args.width or args.height:
        if args.scale is not None:
            raise ValueError("Choose scale or width/height, not both")
        width = args.width or round(image.width * args.height / image.height)
        height = args.height or round(image.height * args.width / image.width)
    else:
        scale = args.scale if args.scale is not None else 2
        if not math.isfinite(scale) or not 0 < scale <= 8:
            raise ValueError("scale must be greater than 0 and no more than 8")
        width, height = round(image.width * scale), round(image.height * scale)
    if min(width, height) < 1 or width * height > 100_000_000:
        raise ValueError("Output dimensions must be positive and at most 100 million pixels")
    result = image.resize((width, height), Image.Resampling.LANCZOS)
    return save_result(result, args, "resize", dict(width=width, height=height,
                       method="Lanczos interpolation; not AI super-resolution"), source)


def composite(args):
    image, source = load_image(args.input)
    Image, _, _, _, ImageOps = pillow()
    image = image.convert("RGBA")
    if args.background:
        bg, _ = load_image(args.background)
        bg = ImageOps.fit(bg.convert("RGBA"), image.size, method=Image.Resampling.LANCZOS)
    else:
        from PIL import ImageColor
        bg = Image.new("RGBA", image.size, ImageColor.getcolor(args.color, "RGBA"))
    result = Image.alpha_composite(bg, image)
    if result.getchannel("A").getextrema()==(255,255):
        result=result.convert("RGB")
    return save_result(result, args, "composite", dict(background=args.background, color=args.color), source)


def add_parsers(sub):
    def common(p):
        p.add_argument("--input", required=True, help="local input image; original is preserved")
        p.add_argument("--outdir")
        p.add_argument("--name")
    p = sub.add_parser("cutout", help="remove a background locally and verify actual transparency")
    common(p)
    p.add_argument("--model", choices=LOCAL_MODELS, default="isnet-general-use")
    p.add_argument("--mask", help="apply an existing grayscale alpha mask; white keeps, black removes")
    p.add_argument("--mask-only", action="store_true")
    p.add_argument("--alpha-matting", action="store_true")
    p.add_argument("--post-process-mask", action="store_true")
    p.add_argument("--foreground-threshold", type=int, default=240)
    p.add_argument("--background-threshold", type=int, default=10)
    p.add_argument("--erode-size", type=int, default=10)
    p = sub.add_parser("enhance-local", help="local color/contrast/denoise/sharpness adjustment")
    common(p)
    p.add_argument("--brightness", type=float, default=1.0)
    p.add_argument("--contrast", type=float, default=1.03)
    p.add_argument("--color", type=float, default=1.0)
    p.add_argument("--sharpness", type=float, default=1.15)
    p.add_argument("--denoise", type=int, choices=[0, 3, 5], default=0)
    p.add_argument("--autocontrast", action="store_true")
    p = sub.add_parser("upscale", help="local Lanczos resize; preserves alpha, no generation call")
    common(p)
    p.add_argument("--scale", type=float)
    p.add_argument("--width", type=int)
    p.add_argument("--height", type=int)
    p = sub.add_parser("composite", help="composite a cutout over a color or image locally")
    common(p)
    g = p.add_mutually_exclusive_group()
    g.add_argument("--background")
    g.add_argument("--color", default="white")
    p = sub.add_parser("inspect", help="inspect dimensions and actual alpha pixels")
    p.add_argument("--input", required=True)
    p.add_argument("--require-transparency", action="store_true")


def dispatch(args):
    if args.cmd == "inspect":
        return image_info(args.input, args.require_transparency)
    if args.cmd == "cutout":
        if not 0 <= args.background_threshold < args.foreground_threshold <= 255 or args.erode_size < 0:
            raise ValueError("Matting thresholds need 0 <= background < foreground <= 255 and erosion >= 0")
        return cutout(args)
    if args.cmd == "enhance-local":
        return enhance(args)
    if args.cmd == "upscale":
        return upscale(args)
    if args.cmd == "composite":
        return composite(args)
    raise ValueError("Unknown local operation")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)
    add_parsers(sub)
    args = parser.parse_args()
    try:
        result = dispatch(args)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (ValueError, OSError, ImportError) as exc:
        print(json.dumps(dict(error="local-media", detail=str(exc))), file=sys.stderr)
        return 9


if __name__ == "__main__":
    raise SystemExit(main())
