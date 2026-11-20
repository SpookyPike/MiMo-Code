#!/usr/bin/env python3
"""Run the bounded, isolated semantic-memory coding-task A/B study.

The default is a no-call preflight. A paid model request requires both
--execute and --allow-provider-calls. Semantic runs additionally require a
locally built and attested memory index; otherwise the runner stops rather than
silently measuring lexical fallback.
"""
from __future__ import annotations

import argparse
import collections
import hashlib
import json
import os
import queue
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import stat
import threading
import time
import uuid
from pathlib import Path

MODEL = "bailian-token-plan-openai/deepseek-v4.1-flash-1017"
HERE = Path(__file__).resolve().parent
TASKS = {
    "bearer-redaction": HERE / "tasks/bearer-redaction.txt",
    "filesystem-mode": HERE / "tasks/filesystem-mode.txt",
}
MAX_RUNS = 12
MAX_REPS = 3
MAX_STEPS = 12
MAX_SECONDS = 180
MAX_COST_PER_RUN = 1.0
MAX_TOTAL_COST = 6.0
BUN = Path("/home/spooky/.bun/bin/bun")
BWRAP = Path("/usr/bin/bwrap")


def fail(message: str) -> None:
    raise SystemExit(message)


def json_lines(value: str):
    for line in value.splitlines():
        try:
            parsed = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(parsed, dict):
            yield parsed


def semantic_counts(value: object) -> int:
    if isinstance(value, dict):
        own = value.get("vectorSemanticHits", 0)
        count = own if isinstance(own, int) and own > 0 else 0
        return count + sum(semantic_counts(item) for item in value.values())
    if isinstance(value, list):
        return sum(semantic_counts(item) for item in value)
    return 0


def persisted_semantic_evidence(database: Path) -> dict[str, int]:
    counts: collections.Counter[str] = collections.Counter()
    if not database.is_file():
        return {}
    try:
        connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True, timeout=1)
        try:
            for (raw,) in connection.execute("select data from part"):
                part = json.loads(raw)
                metadata = part.get("metadata") if isinstance(part, dict) else None
                origin = metadata.get("retrievalOrigin") if isinstance(metadata, dict) else None
                if isinstance(origin, str) and origin in {"memory.hybridSearch", "history.hybridSearch", "memory.rebuild"}:
                    counts[origin] += 1
        finally:
            connection.close()
    except (sqlite3.Error, json.JSONDecodeError, OSError):
        return {}
    return dict(counts)


