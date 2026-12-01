#!/usr/bin/python3 -I
"""Read only the official CLI's status. This executable has no message or login action."""
from datetime import datetime, timezone
import ctypes
import hashlib
import json
import os
from pathlib import Path
import pwd
import subprocess
import sys
import tempfile

VERSION = "2.1.317"
SHA256 = "09f153b46b5df9e8b3454716d682a91901de020cbca630f61dec1a015b32b5e9"
ARGS = ("--safe-mode", "--setting-sources", "", "auth", "status", "--json")
AUTH = {"none", "claude.ai", "oauth_token", "api_key", "api_key_helper", "third_party"}
PLANS = {"max", "pro", "team", "enterprise", "free", "ultra"}
PROXY = "http://127.0.0.1:1"

def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()

def child_environment(home, username, temp, config):
    env = {
        "HOME": str(home), "USER": username, "LOGNAME": username, "PATH": "/usr/bin:/bin",
        "TMPDIR": str(temp), "LANG": "C", "DISABLE_AUTOUPDATER": "1", "DISABLE_TELEMETRY": "1",
        "DISABLE_ERROR_REPORTING": "1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "DISABLE_NON_ESSENTIAL_MODEL_CALLS": "1",
    }
    if config is not None:
        env["CLAUDE_CONFIG_DIR"] = config
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env[name] = PROXY
    return env

def project_status(raw, exit_code, expected_dir):
    result = {"cli_exit": exit_code, "loggedIn": None, "authMethod": None, "apiProvider": None,
              "subscriptionType": None, "config_directory_matches": None, "outcome": "status_unverified"}
    try:
        fields = json.loads(raw)
    except (ValueError, UnicodeError):
        return result
    if not isinstance(fields, dict):
        return result
    method = fields.get("authMethod")
    plan = fields.get("subscriptionType")
    config = fields.get("configDirectory")
    result.update(loggedIn=fields.get("loggedIn") if type(fields.get("loggedIn")) is bool else None,
                  authMethod=method if isinstance(method, str) and method in AUTH else None,
                  apiProvider="firstParty" if fields.get("apiProvider") == "firstParty" else None,
                  subscriptionType=plan if isinstance(plan, str) and plan in PLANS else None,
                  config_directory_matches=os.path.normpath(config) == str(expected_dir) if isinstance(config, str) else None)
    if result["config_directory_matches"] is not True:
        return result
    if exit_code == 1 and result["loggedIn"] is False and method == "none":
        result["outcome"] = "no_login_visible"
    elif exit_code == 0 and result["loggedIn"] is True and method == "claude.ai" and result["apiProvider"] == "firstParty":
        result["outcome"] = "claude_ai_login_visible"
    return result

def manager_name():
    try:
        call = subprocess.run(["/bin/launchctl", "managername"], stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={"PATH": "/usr/bin:/bin"}, timeout=3)
    except (OSError, subprocess.TimeoutExpired):
        return None
    value = call.stdout.strip()
    return value.decode() if call.returncode == 0 and value in (b"Aqua", b"Background", b"LoginWindow", b"System") else None

def mac_security_session():
    # SessionGetInfo asks only about our process's own OS login session.
    try:
        framework = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security")
        lookup = framework.SessionGetInfo
        lookup.argtypes = [ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.POINTER(ctypes.c_uint32)]
        lookup.restype = ctypes.c_int32
        session = ctypes.c_uint32()
        if lookup(0xffffffff, ctypes.byref(session), None) == 0:
            return session.value
    except (OSError, AttributeError):
        pass
    return None

def status_checks(binary, work, env, expected, terminal):
    def read(args):
        try:
            proc = subprocess.run([str(binary), *args], cwd=work, env=env, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=12)
        except subprocess.TimeoutExpired:
            return {"cli_exit": None, "outcome": "status_timeout"}
        return project_status(proc.stdout, proc.returncode, expected)

    actual = read(ARGS)
    # A second local status lookup can distinguish settings-source differences in
    # a foreground terminal. Only the first lookup describes the AI Room entry.
    comparison = None
    if terminal and actual["outcome"] == "no_login_visible":
        comparison = read(("auth", "status"))
    return actual, comparison

def main():
    if len(sys.argv) != 1 or sys.platform != "darwin":
        print("此入口仅支持在 Mac 上无参数核对认证状态。")
        return 2
    account = pwd.getpwuid(os.getuid())
    home = Path(account.pw_dir)
    config = os.environ.get("CLAUDE_CONFIG_DIR")
    expected = Path(config) if config else home / ".claude"
    if (os.stat("/dev/console").st_uid != os.getuid() or os.getuid() != os.geteuid() or os.getuid() == 0 or os.environ.get("HOME") != str(home)
            or os.environ.get("CFFIXED_USER_HOME", str(home)) != str(home)
            or config == "" or not expected.is_absolute() or not expected.is_dir()):
        print("未执行。当前用户、主目录或已有配置目录无法核对。")
        return 2
    binary = home / ".local/share/claude/versions" / VERSION
    if not binary.is_file() or sha256(binary) != SHA256:
        print("未执行。可执行文件与已核验的 2.1.317 指纹不符。")
        return 2
    names = set(os.environ)
    report = {
        "observed_utc": datetime.now(timezone.utc).isoformat(),
        "version": VERSION, "binary_sha256": SHA256, "argv": list(ARGS),
        "console_user_matches_process": os.stat("/dev/console").st_uid == account.pw_uid,
        "real_and_effective_user_match": True, "home_matches_user_record": True,
        "launchd_manager": manager_name(), "mac_security_session_id": mac_security_session(),
        "posix_session_id": os.getsid(0),
        "launcher_stdin_is_tty": os.isatty(0),
        "launcher_cwd_is_home": Path.cwd() == home,
        "inherited_config_override_present": config is not None,
        "inherited_simple_present": "CLAUDE_CODE_SIMPLE" in names,
        "inherited_xdg_config_override_present": "XDG_CONFIG_HOME" in names,
        "cli_simple_present": False, "cli_bare": False, "model_messages": 0,
    }
    with tempfile.TemporaryDirectory(prefix="airoom-auth-") as root:
        work, temp = Path(root) / "work", Path(root) / "tmp"
        work.mkdir(); temp.mkdir()
        report["cli_empty_workdir"] = not any(work.iterdir())
        env = child_environment(home, account.pw_name, temp, config)
        result, comparison = status_checks(binary, work, env, expected, report["launcher_stdin_is_tty"])
    if comparison is not None:
        report["ordinary_auth_status_comparison"] = comparison
    report.update(result)
    # Keep only the allowlisted status projection, including on an unsuccessful run.
    directory = Path(__file__).resolve().parent / "evidence"
    with tempfile.NamedTemporaryFile("w", dir=directory, prefix="login-context-", suffix=".tmp",
                                     encoding="utf-8", delete=False) as receipt:
        temp_path = Path(receipt.name)
        try:
            json.dump(report, receipt, ensure_ascii=False, indent=2)
            receipt.write("\n")
        except BaseException:
            temp_path.unlink(missing_ok=True)
            raise
    saved_path = temp_path.with_suffix(".json")
    os.replace(temp_path, saved_path)
    print(json.dumps(result, ensure_ascii=False))
    print("脱敏记录已保存到项目 evidence/" + saved_path.name)
    return 0 if result["outcome"] == "claude_ai_login_visible" else 1

if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, KeyError):
        print("只读检查或结果保存未完成。未发送模型消息。")
        sys.exit(2)
