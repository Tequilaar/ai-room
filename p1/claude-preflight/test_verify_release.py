import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from verify_release import PLATFORM, PRIMARY, VERSION, match_artifact, verify_release, verify_signer


class ReleaseGateTests(unittest.TestCase):
    # These are examples of GnuPG status text, not signatures or key material.
    def status(self, signer=PRIMARY, primary=None):
        fields = ["[GNUPG:]", "VALIDSIG", signer, "2026-01-01", "1767225600", "0", "4", "0", "1", "10", "00"]
        return " ".join(fields + ([primary] if primary else []))

    def test_pinned_primary_and_subkey_transcripts(self):
        verify_signer(0, self.status())
        verify_signer(0, self.status("A" * 40, PRIMARY))

    def test_failure_unpinned_primary_and_ambiguous_status(self):
        valid = self.status()
        for code, text in [(1, valid), (0, ""), (0, self.status("A" * 40)),
                           (0, self.status(PRIMARY, "A" * 40)), (0, valid + "\n" + valid),
                           (0, valid + "\n[GNUPG:] REVKEYSIG fixture")]:
            with self.subTest(code=code, status=text), self.assertRaises(ValueError):
                verify_signer(code, text)

    def test_synthetic_version_platform_and_binary_binding(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "fixture"
            file.write_bytes(b"synthetic executable bytes")
            digest = hashlib.sha256(file.read_bytes()).hexdigest()
            entry = {"binary": "claude", "checksum": digest}
            doc = {"version": VERSION, "platforms": {PLATFORM: entry}}
            self.assertEqual(match_artifact(json.dumps(doc).encode(), file), digest)
            for other in [dict(doc, version="different"), dict(doc, platforms={"darwin-x64": entry}),
                          dict(doc, platforms={PLATFORM: dict(entry, checksum="0" * 64)}),
                          dict(doc, platforms={PLATFORM: dict(entry, binary="archive.tgz")})]:
                with self.subTest(other=other), self.assertRaises((ValueError, KeyError)):
                    match_artifact(json.dumps(other).encode(), file)
            with self.assertRaises(ValueError):
                match_artifact(b'{"version":"wrong","version":"2.1.317"}', file)

    def test_absent_public_inputs_block_before_reading_any_binary(self):
        with tempfile.TemporaryDirectory() as tmp, self.assertRaises(FileNotFoundError):
            verify_release(Path(tmp))

    def test_malformed_public_key_fails_in_real_offline_gpg(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "claude-code.asc").write_bytes(b"-----BEGIN PGP PUBLIC KEY BLOCK-----\nmalformed\n")
            (folder / "manifest.json").write_bytes(b'{}')
            (folder / "manifest.json.sig").write_bytes(b"synthetic signature placeholder")
            with self.assertRaisesRegex(ValueError, "gpg exit"):
                verify_release(folder)


if __name__ == "__main__":
    unittest.main()