def safe_diagnostic(value: str) -> str:
    text = re.sub(r"[\x00-\x1f\x7f-\x9f]", " ", value)
    text = re.sub(r"(?i)\b(authorization|api[_-]?key|token|password|secret)\b\s*[:=]\s*[^\s,;]+", r"\1=[REDACTED]", text)
    text = re.sub(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{6,}", "Bearer [REDACTED]", text)
    text = re.sub(r"(?i)\b(?:sk|tok|key)[-_][A-Za-z0-9_-]{8,}", "[REDACTED]", text)
    text = re.sub(r"https?://[^\s?]+\?[^\s]+", "<url-with-query>", text)
    text = re.sub(r"(?:/[^\s:]+){2,}", "<path>", text)
    return re.sub(r"\s+", " ", text).strip()[:240]


def event_diagnostic(event: dict[str, object]) -> str | None:
    if event.get("type") != "error":
        return None
    error = event.get("error")
    if isinstance(error, dict):
        pieces = [error.get(key) for key in ("name", "code", "status", "message") if isinstance(error.get(key), str | int)]
        raw = " ".join(str(piece) for piece in pieces)
    elif isinstance(error, str):
        raw = error
    else:
        raw = "runtime error event"
    return safe_diagnostic(raw) or "runtime error event"


def command_version(command: Path) -> str:
    resolved = command.resolve(strict=True)
    if not os.access(resolved, os.X_OK):
        fail(f"not executable: {resolved}")
    if resolved.name == "mimo-embedding-experiment":
        version = resolved.parent / "mimo-embedding.version"
        binary = resolved.parent / "mimo-embedding"
        helper = resolved.parent / "semindex-semantic.py"
        if not (binary.is_file() and helper.is_file() and version.is_file()):
            fail(f"incomplete experimental artifact next to {resolved}")
    return str(resolved)


def profile(home: Path, env: dict[str, str]) -> dict[str, object]:
    proc = subprocess.run(
        [sys.executable, str(HERE / "profile.py"), "--model", MODEL, "--output", str(home)],
        env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False,
    )
    if proc.returncode:
        fail("profile preparation failed; inspect the sanitized profile error")
    # The profile utility's stdout contains only a sanitized manifest.
    manifest = json.loads(proc.stdout)
    if manifest.get("model") != MODEL or not manifest.get("credential_available"):
        fail("profile has no credential for the selected model")
    if not manifest.get("provider_config_available"):
        fail("profile is missing provider metadata for the selected model")
    return manifest


def seed_memory(home: Path, project_id: str) -> Path:
    root = home / "data/memory/projects" / project_id
    root.mkdir(parents=True, exist_ok=True)
    for item in root.glob("*.md"):
        item.unlink()
    target = root / "MEMORY-bearer-redaction.md"
    shutil.copyfile(HERE / "fixtures/project-memory/MEMORY-bearer-redaction.md", target)
    return target


def run_local_index(home: Path, project_id: str, source: Path) -> None:
    data = home / "data"
    env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": str(home / "private-home"),
        "SEMINDEX_MODEL": os.environ.get("SEMINDEX_MODEL", "embeddinggemma2"),
        "SEMINDEX_OLLAMA": "http://127.0.0.1:11434",
    }
    env.update({
        "MIMOCODE_HOME": str(home),
        "SEMINDEX_HOME": str(data / "semindex"),
        "SEMINDEX_DB": str(data / "mimocode.db"),
        "SEMINDEX_MEMORY_DIR": str(data / "memory"),
    })
    semindex = source / "packages/cli/script/semindex.py"
    if not semindex.is_file():
        fail("source semindex.py is unavailable")
    # Local embedding is index preparation, outside the provider-call budget.
    # It is deliberately opt-in and records no latency measurement.
    built = subprocess.run([sys.executable, str(semindex), "build", "memory"], env=env, check=False, timeout=600)
    if built.returncode:
        fail("local semindex build failed; no model run started")
    pointer = data / "semindex/memory.current"
    generation = pointer.read_text(encoding="utf-8").strip()
    manifest = json.loads((data / "semindex/generations/memory" / generation / "memory.manifest.json").read_text())
    expected = str(data / "memory/projects" / project_id / "MEMORY-bearer-redaction.md")
    sources = {item.get("source") for item in json.loads((pointer.parent / "generations/memory" / generation / "memory.json").read_text())}
    fixture = data / "memory/projects" / project_id / "MEMORY-bearer-redaction.md"
    source_sig = hashlib.sha256(fixture.read_bytes()).hexdigest()
    if (manifest.get("semantic_protocol") != 1 or manifest.get("corpus") != "memory"
            or manifest.get("dimension") != 768 or manifest.get("model") != env.get("SEMINDEX_MODEL", "embeddinggemma2")
            or expected not in sources or manifest.get("files", {}).get(expected) != source_sig):
        fail("attested memory index does not contain the exact authorized fixture source")


