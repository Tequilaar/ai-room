"""Verify offline copies of Anthropic's public release metadata for this exact Mac build."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile


VERSION = "2.1.317"
PLATFORM = "darwin-arm64"
PRIMARY = "31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE"
BINARY = Path.home() / ".local/share/claude/versions" / VERSION


def verify_signer(exit_code, status):
    rows = [line.split()[1:] for line in status.splitlines() if line.startswith("[GNUPG:] ")]
    signatures = [row for row in rows if row and row[0] == "VALIDSIG"]
    rejected = {"BADSIG", "ERRSIG", "EXPSIG", "EXPKEYSIG", "REVKEYSIG", "NO_PUBKEY", "NODATA"}
    if exit_code or any(row and row[0] in rejected for row in rows) or len(signatures) != 1:
        raise ValueError(f"GPG detached signature verification did not pass (gpgv exit {exit_code})")
    fields = signatures[0]
    # VALIDSIG supplies the primary fingerprint last for a signing subkey.
    # With no optional primary field, only a direct signature by the pinned key qualifies.
    if len(fields) not in (10, 11) or (fields[10] if len(fields) == 11 else fields[1]) != PRIMARY:
        raise ValueError("The signature is not bound to the documented Anthropic primary key")


def match_artifact(manifest_bytes, binary):
    def unique_keys(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("Ambiguous duplicate manifest field")
            result[key] = value
        return result

    manifest = json.loads(manifest_bytes, object_pairs_hook=unique_keys)
    if manifest["version"] != VERSION:
        raise ValueError("Different release version")
    platform = manifest["platforms"][PLATFORM]
    checksum = platform["checksum"]
    if platform.get("binary", "claude") != "claude" or not re.fullmatch(r"[a-fA-F0-9]{64}", checksum):
        raise ValueError("Invalid darwin-arm64 executable entry")
    digest = hashlib.sha256()
    with binary.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != checksum.lower():
        raise ValueError("Installed executable differs from the signed manifest")
    return digest.hexdigest()


def verify_release(directory):
    names = ("claude-code.asc", "manifest.json", "manifest.json.sig")
    metadata = {}
    for name in names:
        with (directory / name).open("rb") as stream:
            content = stream.read(2 * 1024 * 1024 + 1)
        if not 0 < len(content) <= 2 * 1024 * 1024:
            raise ValueError(f"Missing or oversized public metadata: {name}")
        metadata[name] = content
    if not metadata["claude-code.asc"].lstrip().startswith(b"-----BEGIN PGP PUBLIC KEY BLOCK-----"):
        raise ValueError("Expected the armored public release signing key")
    gpg, gpgv = shutil.which("gpg"), shutil.which("gpgv")
    if not gpg or not gpgv:
        raise ValueError("Local gpg and gpgv are required for offline verification")
    with tempfile.TemporaryDirectory(prefix="ai-room-public-release-") as tmp:
        home = Path(tmp)
        env = {"HOME": tmp, "GNUPGHOME": tmp, "PATH": "/usr/bin:/bin", "LC_ALL": "C"}
        # Snapshot exactly the bytes to be verified and read, in a fresh private directory.
        for name in names:
            (home / name).write_bytes(metadata[name])
        proc = subprocess.run([gpg, "--no-options", "--batch", "--no-autostart", "--dearmor",
                               "--output", "release.gpg", "claude-code.asc"], cwd=home, env=env,
                              stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
        if proc.returncode:
            raise ValueError(f"Could not decode the public signing key (gpg exit {proc.returncode})")
        proc = subprocess.run([gpgv, "--homedir", tmp, "--keyring", str(home / "release.gpg"),
                               "--status-fd", "1", "manifest.json.sig", "manifest.json"], cwd=home,
                              env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
        verify_signer(proc.returncode, proc.stdout.decode("ascii", "replace"))
    return match_artifact(metadata["manifest.json"], BINARY)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("metadata_directory", type=Path, help="Local directory with three public metadata files")
    args = parser.parse_args()
    try:
        digest = verify_release(args.metadata_directory)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        # Numeric OS errors suffice; paths supplied by the caller need not enter the record.
        detail = f"metadata or executable unavailable (errno {error.errno})" if isinstance(error, OSError) else str(error)
        print(json.dumps({"release_verified": False, "reason": detail}, ensure_ascii=False))
        raise SystemExit(1)
    print(json.dumps({"release_verified": True, "version": VERSION, "platform": PLATFORM,
                      "primary_fingerprint": PRIMARY, "sha256": digest}))
