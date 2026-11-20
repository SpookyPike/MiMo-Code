#!/usr/bin/env python3
"""Prepare an isolated MiMo profile for the authorized embedding A/B benchmark.

Only the selected provider configuration and credential are copied. No model
requests are made here. Manifest output intentionally excludes credential data.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any

MODEL_REF = "bailian-token-plan-openai/deepseek-v4.1-flash-1017"
PROVIDER_ID = "bailian-token-plan-openai"
ENV_KEY_CANDIDATES = (
    "DASHSCOPE_API_KEY",
    "BAILIAN_API_KEY",
    "BAILIAN_TOKEN_PLAN_API_KEY",
)
CONFIG_NAMES = ("config.json", "mimocode.json", "mimocode.jsonc")


def _strip_jsonc(source: str) -> str:
    """Remove JSONC comments and trailing commas without touching string data."""
    out: list[str] = []
    i = 0
    in_string = False
    escaped = False
    while i < len(source):
        char = source[i]
        if in_string:
            out.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            i += 1
            continue
        if char == '"':
            in_string = True
            out.append(char)
            i += 1
            continue
        if char == "/" and i + 1 < len(source) and source[i + 1] == "/":
            i += 2
            while i < len(source) and source[i] not in "\r\n":
                i += 1
            continue
        if char == "/" and i + 1 < len(source) and source[i + 1] == "*":
            i += 2
            while i + 1 < len(source) and source[i:i + 2] != "*/":
                if source[i] in "\r\n":
                    out.append(source[i])
                i += 1
            i = min(len(source), i + 2)
            continue
        out.append(char)
        i += 1
    text = "".join(out)
    # Remove trailing commas outside strings.
    out.clear()
    i = 0
    in_string = False
    escaped = False
    while i < len(text):
        char = text[i]
        if in_string:
            out.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
        elif char == '"':
            in_string = True
            out.append(char)
        elif char == ",":
            look = i + 1
            while look < len(text) and text[look].isspace():
                look += 1
            if look >= len(text) or text[look] not in "]}":
                out.append(char)
        else:
            out.append(char)
        i += 1
    return "".join(out)


def _read_config(path: Path) -> dict[str, Any] | None:
    try:
        raw = path.read_text(encoding="utf-8")
        value = json.loads(_strip_jsonc(raw) if path.suffix == ".jsonc" else raw)
        return value if isinstance(value, dict) else None
    except (OSError, UnicodeError, json.JSONDecodeError):
        return None


def _merge(left: dict[str, Any], right: dict[str, Any]) -> dict[str, Any]:
    merged = dict(left)
    for key, value in right.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _merge(merged[key], value)
        else:
            merged[key] = value
    return merged


def _config_paths(args: argparse.Namespace) -> list[Path]:
    paths: list[Path] = []
    if args.source_config:
        paths.append(Path(args.source_config).expanduser())
    if os.environ.get("MIMOCODE_CONFIG"):
        paths.append(Path(os.environ["MIMOCODE_CONFIG"]).expanduser())
    home = os.environ.get("MIMOCODE_HOME")
    if home:
        config_dir = Path(home).expanduser() / "config"
    else:
        config_dir = Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config"))).expanduser() / "mimocode"
    config_dir_override = os.environ.get("MIMOCODE_CONFIG_DIR")
    if config_dir_override:
        config_dir = Path(config_dir_override).expanduser()
    paths.extend(config_dir / name for name in CONFIG_NAMES)
    cwd_config = Path.cwd() / ".mimocode"
    paths.extend(cwd_config / name for name in CONFIG_NAMES)
    return list(dict.fromkeys(paths))


def _source_config(args: argparse.Namespace) -> dict[str, Any]:
    config: dict[str, Any] = {}
    for path in _config_paths(args):
        value = _read_config(path)
        if value is not None:
            config = _merge(config, value)
    for env_name in ("MIMOCODE_CONFIG_CONTENT", "MIMOCODE_CONFIG_DEFAULTS"):
        raw = os.environ.get(env_name)
        if not raw:
            continue
        try:
            value = json.loads(_strip_jsonc(raw))
        except json.JSONDecodeError:
            continue
        if isinstance(value, dict):
            config = _merge(config, value)
    return config


def _auth_path(args: argparse.Namespace) -> Path:
    if args.source_auth:
        return Path(args.source_auth).expanduser()
    home = os.environ.get("MIMOCODE_HOME")
    if home:
        data = Path(home).expanduser() / "data"
    else:
        data = Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local" / "share"))).expanduser() / "mimocode"
    return data / "auth.json"


def _credential(args: argparse.Namespace, config: dict[str, Any]) -> tuple[dict[str, Any] | None, str | None]:
    try:
        raw_auth = _auth_path(args).read_text(encoding="utf-8")
        all_auth = json.loads(raw_auth)
        value = all_auth.get(PROVIDER_ID) if isinstance(all_auth, dict) else None
        if isinstance(value, dict) and value.get("type") in {"api", "oauth"}:
            if value.get("type") == "api" and isinstance(value.get("key"), str) and value["key"]:
                return dict(value), "auth_file"
            if value.get("type") == "oauth" and all(isinstance(value.get(k), str) and value[k] for k in ("access", "refresh")):
                return dict(value), "auth_file"
    except (OSError, UnicodeError, json.JSONDecodeError):
        pass

    raw_auth_content = os.environ.get("MIMOCODE_AUTH_CONTENT")
    if raw_auth_content:
        try:
            all_auth = json.loads(raw_auth_content)
            value = all_auth.get(PROVIDER_ID) if isinstance(all_auth, dict) else None
            if isinstance(value, dict) and value.get("type") == "api" and isinstance(value.get("key"), str) and value["key"]:
                return dict(value), "MIMOCODE_AUTH_CONTENT"
        except json.JSONDecodeError:
            pass

    provider = config.get("provider", {}).get(PROVIDER_ID, {}) if isinstance(config.get("provider"), dict) else {}
    options = provider.get("options", {}) if isinstance(provider, dict) else {}
    configured_key = options.get("apiKey") if isinstance(options, dict) else None
    if isinstance(configured_key, str) and configured_key:
        match = re.fullmatch(r"\{env:([A-Za-z_][A-Za-z0-9_]*)}", configured_key.strip())
        if match:
            name = match.group(1)
            value = os.environ.get(name)
            if value:
                return {"type": "api", "key": value}, f"env:{name}"
        elif not configured_key.startswith("{"):
            return {"type": "api", "key": configured_key}, "provider_config"

    requested_env = args.api_key_env
    for name in ([requested_env] if requested_env else []) + list(ENV_KEY_CANDIDATES):
        value = os.environ.get(name)
        if value:
            return {"type": "api", "key": value}, f"env:{name}"
    return None, None


def _manifest(home: Path, config: dict[str, Any], credential_source: str | None) -> dict[str, Any]:
    return {
        "model": MODEL_REF,
        "profile_home": str(home),
        "config_dir": str(home / "config"),
        "credential_available": credential_source is not None,
        "credential_source": credential_source,
        "provider_config_available": PROVIDER_ID in (config.get("provider") or {}),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, help="the authorized provider/model reference")
    parser.add_argument("--output", required=True, help="new temporary profile root")
    parser.add_argument("--source-auth", help="source auth.json; defaults to active MiMo data root")
    parser.add_argument("--source-config", help="additional configuration file to read for provider definition")
    parser.add_argument("--api-key-env", help="additional environment variable name to try as credential fallback")
    parser.add_argument("--check-only", action="store_true", help="inspect availability without writing a profile")
    args = parser.parse_args()
    if args.model != MODEL_REF:
        parser.error("model must be the specifically authorized benchmark model")

    output = Path(args.output).expanduser().absolute()
    if output.exists() or output.is_symlink():
        parser.error("output profile path must not already exist")
    source_config = _source_config(args)
    provider_config = source_config.get("provider", {}).get(PROVIDER_ID, {}) if isinstance(source_config.get("provider"), dict) else {}
    provider_config = dict(provider_config) if isinstance(provider_config, dict) else {}
    options = dict(provider_config.get("options", {})) if isinstance(provider_config.get("options"), dict) else {}
    # Credentials are stored only in auth.json; remove them from copied config.
    options.pop("apiKey", None)
    if options:
        provider_config["options"] = options
    else:
        provider_config.pop("options", None)
    target_config: dict[str, Any] = {"model": MODEL_REF, "provider": {}}
    if provider_config:
        target_config["provider"][PROVIDER_ID] = provider_config
    if provider_config.get("models"):
        # Keep custom model metadata for the explicitly selected model only.
        models = provider_config["models"]
        if isinstance(models, dict):
            model_name = MODEL_REF.split("/", 1)[1]
            target_config["provider"][PROVIDER_ID]["models"] = {model_name: models[model_name]} if model_name in models else {}
    credential, source = _credential(args, source_config)
    manifest = _manifest(output, target_config, source)
    if args.check_only:
        print(json.dumps(manifest, sort_keys=True))
        return 0 if source else 3
    if not credential:
        print("profile.py: selected provider credential is unavailable; no profile created", file=sys.stderr)
        return 3

    output.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=f".{output.name}.stage-", dir=output.parent))
    try:
        os.chmod(stage, 0o700)
        config_dir = stage / "config"
        data_dir = stage / "data"
        config_dir.mkdir(mode=0o700)
        data_dir.mkdir(mode=0o700)
        config_file = config_dir / "mimocode.json"
        auth_file = data_dir / "auth.json"
        config_file.write_text(json.dumps(target_config, indent=2) + "\n", encoding="utf-8")
        auth_file.write_text(json.dumps({PROVIDER_ID: credential}, indent=2) + "\n", encoding="utf-8")
        os.chmod(config_file, 0o600)
        os.chmod(auth_file, 0o600)
        os.replace(stage, output)
    except Exception:
        shutil.rmtree(stage, ignore_errors=True)
        print("profile.py: failed to prepare isolated profile", file=sys.stderr)
        return 1
    print(json.dumps(_manifest(output, target_config, source), sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