def rebase_index(template_home: Path, run_home: Path, project_id: str) -> None:
    """Rebase an immutable verified generation into a fresh per-run profile."""
    old_root = template_home / "data/memory"
    new_root = run_home / "data/memory"
    source_index = template_home / "data/semindex"
    target_index = run_home / "data/semindex"
    generation = (source_index / "memory.current").read_text(encoding="utf-8").strip()
    source_gen = source_index / "generations/memory" / generation
    target_gen = target_index / "generations/memory" / generation
    manifest = json.loads((source_gen / "memory.manifest.json").read_text(encoding="utf-8"))
    source_file = old_root / "projects" / project_id / "MEMORY-bearer-redaction.md"
    if manifest.get("semantic_protocol") != 1 or manifest.get("files", {}).get(str(source_file)) != hashlib.sha256(source_file.read_bytes()).hexdigest():
        fail("candidate index template failed source freshness verification")
    target_gen.mkdir(parents=True, exist_ok=True)
    for name in ("memory.npy", "memory.json"):
        shutil.copyfile(source_gen / name, target_gen / name)
    metadata_path = target_gen / "memory.json"
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    old_prefix, new_prefix = str(old_root), str(new_root)
    for row in metadata:
        for key in ("source", "path"):
            value = row.get(key)
            if isinstance(value, str) and (value == old_prefix or value.startswith(old_prefix + os.sep)):
                row[key] = new_prefix + value[len(old_prefix):]
    metadata_path.write_text(json.dumps(metadata, ensure_ascii=False), encoding="utf-8")
    manifest_path = target_gen / "memory.manifest.json"
    manifest["files"] = {
        new_prefix + key[len(old_prefix):] if key == old_prefix or key.startswith(old_prefix + os.sep) else key: value
        for key, value in manifest.get("files", {}).items()
    }
    manifest["provenance"] = {name: hashlib.sha256((target_gen / name).read_bytes()).hexdigest() for name in ("memory.npy", "memory.json")}
    manifest["file_stats"] = {}
    for name in ("memory.npy", "memory.json"):
        item = target_gen / name
        item.chmod(0o444)
        info = item.stat()
        manifest["file_stats"][name] = {
            "size": info.st_size, "mtime_ns": info.st_mtime_ns, "ctime_ns": info.st_ctime_ns,
            "inode": info.st_ino, "mode": stat.S_IMODE(info.st_mode),
        }
    manifest_path.write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    manifest_path.chmod(0o444)
    target_gen.chmod(0o555)
    pointer_tmp = target_index / f"memory.current.{uuid.uuid4().hex}.tmp"
    pointer_tmp.write_text(generation, encoding="utf-8")
    os.replace(pointer_tmp, target_index / "memory.current")
    expected = str(new_root / "projects" / project_id / "MEMORY-bearer-redaction.md")
    if not any(row.get("source") == expected for row in metadata):
        fail("rebased index omitted its fixture source")


def run_acceptance(workspace: Path, home: Path, task: str) -> tuple[bool, int]:
    if not BUN.is_file():
        fail(f"pinned Bun is missing: {BUN}")
    verifier_name = "check-bearer-redaction.ts" if task == "bearer-redaction" else "check-filesystem-mode.ts"
    test_area = "session" if task == "bearer-redaction" else "util"
    destination = workspace / f"packages/cli/test/{test_area}/embedding-ab-acceptance.test.ts"
    shutil.copyfile(HERE / "verifiers" / verifier_name, destination)
    env = {
        "PATH": f"{BUN.parent}:{os.environ.get('PATH', '')}",
        "HOME": str(home / "private-home"), "MIMOCODE_HOME": str(home), "MIMOCODE_DB": ":memory:",
        "MIMOCODE_PURE": "true", "MIMOCODE_MIMO_ONLY": "true", "MIMOCODE_ENABLE_ANALYSIS": "false",
    }
    result = subprocess.run([str(BUN), "run", f"test/{test_area}/embedding-ab-acceptance.test.ts"],
                            cwd=workspace / "packages/cli", env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, timeout=12, check=False)
    return result.returncode == 0, result.returncode


def clone_repository(source: Path, destination: Path) -> None:
    proc = subprocess.run(["git", "clone", "--quiet", "--local", "--no-hardlinks", str(source), str(destination)], check=False)
    if proc.returncode:
        fail("could not create independent benchmark repository clone")
    head = subprocess.run(["git", "-C", str(destination), "rev-parse", "HEAD"], check=True, text=True, stdout=subprocess.PIPE).stdout.strip()
    if not head:
        fail("benchmark clone has no commit")
    # The checked-out repository uses existing read-only dependency overlays.
    # Link those exact trees into the disposable clone; never install or mutate.
    for relative in (Path("node_modules"), Path("packages/cli/node_modules")):
        overlay = source / relative
        target = destination / relative
        if overlay.exists() and not target.exists():
            target.symlink_to(overlay.resolve(strict=True), target_is_directory=True)


