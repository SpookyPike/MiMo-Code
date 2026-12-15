#!/usr/bin/env python3
"""media_gen.py — deterministic image/video generation on the Alibaba Cloud
Model Studio TOKEN PLAN billing path (maas workspace host, /api/v1 native
DashScope endpoints). Stdlib only. No secrets are ever printed or written.

Model choice is decided by route_image()/route_video() from explicit input
semantics/capabilities — never by ad-hoc improvisation downstream.
"""
import argparse
import base64
from collections import Counter
from datetime import datetime, timezone
import hashlib
import json
import math
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse
import uuid
from pathlib import Path

# ---------------------------------------------------------------- baseline --

DEFAULT_BASE_URL = "https://token-plan.ap-southeast-1.maas.aliyuncs.com"
KEY_ENV = "BAILIAN_TOKEN_PLAN_API_KEY"
CONFIG_PATH = Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config"))) / "mimocode" / "mimocode.jsonc"
OUTPUT_DIR = Path(os.environ.get("MIMOCODE_MEDIA_DIR", str(Path.home() / ".local" / "share" / "mimocode" / "generated-media")))

IMAGE_ENDPOINT = "/api/v1/services/aigc/multimodal-generation/generation"
IMAGE_ASYNC_ENDPOINT = "/api/v1/services/aigc/image-generation/generation"
VIDEO_ENDPOINT = "/api/v1/services/aigc/video-generation/video-synthesis"
TASK_ENDPOINT = "/api/v1/tasks/"  # + task_id
LOCAL_SCRIPT = Path(__file__).with_name("media_local.py")
LOCAL_PYTHON = Path.home() / ".local/share/mimocode/media-tools/venv/bin/python"
VERSION = "2026.10.19"


class MediaError(Exception):
    """Actionable, concise error. exit_code classifies the failure family."""

    def __init__(self, kind, message, exit_code=1):
        super().__init__(f"[{kind}] {message}")
        self.kind = kind
        self.message = message
        self.exit_code = exit_code


# --------------------------------------------------------------- secrets --

def _strip_jsonc(text: str) -> str:
    out, i, n, instr = [], 0, len(text), False
    while i < n:
        c = text[i]
        if instr:
            out.append(c)
            if c == "\\":
                out.append(text[i + 1]); i += 2; continue
            if c == '"':
                instr = False
            i += 1
            continue
        if c == '"':
            instr = True; out.append(c); i += 1; continue
        if c == "/" and i + 1 < n and text[i + 1] == "/":
            while i < n and text[i] != "\n":
                i += 1
            continue
        if c == "/" and i + 1 < n and text[i + 1] == "*":
            i += 2
            while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                i += 1
            i += 2
            continue
        out.append(c); i += 1
    return re.sub(r",(\s*[}\]])", r"\1", "".join(out))


def resolve_api_key() -> str:
    """Same secret source as the running MiMo provider: env first, then the
    provider options in the global config. Never echoed, never re-stored.
    Env values must LOOK like a DashScope key (ASCII, sk-*): junk in the env
    (typos, placeholders) falls through to the config instead of failing."""
    key = os.environ.get(KEY_ENV, "").strip()
    if key and key.startswith("sk-") and re.fullmatch(r"[ -~]+", key):
        return key
    try:
        cfg = json.loads(_strip_jsonc(CONFIG_PATH.read_text(encoding="utf-8")))
        for provider in ("bailian-token-plan", "bailian-token-plan-openai"):
            k = ((cfg.get("provider") or {}).get(provider) or {}).get("options", {}).get("apiKey", "")
            if isinstance(k, str) and k.startswith("sk-") and re.fullmatch(r"[ -~]+", k):
                return k
    except (OSError, ValueError) as exc:
        raise MediaError("credential", f"cannot read fallback credential source: {exc}", 3)
    raise MediaError("credential", f"no usable key: {KEY_ENV} is unset or malformed and no provider apiKey in {CONFIG_PATH}", 3)


def base_url() -> str:
    value = os.environ.get("TOKEN_PLAN_MEDIA_BASE_URL", DEFAULT_BASE_URL).rstrip("/")
    parsed = urlparse(value)
    if (parsed.scheme != "https" or not (parsed.hostname or "").endswith(".maas.aliyuncs.com")
            or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path):
        raise MediaError("configuration", "Media base URL must be an HTTPS Model Studio workspace host, without path/query/credentials", 2)
    return value


# ------------------------------------------------------------------ http --

def _request(url: str, api_key: str, body=None, method: str = "POST", headers=None, timeout: int = 120):
    hdrs = {"Content-Type": "application/json"}
    if api_key:
        hdrs["Authorization"] = f"Bearer {api_key}"
    if headers:
        hdrs.update(headers)
    if body is not None and '"oss://' in json.dumps(body):
        hdrs["X-DashScope-OssResourceResolve"] = "enable"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            result = json.loads(resp.read().decode())
            if isinstance(result, dict) and result.get("code") and not result.get("output"):
                raise MediaError("api", f"code={result['code']} {result.get('message', '')}", 4)
            return resp.status, result
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode(errors="replace")
        try:
            parsed = json.loads(raw)
        except ValueError:
            parsed = {"message": raw[:400]}
        code = str(parsed.get("code") or "")
        msg = re.sub(r"sk-[A-Za-z0-9.\-_]{6,}", "<redacted>", str(parsed.get("message") or raw[:300]))
        rid = parsed.get("request_id", "")
        family = {
            "InvalidApiKey": "auth", "InvalidAuthentication": "auth", "AuthenticationError": "auth",
            "Throttling": "rate-limit", "AllocationQuota": "quota", "PostpaidBillOverdue": "billing",
            "InvalidParameter": "parameter",
        }.get(code, "http")
        if exc.code == 429:
            family = "rate-limit"
        elif exc.code in (401, 403):
            family = "auth" if "key" in msg.lower() or "auth" in msg.lower() else "billing"
        raise MediaError(family, f"HTTP {exc.code} code={code or 'n/a'} {msg}" + (f" request_id={rid}" if rid else ""), 4)
    except urllib.error.URLError as exc:
        raise MediaError("network", f"cannot reach {url}: {exc.reason}", 5)
    except (TimeoutError, OSError) as exc:
        raise MediaError("network", f"request interrupted ({type(exc).__name__}); submission outcome may be unknown, do not automatically resubmit", 5)
    except (ValueError, UnicodeError) as exc:
        raise MediaError("api", "provider returned an invalid JSON response; do not automatically repeat a generation request", 6) from exc


def _post_task(url: str, api_key: str, body) -> dict:
    status, data = _request(url, api_key, body, headers={"X-DashScope-Async": "enable"}, timeout=60)
    task_id = (data.get("output") or {}).get("task_id")
    if not task_id:
        raise MediaError("api", f"submission returned no task_id (HTTP {status}): {json.dumps(data)[:300]}", 6)
    return data


