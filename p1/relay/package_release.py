"""Package only the self-contained preview and evidence matched to this build."""
import hashlib
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

root = Path(__file__).resolve().parent
evidence = root / "evidence"


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def package():
    browser = json.loads((evidence / "browser-results.json").read_text())
    members = {
        "index.html": (root / "preview/index.html").read_bytes(),
        "HANDOFF.md": (root / "HANDOFF.md").read_bytes(),
    }
    if (browser["entry_sha256"] != sha256(members["index.html"])
            or browser["external_requests"] or browser["browser_errors"]):
        raise ValueError("Run browser acceptance on the exact build to be packaged.")
    for name in ("completed-task.jsonl", "recovered-task.jsonl", "unknown-aborted-task.jsonl"):
        data = (evidence / name).read_bytes()
        if browser["archives"][name]["sha256"] != sha256(data):
            raise ValueError("Browser evidence does not match " + name)
        members["evidence/" + name] = data
    for name in ("browser-results.json", "baseline.json"):
        members["evidence/" + name] = (evidence / name).read_bytes()
    members["SHA256SUMS.txt"] = "".join(
        f"{sha256(data)}  {name}\n" for name, data in sorted(members.items())
    ).encode()

    output = root / "release" / "AI-Room-Relay-Offline.zip"
    output.parent.mkdir(exist_ok=True)
    with NamedTemporaryFile(dir=output.parent, suffix=".zip", delete=False) as tmp:
        temp_path = Path(tmp.name)
    try:
        with ZipFile(temp_path, "w") as archive:
            for name, data in sorted(members.items()):
                # Stable metadata keeps byte-identical inputs reproducible.
                info = ZipInfo(name)
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                archive.writestr(info, data, compress_type=ZIP_DEFLATED)
        with ZipFile(temp_path) as archive:
            if archive.testzip() or any(archive.read(k) != v for k, v in members.items()):
                raise ValueError("The release ZIP failed its read-back check.")
        os.replace(temp_path, output)
    finally:
        temp_path.unlink(missing_ok=True)
    print(output.name, sha256(output.read_bytes()))


if __name__ == "__main__":
    package()