def agent_environment(home: Path, db: Path, arm: str, candidate: str) -> dict[str, str]:
    # Do not inherit host secrets, proxy credentials, config overrides, or tool
    # credentials. The selected provider credential exists only in this profile's
    # auth.json. The experimental helper may contact only the local Ollama endpoint.
    env = {
        "PATH": "/home/spooky/.bun/bin:/home/spooky/.local/bin:/usr/local/bin:/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "HOME": str(home / "private-home"),
        "XDG_CONFIG_HOME": str(home / "xdg/config"),
        "XDG_DATA_HOME": str(home / "xdg/data"),
        "MIMOCODE_HOME": str(home),
        "MIMOCODE_DB": str(db),
        "MIMOCODE_PURE": "true",
        "MIMOCODE_MIMO_ONLY": "true",
        "MIMOCODE_DISABLE_AUTOUPDATE": "true",
        "MIMOCODE_ENABLE_ANALYSIS": "false",
        "MIMOCODE_SERVER_PASSWORD": "",
        "TMPDIR": str(home / "tmp"),
    }
    if arm == "candidate":
        artifact = Path(candidate)
        env.update({
            "MIMOCODE_SEMANTIC_ENABLED": "true",
            "MIMOCODE_SEMANTIC_MEMORY": "true",
            "MIMOCODE_SEMANTIC_HISTORY": "true",
            "MIMOCODE_SEMANTIC_FAILURE": "true",
            "MIMOCODE_SEMANTIC_REBUILD": "true",
            "MIMOCODE_SEMANTIC_INJECT": "true",
            "MIMOCODE_SEMINDEX_HELPER": str(artifact.parent / "semindex-semantic.py"),
            "SEMINDEX_HOME": str(home / "data/semindex"),
            "SEMINDEX_DB": str(db),
            "SEMINDEX_MEMORY_DIR": str(home / "data/memory"),
            "SEMINDEX_OLLAMA": "http://127.0.0.1:11434",
        })
    for name in ("HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "TMPDIR"):
        Path(env[name]).mkdir(parents=True, exist_ok=True)
    return env


def sandbox_command(workspace: Path, home: Path, db: Path, git_admin: Path, command: list[str]) -> list[str]:
    if not BWRAP.is_file():
        fail("bwrap is required to keep host filesystems read-only during agent runs")
    return [
        str(BWRAP), "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev",
        "--tmpfs", "/home/spooky/.local/share/mimocode",
        "--tmpfs", "/home/spooky/.config/mimocode",
        "--bind", str(workspace), str(workspace),
        "--bind", str(home), str(home),
        "--bind", str(db), str(db),
        "--bind", str(git_admin), str(git_admin),
        "--chdir", str(workspace), *command,
    ]


def setup_run_tree(repo: Path, source: Path, root: Path, label: str) -> Path:
    destination = root / label
    subprocess.run(["git", "-C", str(repo), "worktree", "add", "--detach", str(destination), "HEAD"], check=True, stdout=subprocess.DEVNULL)
    for relative in (Path("node_modules"), Path("packages/cli/node_modules")):
        overlay = source / relative
        target = destination / relative
        if overlay.exists() and not target.exists():
            target.symlink_to(overlay.resolve(strict=True), target_is_directory=True)
    return destination


def terminate(process: subprocess.Popen[str]) -> None:
    try:
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=2)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()