def _poll(task_id: str, api_key: str, max_wait: float, label: str) -> dict:
    """Bounded polling with capped backoff; never indefinite."""
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", task_id):
        _fail("invalid task ID")
    if not math.isfinite(max_wait) or max_wait <= 0:
        _fail("max-wait must be positive and finite")
    url = f"{base_url()}{TASK_ENDPOINT}{task_id}"
    deadline = time.monotonic() + max_wait
    delay = 5.0
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise MediaError("timeout", f"{label} task {task_id} still pending after {max_wait:.0f}s; resume this task ID, do not submit again", 8)
        try:
            _, data = _request(url, api_key, method="GET", timeout=max(0.1, min(30, remaining)))
        except MediaError as exc:
            if exc.kind not in ("network", "rate-limit"):
                raise
            time.sleep(min(delay, max(0, deadline - time.monotonic())))
            delay = min(delay * 1.5, 30.0)
            continue  # Read-only polling can retry; generation submissions cannot.
        status = (data.get("output") or {}).get("task_status", "UNKNOWN")
        if status == "SUCCEEDED":
            return data
        if status in ("FAILED", "CANCELED", "UNKNOWN"):
            out = data.get("output") or {}
            raise MediaError("task-failed", f"{label} task {status}: {out.get('code', '')} {out.get('message', '')} (task_id={task_id})", 7)
        if status not in ("PENDING", "RUNNING"):
            raise MediaError("api", f"unexpected task state {status!r} (task_id={task_id})", 6)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise MediaError("timeout", f"{label} task {task_id} still {status} after {max_wait:.0f}s — not polling further", 8)
        time.sleep(min(delay, 30.0, remaining))
        delay = min(delay * 1.5, 30.0)


# ------------------------------------------------------ media extraction --

def _collect_urls(node, key_names, found):
    if isinstance(node, dict):
        for k, v in node.items():
            if k in key_names and isinstance(v, str) and v.startswith("http"):
                found.append(v)
            else:
                _collect_urls(v, key_names, found)
    elif isinstance(node, list):
        for item in node:
            _collect_urls(item, key_names, found)


def extract_media(result: dict, kind: str):
    keys = {"image"} if kind == "image" else {"video_url"}
    found = []
    _collect_urls(result.get("output", {}), keys, found)
    if not found:
        raise MediaError("api", f"no {kind} URL in response: {json.dumps(result)[:300]}", 6)
    return list(dict.fromkeys(found))


def _download(url: str, dest: Path):
    """Plain GET, no Authorization header (signed URLs 403 when authed)."""
    req = urllib.request.Request(url, headers={"User-Agent": "mimocode-media-gen"})
    try:
        with urllib.request.urlopen(req, timeout=300) as resp:
            payload = resp.read()
    except (urllib.error.URLError, urllib.error.HTTPError) as exc:
        raise MediaError("download", f"failed downloading {url.split('?')[0]}: {exc}", 9)
    if not payload:
        raise MediaError("download", f"downloaded file is empty/too small ({len(payload)} B) — expired URL?", 9)
    # Minimal format sniff: PNG/JPEG magic or MP4 ftyp box.
    ok = payload[:8] == b"\x89PNG\r\n\x1a\n" or payload[:2] == b"\xff\xd8" or payload[4:8] == b"ftyp"
    if not ok:
        raise MediaError("download", f"downloaded bytes are not recognizable PNG/JPEG/MP4 ({len(payload)} B)", 9)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with dest.open("xb") as stream:
        dest.chmod(0o600)
        stream.write(payload)
    return len(payload)


def as_input_ref(value: str, model=None) -> str:
    """Public URL passthrough; local path → base64 data URL (API-legal)."""
    if value.startswith(("http://", "https://", "data:", "oss://")):
        if value.startswith("oss://") and model != WAN3:
            _fail("OSS temporary image references are supported here only for Wan3.0; use HTTPS or a local image for this model")
        if value.startswith("data:"):
            try:
                header, encoded = value.split(",", 1)
                if not header.startswith("data:image/") or not header.endswith(";base64"):
                    raise ValueError("expected an image Base64 data URL")
                payload = base64.b64decode(encoded, validate=True)
            except (ValueError, TypeError) as exc:
                _fail(f"invalid image data URL: {exc}")
            _validate_image_payload(payload, header[5:-7], model)
        return value
    path = Path(value).expanduser()
    if not path.is_file():
        raise MediaError("input", f"image not accessible: {value}", 2)
    size = path.stat().st_size
    limit = 10 if model == QWEN else 20
    if size > limit * 1024 * 1024:
        raise MediaError("input", f"image too large ({size // 1048576} MB > {limit} MB): {value}", 2)
    mime = mimetypes.guess_type(str(path))[0] or "image/png"
    payload = path.read_bytes()
    _validate_image_payload(payload, mime, model)
    return f"data:{mime};base64,{base64.b64encode(payload).decode()}"


def _validate_image_payload(payload, mime, model):
    limit = (10 if model == QWEN else 20) * 1024 * 1024
    if not payload or len(payload) > limit:
        _fail(f"input image must be nonempty and at most {limit // 1048576} MB")
    formats = {"image/jpeg", "image/png", "image/webp"}
    if model in (QWEN, WAN, WAN_PRO, WAN3, None):
        formats.add("image/bmp")
    if model in (QWEN, None):
        formats.update({"image/tiff", "image/gif"})
    if mime not in formats:
        _fail(f"unsupported image MIME type {mime} for {model}")
    try:
        from io import BytesIO
        from PIL import Image, ImageOps
    except ImportError:
        return  # Provider validates remote/header details if Pillow is unavailable.
    try:
        with Image.open(BytesIO(payload)) as original:
            if getattr(original, "n_frames", 1) != 1:
                _fail("select a single frame before using an animated/multi-frame input")
            original.load()
            image = ImageOps.exif_transpose(original)
            w, h = image.size
            aspect = max(w, h) / min(w, h)
            if model == QWEN and (max(w, h) > 8000 or aspect > 10):
                _fail("Qwen input sides must be 1..8000 pixels and aspect no greater than 10:1")
            if model in (WAN, WAN_PRO, WAN3) and (min(w, h) < 240 or max(w, h) > 8000 or aspect > 8):
                _fail("Wan input sides must be 240..8000 pixels and aspect no greater than 8:1")
            if model == I2V and (min(w, h) < 300 or aspect > 2.5):
                _fail("HappyHorse first frame needs sides >=300 pixels and aspect <=2.5:1")
            if model == R2V and min(w, h) < 400:
                _fail("HappyHorse reference images need a shortest side >=400 pixels")
            if model in (WAN, WAN_PRO, WAN3) and image.convert("RGBA").getchannel("A").getextrema()[0] < 255:
                _fail("Wan does not accept transparent input images; composite onto an opaque background first")
    except MediaError:
        raise
    except (OSError, ValueError) as exc:
        _fail(f"cannot decode input image: {exc}")


# ------------------------------------------------------------ model facts --

QWEN = "qwen-image-3.0-pro"
WAN = "wan2.7-image"
WAN_PRO = "wan2.7-image-pro"
T2V, I2V, R2V = "happyhorse-1.1-t2v", "happyhorse-1.1-i2v", "happyhorse-1.1-r2v"
WAN3 = "wan3.0-video"

IMAGE_MODELS = {
    QWEN: dict(refs=(1, 3), n=(1, 6), sizes="WH", max_area=2048 * 2048, min_area=512 * 512,
               bbox=False, sequential=False, palette=False),
    WAN: dict(refs=(0, 9), n=(1, 4), sizes="TIER", max_area=2048 * 2048, min_area=768 * 768,
              bbox=True, sequential=True, palette=True),
    WAN_PRO: dict(refs=(0, 9), n=(1, 4), sizes="TIER", max_area=4096 * 4096, min_area=768 * 768,
                  bbox=True, sequential=True, palette=True),
}
VIDEO_MODELS = {T2V: "t2v", I2V: "i2v", R2V: "r2v", WAN3: "all"}
ASPECT_LIMIT = 8.0  # 1:8 .. 8:1 for every image model


def _fail(msg):
    raise MediaError("routing", msg, 2)


def _parse_size(s: str):
    m = re.fullmatch(r"(\d{3,5})[*xX](\d{3,5})", s or "")
    if not m:
        return None
    return int(m.group(1)), int(m.group(2))


