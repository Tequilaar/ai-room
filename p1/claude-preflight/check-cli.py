"""Probe only the pinned Claude Code binary's non-session config diagnostics."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parent
CLI = Path.home() / ".local/bin/claude"
EXPECTED_SHA = "09f153b46b5df9e8b3454716d682a91901de020cbca630f61dec1a015b32b5e9"
MODEL = "claude-opus-5-5"
MARKER = "AI_ROOM_OFFLINE_ALLOW_FIXTURE"
POLICY = {
    "model": MODEL, "availableModels": [MODEL], "fallbackModel": [],
    "switchModelsOnFlag": False, "effortLevel": "high", "maxEffortLevel": "high",
}


def run_probe():
    if hashlib.sha256(CLI.read_bytes()).hexdigest() != EXPECTED_SHA:
        raise RuntimeError("Version differs from the preflight baseline. Review the new binary first.")
    records = []
    with tempfile.TemporaryDirectory(prefix="ai-room-claude-check-") as temp:
        scratch = Path(temp)
        home, config, work, tmp = [scratch / name for name in ("home", "config", "work", "tmp")]
        for directory in (home, config, work, tmp):
            directory.mkdir()
        env = {
            "PATH": "/usr/bin:/bin", "HOME": str(home), "CFFIXED_USER_HOME": str(home),
            "CLAUDE_CONFIG_DIR": str(config), "TMPDIR": str(tmp), "LANG": "C",
            "DISABLE_AUTOUPDATER": "1", "DISABLE_TELEMETRY": "1", "DISABLE_ERROR_REPORTING": "1",
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", "DISABLE_NON_ESSENTIAL_MODEL_CALLS": "1",
        }
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            env[key] = "http://127.0.0.1:1"
        fixture = scratch / "synthetic-settings.json"

        def invoke(name, args, settings=None):
            if settings is not None:
                fixture.write_text(json.dumps(settings))
                args = ["--setting-sources", "", "--settings", str(fixture), *args]
            command = ["--bare", *args]
            # Only syntax, help, static diagnostics and an auto-mode rule read-back.
            if not (args[-1] in ("--version", "--help", "doctor") or args[-2:] == ["auto-mode", "config"]):
                raise ValueError("This preflight does not have a model or session entry point.")
            out = subprocess.run(
                [str(CLI), *command], cwd=work, env=env, stdin=subprocess.DEVNULL,
                capture_output=True, timeout=15, text=True,
            )
            # Preserve the selected safe diagnostics, never the full doctor/config output.
            warning = [s for s in out.stderr.splitlines() if re.fullmatch(
                r"Warning: Unknown --effort value 'fixture-invalid' .{1,8} ignoring it and using the default effort\. Valid values: [a-z, .]+", s
            )]
            diag_keys = [n for n in POLICY if re.search(r"›\s*" + n + r"\s*:", out.stdout)]
            record = {
                "name": name, "argv": [s.replace(str(fixture), "<synthetic-settings.json>") for s in command],
                "exit": out.returncode, "stderr_bytes": len(out.stderr.encode()),
                "selected_stderr_lines": warning,
            }
            if settings is not None:
                record["synthetic_settings"] = settings
            if args[-1] == "doctor":
                record.update({
                    "invalid_settings_reported": "Invalid settings" in out.stdout,
                    "reported_fields": diag_keys,
                    "declared_model_name_printed": MODEL in out.stdout,
                    "effective_model_and_effort_tuple_exposed": False,
                })
            elif args[-2:] == ["auto-mode", "config"]:
                obj = json.loads(out.stdout)
                record.update({
                    "returned_known_fields": sorted(set(obj).intersection(
                        {"allow", "environment", "soft_deny", "hard_deny", *POLICY}
                    )),
                    "allow_contains_fixture_marker": MARKER in obj["allow"],
                    "exposed_model_or_effort_fields": sorted(set(obj).intersection(POLICY)),
                })
            records.append(record)
            return out, record

        version, _ = invoke("version", ["--version"])
        if version.stdout.strip() != "2.1.317 (Claude Code)":
            raise RuntimeError("Unexpected CLI version.")
        top, _ = invoke("command discovery", ["--help"])
        doctor, _ = invoke("doctor help", ["doctor", "--help"])
        auto, _ = invoke("auto-mode help", ["auto-mode", "--help"])
        if not ("doctor" in top.stdout and "settings" in doctor.stdout and "effective auto mode config" in auto.stdout):
            raise RuntimeError("Expected read-only entry points unavailable.")
        cases = {
            "empty explicit settings": {},
            "single exact model and cap": POLICY,
            "invalid model type": {**POLICY, "model": False},
            "invalid allowlist type": {**POLICY, "availableModels": 33},
            "invalid fallback type": {**POLICY, "fallbackModel": False},
            "invalid flagged-switch type": {**POLICY, "switchModelsOnFlag": "not-a-boolean"},
            "invalid effort type": {**POLICY, "effortLevel": {}},
            "invalid cap type": {**POLICY, "maxEffortLevel": {}},
            "unknown effort value": {**POLICY, "effortLevel": "fixture-invalid"},
            "requested model outside list": {**POLICY, "model": "fixture-other-model"},
            "allowlist and fallback conflict": {**POLICY, "fallbackModel": ["fixture-other-model"]},
            "cap lower than requested": {**POLICY, "maxEffortLevel": "low"},
        }
        for name, cfg in cases.items():
            invoke(name, ["doctor"], cfg)
        auto_cfg = {**POLICY, "autoMode": {"allow": [MARKER]}}
        invoke("effective auto-mode baseline", ["auto-mode", "config"], {})
        invoke("effective auto-mode marker", ["auto-mode", "config"], auto_cfg)
        invoke("non-session mismatched --model", ["--model", "fixture-other-model", "auto-mode", "config"], auto_cfg)
        invoke("non-session lower cap", ["--effort", "high", "auto-mode", "config"], {**auto_cfg, "maxEffortLevel": "low"})
        invoke("non-session invalid --effort", ["--effort", "fixture-invalid", "auto-mode", "config"], auto_cfg)
        # A nonzero subprocess exit or a silent passing help invocation is never
        # turned into a successful effective-route check.
        index = {r["name"]: r for r in records}
        assert all(r["exit"] == 0 for r in records)
        for name, key in [
            ("invalid model type", "model"), ("invalid allowlist type", "availableModels"),
            ("invalid fallback type", "fallbackModel"), ("invalid flagged-switch type", "switchModelsOnFlag"),
        ]:
            assert index[name]["invalid_settings_reported"] and key in index[name]["reported_fields"]
        assert not index["effective auto-mode baseline"]["allow_contains_fixture_marker"]
        assert index["effective auto-mode marker"]["allow_contains_fixture_marker"]
        assert not index["effective auto-mode marker"]["exposed_model_or_effort_fields"]
        assert index["non-session invalid --effort"]["selected_stderr_lines"]
        assert all(not index[name]["invalid_settings_reported"] for name in (
            "single exact model and cap", "requested model outside list", "cap lower than requested",
        ))
        return {
            "scope": "Offline synthetic local configuration diagnostics, not effective subscription state or inference.",
            "cli": {"entry": "~/.local/bin/claude", "version": version.stdout.strip(), "sha256": EXPECTED_SHA},
            "controls": {
                "cwd_home_config_tmp": "isolated temporary directories, removed after execution",
                "settings": "doctor/config receive an explicit synthetic file and an empty --setting-sources list",
                "auth": "--bare, no inherited API/session/auth variables or helpers; no auth/status or user settings opened by the harness",
                "network": "Restricted execution environment. Nonessential traffic, updater, error reporting, telemetry and nonessential model calls disabled; all HTTP(S) proxy forms point at closed loopback. No packet capture or independent kernel-level egress attestation.",
                "doctor_scope": "Anthropic documents doctor (terminal command) as read-only installation/settings diagnostics without a session. It also checks installation and Remote Control eligibility; it is not a settings-only endpoint. Help/doctor do not establish that it makes zero auxiliary network attempts. Only fixed CLI entry used; restricted PATH excludes Homebrew/npm installations, no install/update/fix command.",
                "real_model_requests": 0, "sdk_or_session_or_print_invocations": 0,
            },
            "results": records,
            "interpretation": {
                "verified": "CLI read the synthetic settings file and detected wrong types for named fields. auto-mode config returned the marker in its effective classifier rules.",
                "effort": "An invalid --effort value produced a default-effort warning while the local command exited 0. A lower cap and unsupported/malformed values can pass doctor without a field diagnostic; effective effort remains unknown.",
                "limitations": "No general effective model/effort/allowlist/credit route or negotiated model was returned. doctor giving no diagnostic does not establish support or precedence. auto-mode config output is unrelated to model routing. Personal settings, managed sources, active account, server and actual inference were not verified.",
                "dispatch_allowed": False,
            },
            "official_references": [
                "https://code.claude.com/docs/en/cli-reference",
                "https://code.claude.com/docs/en/model-config",
                "https://code.claude.com/docs/en/settings",
            ],
        }


if __name__ == "__main__":
    evidence = run_probe()
    directory = ROOT / "evidence"
    directory.mkdir(exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False) as out:
        json.dump(evidence, out, ensure_ascii=False, indent=2)
        out.write("\n")
    os.replace(out.name, directory / "cli-config.json")
    print(f"PASS {len(evidence['results'])} local CLI diagnostics. Real dispatch blocked.")