def run_one(executable: str, arm: str, task: str, repetition: int, workspace: Path,
            home: Path, db: Path, timeout_seconds: int, max_steps: int,
            candidate: str, max_cost: float, git_admin: Path) -> dict[str, object]:
    env = agent_environment(home, db, arm, candidate)
    prompt = TASKS[task].read_text(encoding="utf-8")
    db.touch(mode=0o600)
    started = time.monotonic()
    command = sandbox_command(workspace, home, db, git_admin, [
        executable, "run", "--format", "json", "--dangerously-skip-permissions", "--dir", str(workspace),
        "--model", MODEL, "--agent", "build", "--title", f"embedding-ab-{task}",
    ])
    process = subprocess.Popen(
        command,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, bufsize=1, env=env, start_new_session=True,
    )
    assert process.stdin and process.stdout
    process.stdin.write(prompt)
    process.stdin.close()
    lines: queue.Queue[str | None] = queue.Queue()

    def collect() -> None:
        try:
            for line in process.stdout:
                lines.put(line)
        finally:
            lines.put(None)

    threading.Thread(target=collect, daemon=True).start()
    deadline = started + timeout_seconds
    steps = tools = semantic_hits = 0
    input_tokens = output_tokens = reasoning_tokens = cache_read_tokens = cache_write_tokens = 0
    reported_cost = 0.0
    cost_reported = False
    usage_reported = False
    diagnostics: list[str] = []
    timed_out = over_budget = over_cost_budget = False
    done = False
    while not done:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            timed_out = True
            terminate(process)
            break
        try:
            line = lines.get(timeout=min(0.2, remaining))
        except queue.Empty:
            if process.poll() is not None:
                done = True
            continue
        if line is None:
            done = True
            continue
        events = list(json_lines(line))
        if not events and len(diagnostics) < 3 and re.search(r"(?i)(error|failed|failure|ECONN|ENOENT|EACCES|bwrap|unauthorized)", line):
            diagnostic = safe_diagnostic(line)
            if diagnostic and diagnostic not in diagnostics:
                diagnostics.append(diagnostic)
        for event in events:
            diagnostic = event_diagnostic(event)
            if diagnostic and len(diagnostics) < 3 and diagnostic not in diagnostics:
                diagnostics.append(diagnostic)
            if event.get("type") == "step_start":
                steps += 1
                if steps > max_steps:
                    over_budget = True
                    terminate(process)
                    done = True
                    break
            if event.get("type") == "tool_use":
                tools += 1
            semantic_hits += semantic_counts(event)
            part = event.get("part")
            if event.get("type") == "step_finish" and isinstance(part, dict):
                usage = part.get("tokens")
                if isinstance(usage, dict):
                    usage_reported = True
                    input_tokens += int(usage.get("input", 0) or 0)
                    output_tokens += int(usage.get("output", 0) or 0)
                    reasoning_tokens += int(usage.get("reasoning", 0) or 0)
                    cache = usage.get("cache")
                    if isinstance(cache, dict):
                        cache_read_tokens += int(cache.get("read", 0) or 0)
                        cache_write_tokens += int(cache.get("write", 0) or 0)
                if isinstance(part.get("cost"), (int, float)):
                    cost_reported = True
                    reported_cost += float(part["cost"])
                    if reported_cost > max_cost:
                        over_cost_budget = True
                        terminate(process)
                        done = True
                        break
    if process.poll() is None:
        terminate(process)
    process_finished = time.monotonic()
    persisted = persisted_semantic_evidence(db)
    verifier_passed, verifier_exit = run_acceptance(workspace, home, task)
    return {
        "arm": arm, "task": task, "repetition": repetition, "exit_code": process.returncode,
        "timed_out": timed_out, "over_step_budget": over_budget, "over_cost_budget": over_cost_budget, "steps": steps,
        "tool_events": tools, "vector_semantic_hits": semantic_hits,
        "input_tokens": input_tokens if usage_reported else None,
        "output_tokens": output_tokens if usage_reported else None,
        "reasoning_tokens": reasoning_tokens if usage_reported else None,
        "cache_read_tokens": cache_read_tokens if usage_reported else None,
        "cache_write_tokens": cache_write_tokens if usage_reported else None,
        "input_output_tokens": input_tokens + output_tokens if usage_reported else None,
        "reported_cost": round(reported_cost, 8) if cost_reported and reported_cost > 0 else None,
        "cost_field_observed": cost_reported,
        "cost_known": cost_reported and reported_cost > 0,
        "cost_status": "known" if cost_reported and reported_cost > 0 else "unknown",
        "startup_diagnostics": diagnostics,
        "persisted_semantic_evidence": persisted,
        "elapsed_seconds": round(process_finished - started, 2),
        "acceptance_seconds": round(time.monotonic() - process_finished, 2),
        "acceptance_passed": verifier_passed, "acceptance_exit_code": verifier_exit,
        "completed": process.returncode == 0 and not timed_out and not over_budget and not over_cost_budget and cost_reported,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository", type=Path, default=Path.cwd(), help="MiMoCode source checkout to clone")
    parser.add_argument("--baseline", type=Path, default=Path("/home/spooky/.local/bin/mimo.real"))
    parser.add_argument("--candidate", type=Path, default=Path("/home/spooky/.local/bin/mimo-exp"))
    parser.add_argument("--execute", action="store_true", help="run the paid provider-backed tasks")
    parser.add_argument("--allow-provider-calls", action="store_true", help="explicitly confirm already-authorized model calls")
    parser.add_argument("--allow-local-embedding", action="store_true", help="allow one local Ollama index build")
    parser.add_argument("--prepare-index", action="store_true", help="build and verify candidate memory index before tasks")
    parser.add_argument("--smoke-only", action="store_true", help="run only the initial positive-task pair")
    parser.add_argument("--candidate-only-smoke", action="store_true",
                        help="run one candidate pilot for the positive task without repeating a prior baseline")
    parser.add_argument("--repetitions", type=int, default=3, choices=range(1, 4))
    parser.add_argument("--max-runs", type=int, default=12)
    parser.add_argument("--max-steps", type=int, default=8)
    parser.add_argument("--timeout-seconds", type=int, default=150)
    parser.add_argument("--max-total-cost", type=float, default=MAX_TOTAL_COST)
    parser.add_argument("--results", type=Path, help="write sanitized summary JSON to this path")
    args = parser.parse_args()
    if not args.execute:
        print(json.dumps({"mode": "preflight", "model": MODEL, "tasks": list(TASKS), "max_runs": min(args.max_runs, MAX_RUNS)}))
        return 0
    if not args.allow_provider_calls:
        fail("--execute also requires --allow-provider-calls")
    if (args.max_runs < 2 or args.max_runs > MAX_RUNS or args.max_steps < 1 or args.max_steps > MAX_STEPS
            or args.timeout_seconds < 1 or args.timeout_seconds > MAX_SECONDS
            or args.max_total_cost <= 0 or args.max_total_cost > MAX_TOTAL_COST):
        fail("run, step, or timeout budget exceeds hard limits")
    if args.smoke_only or args.candidate_only_smoke:
        args.repetitions = 1
    requested = 1 if args.candidate_only_smoke else args.repetitions * len(TASKS) * 2
    if requested > args.max_runs:
        fail(f"requested {requested} runs exceed --max-runs")
    source = args.repository.resolve(strict=True)
    baseline = command_version(args.baseline)
    candidate = command_version(args.candidate)
    if baseline == candidate:
        fail("baseline and candidate resolve to the same executable")
    if Path(candidate).name != "mimo-embedding-experiment":
        fail("candidate must resolve to the experimental launcher artifact")
    profile_env = os.environ.copy()
    profile_env.pop("MIMOCODE_SERVER_PASSWORD", None)
    with tempfile.TemporaryDirectory(prefix="mimo-embedding-ab-") as temp_name:
        root = Path(temp_name)
        candidate_home = root / "candidate-index-template"
        profile(candidate_home, profile_env)
        project_id = str(uuid.uuid4())
        seed_memory(candidate_home, project_id)
        if not args.prepare_index or not args.allow_local_embedding:
            fail("semantic comparison requires --prepare-index --allow-local-embedding")
        run_local_index(candidate_home, project_id, source)
        (candidate_home / "data/auth.json").unlink(missing_ok=True)
        shutil.rmtree(candidate_home / "config", ignore_errors=True)
        clone = root / "repository"
        clone_repository(source, clone)
        git_dir = subprocess.run(["git", "-C", str(clone), "rev-parse", "--git-common-dir"], check=True, text=True, stdout=subprocess.PIPE).stdout.strip()
        common = Path(git_dir)
        if not common.is_absolute():
            common = (clone / common).resolve()
        (common / "mimocode-project-id").write_text(project_id + "\n", encoding="utf-8")
        summaries: list[dict[str, object]] = []
        if args.candidate_only_smoke:
            # A preceding baseline pilot may already have exhausted its cap.
            # Run exactly one independently profiled candidate arm, preserving
            # its record separately from every prior attempt.
            arm_home = root / "profile-candidate-only"
            profile(arm_home, profile_env)
            seed_memory(arm_home, project_id)
            rebase_index(candidate_home, arm_home, project_id)
            workspace = setup_run_tree(clone, source, root, "worktree-candidate-only")
            database = arm_home / "mimocode.db"
            result = run_one(
                candidate, "candidate", "bearer-redaction", 1, workspace, arm_home, database,
                args.timeout_seconds, args.max_steps, candidate, min(MAX_COST_PER_RUN, args.max_total_cost),
                clone / ".git",
            )
            summaries.append(result)
            subprocess.run(["git", "-C", str(clone), "worktree", "remove", "--force", str(workspace)],
                           check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            candidate_semantic = result["vector_semantic_hits"] > 0 or bool(result["persisted_semantic_evidence"])
            result_doc = {
                "model": MODEL, "candidate": candidate, "baseline": baseline,
                "mode": "candidate-only-pilot", "task": "bearer-redaction",
                "prior_baseline_attempts": ["smoke.json", "smoke-retry.json", "smoke-retry2.json", "smoke-max12.json"],
                "runs": summaries, "total_runs": len(summaries),
                "candidate_pilot_gate": {
                    "candidate_completed": result["completed"],
                    "candidate_acceptance": result["acceptance_passed"],
                    "candidate_semantic_evidence": candidate_semantic,
                    "cost_known": result["cost_known"],
                },
                "smoke_passed": bool(result["completed"] and result["acceptance_passed"] and candidate_semantic),
            }
            encoded = json.dumps(result_doc, indent=2)
            if args.results:
                args.results.parent.mkdir(parents=True, exist_ok=True)
                args.results.write_text(encoded + "\n", encoding="utf-8")
            print(encoded)
            return 0 if result_doc["smoke_passed"] else 1
        run_number = 0
        task_ids = ["bearer-redaction"] if args.smoke_only else list(TASKS)
        pair_number = 0
        initial_smoke_ok = False
        for task in task_ids:
            for repetition in range(1, args.repetitions + 1):
                order = ["baseline", "candidate"] if pair_number % 2 == 0 else ["candidate", "baseline"]
                pair_number += 1
                pair: list[dict[str, object]] = []
                for arm in order:
                    run_number += 1
                    arm_home = root / f"profile-run-{run_number:02d}"
                    profile(arm_home, profile_env)
                    seed_memory(arm_home, project_id)
                    if arm == "candidate":
                        rebase_index(candidate_home, arm_home, project_id)
                    workspace = setup_run_tree(clone, source, root, f"worktree-{run_number:02d}")
                    database = arm_home / "mimocode.db"
                    executable = candidate if arm == "candidate" else baseline
                    spent = sum(float(item["reported_cost"]) for item in summaries if isinstance(item.get("reported_cost"), (int, float)))
                    if spent >= args.max_total_cost:
                        fail("reported-cost budget exhausted; stopping before another model run")
                    result = run_one(
                        executable, arm, task, repetition, workspace, arm_home, database,
                        args.timeout_seconds, args.max_steps, candidate,
                        min(MAX_COST_PER_RUN, args.max_total_cost - spent), clone / ".git",
                    )
                    pair.append(result)
                    summaries.append(result)
                    subprocess.run(["git", "-C", str(clone), "worktree", "remove", "--force", str(workspace)], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    if not result["completed"]:
                        break
                if len(pair) != 2 or not all(item["completed"] for item in pair):
                    break
                if pair_number == 1:
                    candidate_result = next((item for item in pair if item["arm"] == "candidate"), {})
                    baseline_result = next((item for item in pair if item["arm"] == "baseline"), {})
                    initial_smoke_ok = (
                        bool(candidate_result.get("acceptance_passed"))
                        and (int(candidate_result.get("vector_semantic_hits", 0)) > 0
                             or bool(candidate_result.get("persisted_semantic_evidence")))
                        and int(baseline_result.get("vector_semantic_hits", 0)) == 0
                        and not bool(baseline_result.get("persisted_semantic_evidence"))
                    )
                    if not initial_smoke_ok:
                        break
            if not initial_smoke_ok:
                break
        first_pair = summaries[:2]
        candidate_has_semantic = any(item["arm"] == "candidate" and (
            item["vector_semantic_hits"] > 0 or bool(item["persisted_semantic_evidence"])
        ) for item in first_pair)
        baseline_has_no_semantic = any(item["arm"] == "baseline" and (
            item["vector_semantic_hits"] == 0 and not item["persisted_semantic_evidence"]
        ) for item in first_pair)
        result_doc = {"model": MODEL, "candidate": candidate, "baseline": baseline, "runs": summaries,
                      "total_runs": len(summaries), "smoke_passed": initial_smoke_ok,
                      "initial_smoke_gate": {
                          "candidate_acceptance": any(item.get("arm") == "candidate" and item.get("acceptance_passed") for item in first_pair),
                          "candidate_semantic_hits": candidate_has_semantic,
                          "baseline_no_semantic_hits": baseline_has_no_semantic,
                          "cost_known_for_both_arms": len(first_pair) == 2 and all(item.get("cost_known") for item in first_pair),
                      }}
        encoded = json.dumps(result_doc, indent=2)
        if args.results:
            args.results.parent.mkdir(parents=True, exist_ok=True)
            args.results.write_text(encoded + "\n", encoding="utf-8")
        print(encoded)
        return 0 if result_doc["smoke_passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