def validate_image_size(model: str, size: str, has_refs: bool, sequential: bool):
    spec = IMAGE_MODELS[model]
    if str(size).upper() in ("1K", "2K", "4K"):
        size = str(size).upper()
        if model == QWEN:
            _fail(f"{model} needs an explicit WxH size (e.g. 1024*1024), not tier '{size}'")
        if size == "4K":
            if model != WAN_PRO:
                _fail(f"4K output requires {WAN_PRO}")
            if has_refs or sequential:
                _fail("4K is text-to-image only on wan2.7-image-pro; editing/sequential cap at 2K")
        return size
    wh = _parse_size(str(size))
    if wh is None:
        _fail(f"unparseable size '{size}' (wan: 1K/2K/4K; any model: WxH like 1024*1024)")
    w, h = wh
    area = w * h
    ceiling = spec["max_area"] if not (model == WAN_PRO and (has_refs or sequential)) else 2048 * 2048
    if not spec["min_area"] <= area <= ceiling:
        _fail(f"{model}: pixel area {area} outside [{spec['min_area']}..{ceiling}] for size {size}")
    if max(w, h) / min(w, h) > ASPECT_LIMIT:
        _fail(f"{model}: aspect {size} exceeds 1:8..8:1")
    return f"{w}*{h}"


# ---------------------------------------------------------------- routing --

def route_image(explicit=None, refs=0, wants_4k=False, sequential=False, bbox=False,
                palette=False, iteration=False, n=1, size=None, negative=False):
    if not isinstance(n, int) or n < 1 or refs < 0:
        _fail("n must be a positive integer; reference count cannot be negative")
    wh = _parse_size(str(size or ""))
    wants_4k = wants_4k or str(size or "").upper() == "4K" or bool(wh and wh[0] * wh[1] > 2048**2)
    if refs > 9:
        _fail("the configured image models accept at most 9 reference images")
    if bbox and not refs:
        _fail("region editing needs at least one reference image")
    if sequential and palette:
        _fail("Wan color_palette cannot be combined with sequential image sets")
    if negative and (bbox or sequential or palette or refs > 3 or wants_4k):
        _fail("negative prompts require Qwen; the requested Wan-only features cannot be combined with them")
    if explicit:
        if explicit not in IMAGE_MODELS:
            _fail(f"unsupported image model {explicit}; use models to list the plan models")
        model, reason = explicit, "explicit user model"
    elif wants_4k or refs > 3 or sequential or palette:
        model, reason = WAN_PRO, "Wan Pro capacity: large canvas, many references, image set, or palette"
    elif bbox:
        model, reason = WAN, "Wan bounding-box editing"
    elif iteration and n > 1 and not negative:
        model, reason = WAN, "fast iteration with multiple drafts"
    else:
        model, reason = QWEN, "default image generation/editing and text/layout quality"
    spec = IMAGE_MODELS[model]
    if refs and not spec["refs"][0] <= refs <= spec["refs"][1]:
        _fail(f"{model} cannot accept {refs} reference images")
    if wants_4k and (model != WAN_PRO or refs or sequential):
        _fail("4K-class output is Wan Pro text-to-image only; editing/sets stop at 2K-class")
    for requested, capability in ((bbox, "bbox"), (sequential, "sequential"), (palette, "palette")):
        if requested and not spec[capability]:
            _fail(f"{model} does not support {capability}; use a compatible Wan model")
    if negative and model != QWEN:
        _fail("negative_prompt is documented only for Qwen 3.0; describe constraints in the Wan positive prompt")
    maximum = 12 if sequential else spec["n"][1]
    if n > maximum:
        _fail(f"{model}: n must be 1..{maximum} for this mode")
    if size:
        validate_image_size(model, size, bool(refs), sequential)
    return model, reason


HH_RATIOS = {"16:9", "9:16", "1:1", "4:3", "3:4", "4:5", "5:4", "9:21", "21:9"}
WAN_RATIOS = {"adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"}
MEDIA_TYPES = {"first_frame", "last_frame", "reference_image", "reference_video", "reference_audio", "file", "link"}


def route_video(explicit=None, first_frame=False, ref_count=0, ratio=None, *, last_frame=False,
                video_refs=0, audio_refs=0, file=False, link=False, duration=None,
                audio=None, prompt_extend=None, video_mode="auto"):
    advanced = (last_frame or video_refs or audio_refs or file or link or ref_count > 9
                or duration is not None and not 3 <= duration <= 15
                or ratio == "adaptive" or audio is not None or prompt_extend is not None
                or video_mode != "auto")
    given = "i2v" if first_frame else ("r2v" if ref_count else "t2v")
    if explicit and explicit not in VIDEO_MODELS:
        _fail(f"unsupported video model {explicit}; use models to list the plan models")
    model = explicit or (WAN3 if advanced else {"i2v": I2V, "r2v": R2V, "t2v": T2V}[given])
    if last_frame and not first_frame:
        _fail("a last frame requires a first frame")
    if first_frame and (ref_count or video_refs or audio_refs or file or link):
        _fail("first/last frames cannot mix with reference images, videos, audio, files, or links")
    if file and link:
        _fail("choose a file or a webpage link, not both")
    if ref_count > (10 if model == WAN3 else 9) or video_refs > 5 or audio_refs > 5:
        _fail("too many video references: Wan3 supports 10 images, 5 videos, 5 audio clips; HappyHorse R2V supports 9 images")
    if video_mode in ("edit", "extend") and not video_refs:
        _fail(f"video {video_mode} requires a reference video")
    if video_mode in ("edit", "extend") and (file or link):
        _fail("video editing/extension accepts video/image/audio references, not file/link inputs")
    if model != WAN3:
        if advanced:
            _fail(f"{model} cannot serve these advanced inputs/options; use {WAN3}")
        if VIDEO_MODELS[model] != given:
            _fail(f"{model} expects {VIDEO_MODELS[model]} inputs but received {given}; model and input semantics must agree")
        if ratio and model == I2V:
            _fail("HappyHorse I2V follows the first frame aspect; ratio is supported for T2V and R2V")
        if ratio and ratio not in HH_RATIOS:
            _fail("unsupported HappyHorse aspect ratio")
    elif ratio and ratio not in WAN_RATIOS:
        _fail("unsupported Wan3 aspect ratio")
    if video_mode == "extend" and ratio not in (None, "adaptive"):
        _fail("video extension uses ratio adaptive")
    if duration is not None and (not isinstance(duration, int) or
            (duration != -1 and not (2 <= duration <= 30 if model == WAN3 else 3 <= duration <= 15)) or
            (duration == -1 and model != WAN3)):
        _fail("Wan3 duration: -1 (smart) or 2..30 seconds; HappyHorse: 3..15 seconds")
    return model, "explicit user model" if explicit else ("Wan3 advanced media/duration/control capability" if model == WAN3 else f"{given} input semantics")


# --------------------------------------------------------- request bodies --

def json_argument(value, label):
    try:
        if value is None:
            return None
        if isinstance(value, (list, dict)):
            return value
        # JSON values may be much longer than a legal filesystem basename.
        text = value if value.lstrip().startswith(("[", "{")) else Path(value).expanduser().read_text()
        return json.loads(text)
    except (OSError, ValueError, TypeError) as exc:
        _fail(f"invalid {label} JSON: {exc}")


def validate_seed(seed, wan3=False):
    if seed is not None and (not isinstance(seed, int) or not (-1 if wan3 else 0) <= seed <= 2147483647):
        _fail("seed must be 0..2147483647 (Wan3 also accepts -1)")


def build_image_request(model, prompt, refs, size, n, negative, seed, watermark,
                        sequential, bbox, palette, extend_mode, thinking, quality):
    if not prompt.strip():
        _fail("image prompt is required")
    route_image(model, len(refs), sequential=sequential, bbox=bool(bbox), palette=bool(palette),
                n=n, size=size, negative=bool(negative))
    if model != QWEN and len(prompt) > 5000:
        _fail("Wan image prompts are limited to 5000 characters; shorten instead of silently truncating")
    if model == QWEN and extend_mode == "agent" and refs:
        _fail("Qwen agent prompt enhancement is text-to-image only; editing uses direct or off")
    if model != QWEN and extend_mode not in (None, "auto"):
        _fail("extend-mode is a Qwen-specific image option")
    if thinking == "on" and (model == QWEN and extend_mode == "off" or model != QWEN and (refs or sequential)):
        _fail("thinking requires Qwen prompt rewriting or Wan non-sequential text-to-image")
    validate_seed(seed)
    params = {"watermark": bool(watermark), "n": n}
    effective_size = size
    if effective_size is None:
        if model != QWEN:
            effective_size = "1K" if quality == "draft" else "2K"
        elif not refs:
            effective_size = "1024*1024" if quality == "draft" else "2048*2048"
        # Qwen edits retain automatic framing unless an output canvas was requested.
    if effective_size:
        params["size"] = validate_image_size(model, effective_size, bool(refs), bool(sequential))
    if negative:
        params["negative_prompt"] = negative
    if seed is not None:
        params["seed"] = seed
    if sequential:
        params["enable_sequential"] = True
    if bbox:
        boxes = json_argument(bbox, "bbox")
        if not isinstance(boxes, list) or len(boxes) != len(refs):
            _fail("bbox needs one list per reference image, including [] for unchanged images")
        for regions in boxes:
            if not isinstance(regions, list) or len(regions) > 2:
                _fail("each reference image supports at most two bounding boxes")
            for box in regions:
                if (not isinstance(box, list) or len(box) != 4 or any(type(v) is not int for v in box)
                        or not (0 <= box[0] < box[2] and 0 <= box[1] < box[3])):
                    _fail("boxes must be integer [x1,y1,x2,y2] in original image pixels")
        params["bbox_list"] = boxes
    if palette:
        colors = json_argument(palette, "palette")
        from decimal import Decimal, InvalidOperation
        if not isinstance(colors, list) or not 3 <= len(colors) <= 10:
            _fail("palette must contain 3..10 HEX colors with percentage ratios summing to 100.00%")
        ratios = []
        for color in colors:
            if not isinstance(color, dict) or set(color) != {"hex", "ratio"}:
                _fail("palette entries must contain hex and ratio")
            if not re.fullmatch(r"#[0-9A-Fa-f]{6}", str(color["hex"])) or not re.fullmatch(r"[0-9]+\.[0-9]{2}%", str(color["ratio"])):
                _fail("palette uses #RRGGBB and percentages with two decimal places")
            try:
                ratio = Decimal(color["ratio"][:-1])
            except InvalidOperation:
                _fail("invalid palette percentage")
            if not 0 < ratio <= 100:
                _fail("palette percentages must be >0 and <=100")
            ratios.append(ratio)
        if sum(ratios) != Decimal("100.00"):
            _fail("palette percentages must sum to exactly 100.00%")
        params["color_palette"] = colors
    content = [{"image": as_input_ref(r, model)} for r in refs] + [{"text": prompt}]
    if model == QWEN:
        params["prompt_extend"] = extend_mode != "off"
        if params["prompt_extend"]:
            params["prompt_extend_mode"] = extend_mode if extend_mode in ("direct", "agent") else "direct"
        params["enable_thinking"] = params["prompt_extend"] and (thinking == "on" or thinking == "auto" and quality == "final")
    elif not refs and not sequential:
        params["thinking_mode"] = thinking == "on" or thinking == "auto" and quality == "final"
    return {"model": model, "input": {"messages": [{"role": "user", "content": content}]}, "parameters": params}


def external_ref(value, kind):
    parsed = urlparse(value)
    if parsed.scheme not in ("http", "https", "oss") or not parsed.netloc or parsed.username or parsed.password:
        _fail(f"{kind} needs a publicly accessible HTTPS URL or provider temporary oss:// URL; local files need upload first")
    return value


def build_video_request(model, prompt, first_frame, refs, resolution, duration, ratio, seed, watermark,
                        *, last_frame=None, ref_video=None, ref_audio=None, file=None, link=None,
                        media_json=None, audio=None, prompt_extend=None, video_mode="auto", input_video_seconds=None):
    video_refs, audio_refs = ref_video or [], ref_audio or []
    if media_json:
        if first_frame or last_frame or refs or video_refs or audio_refs or file or link:
            _fail("media-json cannot be mixed with individual media flags; its array preserves explicit media order")
        media = json_argument(media_json, "media")
        if not isinstance(media, list):
            _fail("media-json must be an array")
        for item in media:
            if not isinstance(item, dict) or set(item) != {"type", "url"} or item["type"] not in MEDIA_TYPES or not isinstance(item["url"], str):
                _fail("each media object needs an allowed type and a string url, with no extra keys")
    else:
        media = ([{"type": "first_frame", "url": first_frame}] if first_frame else [])
        media += ([{"type": "last_frame", "url": last_frame}] if last_frame else [])
        media += [{"type": "reference_image", "url": r} for r in refs]
        media += [{"type": "reference_video", "url": r} for r in video_refs]
        media += [{"type": "reference_audio", "url": r} for r in audio_refs]
        media += ([{"type": "file", "url": file}] if file else [])
        media += ([{"type": "link", "url": link}] if link else [])
    counts = Counter(item["type"] for item in media)
    if any(counts[k] > 1 for k in ("first_frame", "last_frame", "file", "link")):
        _fail("at most one first frame, last frame, document or webpage can be supplied")
    route_video(model, bool(counts["first_frame"]), counts["reference_image"], ratio,
                last_frame=bool(counts["last_frame"]), video_refs=counts["reference_video"],
                audio_refs=counts["reference_audio"], file=bool(counts["file"]), link=bool(counts["link"]),
                duration=duration, audio=audio, prompt_extend=prompt_extend, video_mode=video_mode)
    if not prompt.strip() and (not media or model not in (WAN3, I2V)):
        _fail("a prompt is required for this video mode")
    if len(prompt) > (20000 if model == WAN3 else 5000):
        _fail("video prompt exceeds the documented length; shorten instead of silently truncating")
    if model != WAN3 and len(re.findall(r"[\u3400-\u9fff]", prompt)) > 2500:
        _fail("HappyHorse supports at most 2500 Chinese characters")
    if resolution and resolution not in ("480P", "720P", "1080P"):
        _fail("resolution must be 480P, 720P or 1080P")
    validate_seed(seed, wan3=model == WAN3)
    if model == WAN3 and (counts["file"] or counts["link"]) and prompt_extend is False:
        _fail("document/webpage video generation requires prompt_extend enabled")
    if input_video_seconds is not None:
        if not math.isfinite(input_video_seconds) or not 0 < input_video_seconds <= 15 or not counts["reference_video"]:
            _fail("input-video-seconds must be a total >0 and <=15 with video references")
        if duration is not None and duration != -1 and input_video_seconds + duration > 30:
            _fail("input video duration plus output duration must be <=30 seconds")
    for item in media:
        if item["type"] in ("first_frame", "last_frame", "reference_image"):
            item["url"] = as_input_ref(item["url"], model)
        elif item["type"] == "link":
            external_ref(item["url"], "webpage")
            if not item["url"].startswith(("https://", "http://")):
                _fail("webpage input needs a public HTTP(S) URL")
        else:
            external_ref(item["url"], item["type"])
    if video_mode == "extend":
        prompt = "Extend Video 1: " + prompt
    elif video_mode == "edit":
        prompt = "Edit Video 1: " + prompt
    inputs = {"prompt": prompt} if prompt.strip() else {}
    if media:
        inputs["media"] = media
    params = dict(resolution=resolution or "720P", duration=5 if duration is None else duration, watermark=bool(watermark))
    if ratio:
        params["ratio"] = ratio
    elif video_mode == "extend":
        params["ratio"] = "adaptive"
    if seed is not None:
        params["seed"] = seed
    if audio is not None:
        params["audio"] = audio
    if prompt_extend is not None:
        params["prompt_extend"] = prompt_extend
    elif model == WAN3 and (counts["file"] or counts["link"]):
        params["prompt_extend"] = True
    return {"model": model, "input": inputs, "parameters": params}


# -------------------------------------------------------------- execution --

def _stamp(name: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9._-]", "-", name or "gen")[:80]
    return f"{time.strftime('%Y%m%d-%H%M%S')}-{safe}-{uuid.uuid4().hex[:8]}"


def private_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        with temporary.open("x", encoding="utf-8") as stream:
            temporary.chmod(0o600)
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def local_json(arguments, timeout=300):
    python = str(LOCAL_PYTHON) if LOCAL_PYTHON.is_file() else sys.executable
    try:
        result = subprocess.run([python, str(LOCAL_SCRIPT), *arguments], capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise MediaError("local-media", f"local processing did not complete: {exc}", 9)
    if result.returncode:
        detail = result.stderr.strip()[-2000:] or "local processing failed"
        raise MediaError("local-media", detail, 9)
    try:
        return json.loads(result.stdout)
    except ValueError:
        raise MediaError("local-media", "local processing returned invalid metadata", 9)


def require_local_cutout():
    python = str(LOCAL_PYTHON) if LOCAL_PYTHON.is_file() else sys.executable
    result = subprocess.run([python, "-c", "import PIL, rembg"], capture_output=True, timeout=60)
    if result.returncode:
        _fail("transparent output requires the local rembg/Pillow runtime before making a generation call")


def _emit(outdir: Path, tag: str, urls, meta: dict, ext: str):
    stamp = _stamp(tag)
    files = []
    outdir.mkdir(parents=True, exist_ok=True, mode=0o700)
    for i, url in enumerate(urls):
        dest = outdir / f"{stamp}{'' if len(urls) == 1 else f'-{i + 1}'}.{ext}"
        size = _download(url, dest)
        info = dict(path=str(dest.resolve()), bytes=size, source_url=url, source_expires="24h",
                    sha256=hashlib.sha256(dest.read_bytes()).hexdigest())
        if ext == "png":
            info.update(local_json(["inspect", "--input", str(dest)]))
        files.append(info)
    meta_path = outdir / (stamp + ".meta.json")
    result = {**meta, "status": "completed", "files": files, "metadata_path": str(meta_path.resolve())}
    private_json(meta_path, result)
    return result


def generation_meta(args, model, reason, body):
    return dict(capability="image" if model in IMAGE_MODELS else "video", model=model,
                helper_version=VERSION, created_at=datetime.now(timezone.utc).isoformat(),
                routing_reason=reason, parameters=body["parameters"], request=_redact(body),
                postprocessing=dict(transparent=bool(getattr(args,"transparent",False))),
                request_sha256=hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest(),
                input_files=[dict(path=str(Path(v).expanduser().resolve()),
                                 sha256=hashlib.sha256(Path(v).expanduser().read_bytes()).hexdigest())
                             for v in [*(getattr(args, "ref", []) or []),
                                       getattr(args, "first_frame", None), getattr(args, "last_frame", None)]
                             if v and not v.startswith(("http:", "https:", "data:", "oss:")) and Path(v).expanduser().is_file()])


def task_record(task_id):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", task_id):
        _fail("invalid task ID")
    return OUTPUT_DIR / "tasks" / (task_id + ".json")


def complete_task(args, key, task_id, meta):
    record = task_record(task_id)
    meta = {**meta, "task_id": task_id, "task_record": str(record), "base_url": base_url(), "status": "submitted"}
    private_json(record, meta)  # Persist before polling or returning to the caller.
    if getattr(args, "submit_only", False):
        print(json.dumps(public_result(meta), ensure_ascii=False, indent=2))
        return 0
    try:
        done = _poll(task_id, key, args.max_wait, meta.get("capability", "media"))
    except MediaError as exc:
        meta["last_error"] = dict(error=exc.kind, detail=exc.message)
        meta["status"] = "failed" if exc.kind == "task-failed" else "pending"
        private_json(record, meta)
        raise
    meta.update(status="succeeded", usage=done.get("usage"), request_id=done.get("request_id"))
    meta["result"] = done  # Keep signed result URLs private for recovery after download errors.
    private_json(record, meta)
    kind = meta.get("capability", "video")
    args.transparent = bool(getattr(args,"transparent",False) or meta.get("postprocessing",{}).get("transparent"))
    result = _finish(args, meta, extract_media(done, kind), ext="png" if kind == "image" else "mp4", emit=False)
    private_json(record, {**meta, "status": "completed", "files": result["files"], "metadata_path": result["metadata_path"]})
    print(json.dumps(public_result(result), ensure_ascii=False, indent=2))
    return 0


def resume_task(args):
    task_id = getattr(args, "task_id", None) or args.poll_only
    record = task_record(task_id)
    meta = json.loads(record.read_text()) if record.is_file() else dict(capability=getattr(args, "kind", "video"), model="unknown", parameters={})
    if getattr(args,"transparent",False) and meta.get("capability") != "image":
        _fail("transparent postprocessing applies only to image tasks")
    if meta.get("base_url") and meta["base_url"] != base_url():
        _fail("task record belongs to another workspace endpoint; restore TOKEN_PLAN_MEDIA_BASE_URL to that host")
    if getattr(args, "status_only", False):
        _, data = _request(f"{base_url()}{TASK_ENDPOINT}{task_id}", resolve_api_key(), method="GET")
        print(json.dumps(dict(task_id=task_id, output=data.get("output"), usage=data.get("usage")), indent=2))
        return 0
    return complete_task(args, resolve_api_key(), task_id, meta)


def run_image(args, request_body, model, reason):
    if args.dry_run:
        endpoint=IMAGE_ASYNC_ENDPOINT if getattr(args,"submit_only",False) else IMAGE_ENDPOINT
        print(json.dumps(dict(model=model, routing_reason=reason, endpoint=base_url()+endpoint,
                             headers=preview_headers(request_body,async_call=bool(getattr(args,"submit_only",False))),
                             request=_redact(request_body), postprocess="local cutout" if getattr(args,"transparent",False) else None), indent=2))
        return 0
    if getattr(args, "transparent", False):
        require_local_cutout()
    key, meta = resolve_api_key(), generation_meta(args, model, reason, request_body)
    if not getattr(args, "submit_only", False):
        try:
            _, data = _request(f"{base_url()}{IMAGE_ENDPOINT}", key, request_body, timeout=240)
        except MediaError as exc:
            if not (exc.kind in ("http", "parameter", "api") and "synchronous" in exc.message.lower()):
                raise
        else:
            meta.update(mode="sync", usage=data.get("usage"), request_id=data.get("request_id"))
            recovery = OUTPUT_DIR / "requests" / (_stamp(model)+".json")
            private_json(recovery,{**meta,"result":data,"status":"succeeded-download-pending"})
            meta["recovery_record"] = str(recovery)
            return _finish(args, meta, extract_media(data, "image"))
    sub = _post_task(f"{base_url()}{IMAGE_ASYNC_ENDPOINT}", key, request_body)
    meta.update(mode="async", request_id=sub.get("request_id"))
    return complete_task(args, key, sub["output"]["task_id"], meta)


def run_video(args, request_body, model, reason):
    if args.dry_run:
        print(json.dumps(dict(model=model, routing_reason=reason, endpoint=base_url()+VIDEO_ENDPOINT,
                             headers=preview_headers(request_body,async_call=True),request=_redact(request_body)), indent=2))
        return 0
    key = resolve_api_key()
    sub = _post_task(f"{base_url()}{VIDEO_ENDPOINT}", key, request_body)
    meta = generation_meta(args, model, reason, request_body)
    meta.update(request_id=sub.get("request_id"))
    return complete_task(args, key, sub["output"]["task_id"], meta)


def _finish(args, meta, urls, ext="png", emit=True):
    outdir = Path(args.outdir).expanduser() if args.outdir else OUTPUT_DIR / time.strftime("%Y%m%d")
    result = _emit(outdir, args.name or meta["model"], urls, meta, ext)
    if getattr(args, "transparent", False):
        generated = result["files"]
        outputs = []
        result["status"]="postprocessing"
        private_json(result["metadata_path"],result)
        try:
            for item in generated:
                processed = local_json(["cutout", "--input", item["path"], "--outdir", str(outdir),
                                        "--name", (args.name or "generated") + "-cutout"])
                outputs.extend(processed["files"])
        except MediaError as exc:
            result.update(status="postprocess_failed",error=dict(kind=exc.kind,detail=exc.message))
            private_json(result["metadata_path"],result)
            raise
        result["status"]="completed"
        result.update(files=outputs, generated_originals=generated, postprocess="local rembg cutout; alpha verified")
        private_json(result["metadata_path"], result)
    if emit:
        print(json.dumps(public_result(result), ensure_ascii=False, indent=2))
        return 0
    return result


def recover_record(args):
    record=Path(args.record).expanduser()
    meta=json.loads(record.read_text())
    kind=meta.get("capability")
    if kind not in ("image","video") or not isinstance(meta.get("result"),dict):
        _fail("recovery needs a saved request/task record containing a successful provider result")
    if args.transparent and kind!="image":
        _fail("transparent postprocessing applies only to images")
    args.transparent=bool(args.transparent or meta.get("postprocessing",{}).get("transparent"))
    if args.transparent:
        require_local_cutout()
    if args.dry_run:
        print(json.dumps(dict(operation="recover",kind=kind,record=str(record),generation_calls=0,downloads_performed=False)))
        return 0
    return _finish(args,meta,extract_media(meta["result"],kind),ext="png" if kind=="image" else "mp4")


def public_result(result):
    """Keep verbose provenance on disk; return evidence needed for the next step."""
    keys=("status","operation","backend","provider_calls","capability","model","routing_reason","parameters","task_id","task_record",
          "metadata_path","recovery_record","postprocess","postprocessing","usage")
    out={k:result[k] for k in keys if k in result}
    if "files" in result:
        fields={"path","bytes","width","height","mode","has_alpha_channel","has_transparency","usable_cutout","alpha_min","alpha_max"}
        out["files"]=[{k:v for k,v in item.items() if k in fields} for item in result["files"]]
    if "generated_originals" in result:
        out["generated_originals"]=[dict(path=item["path"]) for item in result["generated_originals"]]
    return out


def preview_headers(body,async_call=False):
    headers={"Content-Type":"application/json","Authorization":"Bearer <existing credential; not read for dry-run>"}
    if async_call:
        headers["X-DashScope-Async"]="enable"
    if '"oss://' in json.dumps(body):
        headers["X-DashScope-OssResourceResolve"]="enable"
    return headers


def _redact(body):
    """Shrink base64 data URLs for dry-run output only."""
    def shrink(node):
        if isinstance(node, dict):
            return {k: (re.sub(r"(data:[^;]+;base64,)[A-Za-z0-9+/=]+", r"\1<b64 omitted>", v) if isinstance(v, str) else shrink(v)) for k, v in node.items()}
        if isinstance(node, list):
            return [shrink(x) for x in node]
        return node
    return shrink(body)


# -------------------------------------------------------------------- cli --

def _video_inputs(args):
    if getattr(args, "media_json", None):
        media = json_argument(args.media_json, "media")
        if not isinstance(media, list) or any(not isinstance(x,dict) for x in media):
            _fail("media-json must be an array of media objects")
        counts = Counter(x.get("type") for x in media)
        return dict(first_frame=bool(counts["first_frame"]), ref_count=counts["reference_image"],
                    last_frame=bool(counts["last_frame"]), video_refs=counts["reference_video"],
                    audio_refs=counts["reference_audio"], file=bool(counts["file"]), link=bool(counts["link"]))
    return dict(first_frame=bool(args.first_frame), ref_count=len(args.ref), last_frame=bool(args.last_frame),
                video_refs=len(args.ref_video), audio_refs=len(args.ref_audio), file=bool(args.file), link=bool(args.link))


def model_catalog():
    return dict(verified_at=VERSION, image={name: {**spec, "native_alpha_guaranteed": False} for name,spec in IMAGE_MODELS.items()},
                video={name: dict(mode=mode, max_duration=30 if name==WAN3 else 15,
                                 input_media=sorted(MEDIA_TYPES) if name==WAN3 else [mode],
                                 resolution=["480P","720P","1080P"]) for name,mode in VIDEO_MODELS.items()},
                local=dict(operations=["cutout","mask","enhance-local","upscale","composite","inspect"],
                           runtime=str(LOCAL_PYTHON), default_cutout="isnet-general-use"))


def upload_file(args):
    """Upload one explicitly supplied file to provider temporary storage."""
    path=Path(args.input).expanduser().resolve()
    if not path.is_file():
        _fail("upload input must be an existing local file")
    suffix=path.suffix.lower().lstrip(".")
    allowed={"video":{"mp4","mov"},"audio":{"wav","mp3"},
             "image":{"jpg","jpeg","png","bmp","webp"},
             "file":{"pdf","txt","md","doc","docx","xls","xlsx","ppt","pptx","key","pages","numbers"}}
    maximum={"video":100,"audio":15,"image":20,"file":100}[args.kind]
    size=path.stat().st_size
    if suffix not in allowed[args.kind] or not 0<size<=maximum*1024*1024:
        _fail(f"{args.kind} upload needs a supported extension and size <= {maximum} MB")
    media_info={}
    if args.kind=="image":
        _validate_image_payload(path.read_bytes(),mimetypes.guess_type(path.name)[0] or "",WAN3)
    elif args.kind in ("video","audio") and shutil.which("ffprobe"):
        probe=subprocess.run(["ffprobe","-v","error","-show_entries","format=duration:stream=codec_type,width,height,r_frame_rate","-of","json",str(path)],capture_output=True,text=True,timeout=30)
        if probe.returncode:
            _fail("ffprobe could not read the input media")
        info=json.loads(probe.stdout)
        seconds=float(info.get("format",{}).get("duration",0))
        if not math.isfinite(seconds) or not 1<=seconds<=15:
            _fail("Wan3 reference video/audio clips must be 1..15 seconds each")
        media_info["duration_seconds"]=seconds
        if args.kind=="video":
            stream=next((x for x in info.get("streams",[]) if x.get("codec_type")=="video"),None)
            if not stream:
                _fail("video upload has no video stream")
            from fractions import Fraction
            width,height=stream.get("width",0),stream.get("height",0)
            fps=float(Fraction(stream.get("r_frame_rate","0")))
            if min(width,height)<240 or max(width,height)>4096 or max(width,height)/min(width,height)>8 or fps<16:
                _fail("Wan3 reference video needs 240..4096 pixel sides, aspect <=8:1 and >=16fps")
            media_info.update(width=width,height=height,fps=fps)
    if args.dry_run:
        print(json.dumps(dict(operation="upload",input=str(path),kind=args.kind,model=WAN3,bytes=size,
                              policy_endpoint=base_url()+"/api/v1/uploads?action=getPolicy&model="+WAN3,
                              media_info=media_info,generation_calls=0,upload_performed=False),indent=2))
        return 0
    _,response=_request(base_url()+"/api/v1/uploads?action=getPolicy&model="+WAN3,resolve_api_key(),method="GET")
    policy=response.get("data",{})
    required={"policy","signature","upload_dir","upload_host","oss_access_key_id","x_oss_object_acl","x_oss_forbid_overwrite"}
    if not required<=set(policy):
        raise MediaError("api","upload policy response is incomplete; no upload was performed",6)
    host=urlparse(policy["upload_host"])
    if host.scheme!="https" or not (host.hostname or "").endswith(".aliyuncs.com") or host.username or host.password:
        raise MediaError("api","provider returned an unexpected upload host",6)
    if size>int(policy.get("max_file_size_mb",maximum))*1024*1024:
        _fail("file exceeds this workspace/model's temporary-upload limit")
    name=uuid.uuid4().hex+"."+suffix
    key=policy["upload_dir"].rstrip("/")+"/"+name
    boundary="mimomedia"+uuid.uuid4().hex
    fields={"OSSAccessKeyId":policy["oss_access_key_id"],"policy":policy["policy"],"Signature":policy["signature"],
            "key":key,"x-oss-object-acl":policy["x_oss_object_acl"],
            "x-oss-forbid-overwrite":policy["x_oss_forbid_overwrite"],"success_action_status":"200"}
    chunks=[]
    for field,value in fields.items():
        chunks.append((f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"\r\n\r\n{value}\r\n').encode())
    mime=mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    chunks.append((f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\nContent-Type: {mime}\r\n\r\n').encode())
    chunks.extend([path.read_bytes(),f"\r\n--{boundary}--\r\n".encode()])
    request=urllib.request.Request(policy["upload_host"],data=b"".join(chunks),method="POST",
                                  headers={"Content-Type":"multipart/form-data; boundary="+boundary})
    try:
        with urllib.request.urlopen(request,timeout=300) as result:
            if result.status not in (200,201,204):
                raise MediaError("upload",f"upload returned HTTP {result.status}",9)
    except (OSError,urllib.error.URLError) as exc:
        # Never print temporary OSS credentials or response bodies.
        raise MediaError("upload",f"temporary upload failed ({type(exc).__name__}); no generation was submitted",9)
    meta=dict(status="uploaded",operation="upload",model=WAN3,kind=args.kind,input=str(path),bytes=size,
              sha256=hashlib.sha256(path.read_bytes()).hexdigest(),url="oss://"+key,expires="48h",
              media_info=media_info,generation_calls=0,created_at=datetime.now(timezone.utc).isoformat())
    saved=OUTPUT_DIR/"uploads"/(_stamp(path.stem)+".json")
    private_json(saved,meta)
    print(json.dumps({**meta,"metadata_path":str(saved)},indent=2))
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog="media_gen", description="Image/video generation on your Token Plan plus local image processing")
    ap.add_argument("--version", action="version", version=VERSION)
    sub = ap.add_subparsers(dest="cmd", required=True)
    def common(p):
        p.add_argument("--outdir")
        p.add_argument("--name")
        p.add_argument("--dry-run", action="store_true", help="build a redacted request without credentials or provider calls")
        p.add_argument("--max-wait", type=float, default=600)
        p.add_argument("--submit-only", action="store_true", help="persist the task ID and return without waiting")
    def image_options(p):
        p.add_argument("--prompt", default="")
        p.add_argument("--model", choices=list(IMAGE_MODELS))
        p.add_argument("--ref", action="append", default=[])
        p.add_argument("--size", help="Qwen: WxH; Wan: 1K/2K/4K or WxH; 4K Pro T2I only")
        p.add_argument("--n", type=int, default=1)
        p.add_argument("--negative")
        p.add_argument("--seed", type=int)
        p.add_argument("--sequential", action="store_true")
        p.add_argument("--bbox", help="JSON or JSON file: one entry per reference image, at most two boxes per image")
        p.add_argument("--palette", help="JSON or file: 3..10 HEX colors, ratios total 100.00%")
        p.add_argument("--extend-mode", choices=["auto","direct","agent","off"], default="auto")
        p.add_argument("--thinking", choices=["auto","on","off"], default="auto")
        p.add_argument("--quality", choices=["draft","final"], default="draft")
        p.add_argument("--iteration", action="store_true")
        p.add_argument("--watermark", action="store_true")
        p.add_argument("--transparent", action="store_true", help="generate/edit, then perform a local cutout and verify alpha")
    def video_options(p):
        p.add_argument("--prompt", default="")
        p.add_argument("--model", choices=list(VIDEO_MODELS))
        p.add_argument("--first-frame")
        p.add_argument("--last-frame")
        p.add_argument("--ref", action="append", default=[])
        p.add_argument("--ref-video", action="append", default=[])
        p.add_argument("--ref-audio", action="append", default=[])
        p.add_argument("--file", help="Wan3: public or temporary OSS document URL")
        p.add_argument("--link", help="Wan3: public webpage URL")
        p.add_argument("--media-json", help="JSON or file: ordered type/url objects; cannot mix with individual media flags")
        p.add_argument("--resolution", choices=["480P","720P","1080P"])
        p.add_argument("--duration", type=int)
        p.add_argument("--ratio")
        p.add_argument("--seed", type=int)
        p.add_argument("--watermark", action="store_true")
        p.add_argument("--audio", choices=["auto","on","off"], default="auto")
        p.add_argument("--prompt-extend", choices=["auto","on","off"], default="auto")
        p.add_argument("--video-mode", choices=["auto","edit","extend"], default="auto")
        p.add_argument("--input-video-seconds", type=float, help="known total reference-video duration; enforce input+output <=30s")
    pi=sub.add_parser("image", help="generate/edit images; ordinary editing uses --ref and --prompt")
    image_options(pi); common(pi)
    pv=sub.add_parser("video", help="generate, edit or extend a video")
    video_options(pv); common(pv)
    pv.add_argument("--poll-only", help="resume an existing video task; no prompt/model needed")
    pr=sub.add_parser("route", help="explain model routing without opening files or calling a provider")
    rs=pr.add_subparsers(dest="what",required=True)
    image_options(rs.add_parser("image")); video_options(rs.add_parser("video"))
    pt=sub.add_parser("task", help="resume or inspect an existing async task without submitting another")
    pt.add_argument("task_id")
    pt.add_argument("--kind", choices=["image","video"], default="video", help="used only for tasks without a local record")
    pt.add_argument("--status-only", action="store_true")
    pt.add_argument("--transparent", action="store_true")
    common(pt)
    sub.add_parser("models",help="list supported plan models and local capabilities")
    sub.add_parser("doctor",help="inspect local dependencies and cached cutout model; no provider call")
    pu=sub.add_parser("upload",help="upload a local Wan3 video/audio/document/image to provider temporary storage")
    pu.add_argument("--input",required=True)
    pu.add_argument("--kind",required=True,choices=["video","audio","file","image"])
    pu.add_argument("--dry-run",action="store_true")
    pc=sub.add_parser("recover",help="download a saved successful response again without regenerating")
    pc.add_argument("--record",required=True)
    pc.add_argument("--transparent",action="store_true")
    common(pc)
    pe=sub.add_parser("enhance",help="enhance an existing image; preserve mode is local, generative mode uses the plan")
    pe.add_argument("--input",required=True)
    pe.add_argument("--mode",choices=["preserve","generative"],default="preserve")
    pe.add_argument("--prompt",default="")
    pe.add_argument("--model",choices=list(IMAGE_MODELS))
    pe.add_argument("--size")
    pe.add_argument("--quality",choices=["draft","final"],default="draft")
    pe.add_argument("--seed",type=int)
    pe.add_argument("--brightness",type=float,default=1.0)
    pe.add_argument("--contrast",type=float,default=1.03)
    pe.add_argument("--color",type=float,default=1.0)
    pe.add_argument("--sharpness",type=float,default=1.15)
    pe.add_argument("--denoise",type=int,choices=[0,3,5],default=0)
    pe.add_argument("--autocontrast",action="store_true")
    common(pe)
    from media_local import add_parsers
    add_parsers(sub)
    args=ap.parse_args(argv)
    raw_args=list(sys.argv[1:] if argv is None else argv)
    try:
        if hasattr(args,"max_wait") and (not math.isfinite(args.max_wait) or args.max_wait<=0):
            _fail("max-wait must be positive and finite")
        if args.cmd=="upload":
            return upload_file(args)
        if args.cmd=="recover":
            return recover_record(args)
        if args.cmd in ("cutout","enhance-local","upscale","composite","inspect"):
            result=local_json(raw_args)
            print(json.dumps(result if args.cmd=="inspect" else public_result(result),ensure_ascii=False,indent=2)); return 0
        if args.cmd=="models":
            print(json.dumps(model_catalog(),indent=2)); return 0
        if args.cmd=="doctor":
            python=str(LOCAL_PYTHON) if LOCAL_PYTHON.is_file() else sys.executable
            probe=subprocess.run([python,"-c","import json,importlib.util; print(json.dumps({x:importlib.util.find_spec(x) is not None for x in ['PIL','rembg','onnxruntime']}))"],capture_output=True,text=True,timeout=30)
            if probe.returncode:
                raise MediaError("local-media","cannot inspect local runtime",9)
            print(json.dumps(dict(version=VERSION,endpoint=base_url(),local_python=python,dependencies=json.loads(probe.stdout),
                                  default_cutout_cached=any(p.is_file() for p in [Path.home()/".rembg/models/isnet-general-use/isnet-general-use.onnx",Path.home()/".u2net/isnet-general-use.onnx"]),
                                  plan_models=[*IMAGE_MODELS,*VIDEO_MODELS]),indent=2)); return 0
        if args.cmd=="task" or args.cmd=="video" and args.poll_only:
            if getattr(args,"dry_run",False):
                print(json.dumps(dict(operation="resume",task_id=getattr(args,"task_id",None) or args.poll_only,provider_calls=0))); return 0
            if getattr(args,"transparent",False): require_local_cutout()
            return resume_task(args)
        if args.cmd=="enhance":
            if args.mode=="preserve":
                if args.model or args.size or args.seed is not None or args.prompt or args.quality!="draft":
                    _fail("preserve enhancement uses local filters; model, size, seed, prompt and final quality belong to generative mode")
                if args.submit_only: _fail("submit-only is for provider jobs")
                arguments=["enhance-local","--input",args.input]
                for key in ("brightness","contrast","color","sharpness","denoise"):
                    arguments.extend(["--"+key,str(getattr(args,key))])
                for key in ("outdir","name"):
                    if getattr(args,key): arguments.extend(["--"+key,getattr(args,key)])
                if args.autocontrast: arguments.append("--autocontrast")
                if args.dry_run:
                    print(json.dumps(dict(operation="enhance-local",arguments=arguments,provider_calls=0),indent=2)); return 0
                print(json.dumps(public_result(local_json(arguments)),indent=2)); return 0
            if (args.brightness,args.contrast,args.color,args.sharpness,args.denoise,args.autocontrast)!=(1.0,1.03,1.0,1.15,0,False):
                _fail("local adjustment flags belong to preserve mode; use prompt instructions for generative enhancement")
            prompt="Restore and enhance this image: reduce noise and compression artifacts, improve clarity and natural lighting. Preserve the subject, identity, text, geometry, colors and composition; avoid invented elements or excessive smoothing. " +args.prompt
            model,reason=route_image(args.model,refs=1,size=args.size)
            body=build_image_request(model,prompt,[args.input],args.size,1,None,args.seed,False,False,None,None,"direct" if model==QWEN else None,"auto",args.quality)
            args.ref=[args.input]
            return run_image(args,body,model,"generative enhancement; "+reason)
        if args.cmd=="image" or args.cmd=="route" and args.what=="image":
            model,reason=route_image(args.model,len(args.ref),sequential=args.sequential,bbox=bool(args.bbox),palette=bool(args.palette),
                                    iteration=args.iteration,n=args.n,size=args.size,negative=bool(args.negative))
            if args.cmd=="route":
                print(json.dumps(dict(model=model,reason=reason))); return 0
            body=build_image_request(model,args.prompt,args.ref,args.size,args.n,args.negative,args.seed,args.watermark,
                                     args.sequential,args.bbox,args.palette,args.extend_mode,args.thinking,args.quality)
            return run_image(args,body,model,reason)
        if args.cmd=="video" or args.cmd=="route" and args.what=="video":
            audio=None if args.audio=="auto" else args.audio=="on"
            extend=None if args.prompt_extend=="auto" else args.prompt_extend=="on"
            model,reason=route_video(args.model,ratio=args.ratio,duration=args.duration,audio=audio,prompt_extend=extend,
                                    video_mode=args.video_mode,**_video_inputs(args))
            if args.cmd=="route":
                print(json.dumps(dict(model=model,reason=reason))); return 0
            body=build_video_request(model,args.prompt,args.first_frame,args.ref,args.resolution,args.duration,args.ratio,args.seed,args.watermark,
                                     last_frame=args.last_frame,ref_video=args.ref_video,ref_audio=args.ref_audio,file=args.file,link=args.link,
                                     media_json=args.media_json,audio=audio,prompt_extend=extend,video_mode=args.video_mode,input_video_seconds=args.input_video_seconds)
            return run_video(args,body,model,reason)
    except MediaError as exc:
        detail=re.sub(r"sk-[A-Za-z0-9.\-_]{6,}","<redacted>",exc.message)
        detail=re.sub(r"data:[^;\s]+;base64,[A-Za-z0-9+/=]+","<image data omitted>",detail)
        print(json.dumps(dict(error=exc.kind,detail=detail),ensure_ascii=False),file=sys.stderr)
        return exc.exit_code
    except (OSError,ValueError,TypeError,KeyError,subprocess.TimeoutExpired) as exc:
        # Do not dump request bodies or locals when validation/IO fails.
        print(json.dumps(dict(error="input-or-io",detail=re.sub(r"sk-[A-Za-z0-9.\-_]{6,}","<redacted>",str(exc))),ensure_ascii=False),file=sys.stderr)
        return 2


if __name__=="__main__":
    raise SystemExit(main())
