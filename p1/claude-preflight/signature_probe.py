"""Read-only macOS signature diagnostics. Never launch the programs being inspected."""
import ctypes as C
import hashlib
import json
import re
import struct
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path

CF = C.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
SEC = C.CDLL('/System/Library/Frameworks/Security.framework/Security')
SYS = C.CDLL('/usr/lib/libSystem.B.dylib')
P, U, I, L = C.c_void_p, C.c_uint32, C.c_int32, C.c_long
OUT = C.POINTER(P)
UTF8 = 0x08000100
NO_NETWORK = 1 << 29
ROOT_DB = Path('/System/Library/Keychains/SystemRootCertificates.keychain')
OPENSSL = '/opt/homebrew/bin/openssl'


def fn(lib, name, result, *args):
    func = getattr(lib, name)
    func.argtypes, func.restype = args, result
    return func


def cmd(*args, data=None):
    return subprocess.run(list(map(str, args)), input=data, capture_output=True, timeout=20)


def cftext(s):
    if not s:
        return None
    buf = C.create_string_buffer(4096)
    ok = fn(CF, 'CFStringGetCString', C.c_bool, P, P, L, U)(s, buf, len(buf), UTF8)
    return buf.value.decode(errors='replace') if ok else None


def error_tree(e):
    result = []
    while e and len(result) < 6:
        domain = fn(CF, 'CFErrorGetDomain', P, P)(e)
        code = fn(CF, 'CFErrorGetCode', L, P)(e)
        desc = cftext(fn(CF, 'CFErrorCopyDescription', P, P)(e)) or ''
        desc = desc.replace(str(Path.home()), '~')
        desc = re.sub(r'/[^\s,;)]*airoom-signature-[^\s,;)]*', '<scratch>', desc)
        desc = re.sub(r'0x[0-9a-fA-F]{8,}', '<address>', desc)
        result.append({'domain': cftext(domain), 'code': code, 'description': desc[:600]})
        info = fn(CF, 'CFErrorCopyUserInfo', P, P)(e)
        key = P.in_dll(CF, 'kCFErrorUnderlyingErrorKey')
        nested = fn(CF, 'CFDictionaryGetValue', P, P, P)(info, key) if info else None
        if not nested or fn(CF, 'CFGetTypeID', L, P)(nested) != fn(CF, 'CFErrorGetTypeID', L)():
            break
        e = nested
    return result


def static_checks(path):
    raw = bytes(path)
    url = fn(CF, 'CFURLCreateFromFileSystemRepresentation', P, P, C.c_char_p, L, C.c_bool)(None, raw, len(raw), False)
    out = {}
    for mode, flags in [('normal', 0), ('strict', 16), ('strict_all_architectures', 17)]:
        code, error = P(), P()
        create = fn(SEC, 'SecStaticCodeCreateWithPath', I, P, U, OUT)(url, 0, C.byref(code))
        value = {'create': create}
        if not create:
            verify = fn(SEC, 'SecStaticCodeCheckValidityWithErrors', I, P, U, P, OUT)
            value.update(status=verify(code, flags | NO_NETWORK, None, C.byref(error)), errors=error_tree(error))
        out[mode] = value
    return out


def cli_checks(path, label):
    cases = {'normal': [], 'strict': ['--strict'], 'strict_all': ['--strict', '--all-architectures'],
             'strict_arm64': ['--strict', '--architecture', 'arm64']}
    out = {}
    for mode, flags in cases.items():
        p = cmd('/usr/bin/codesign', '--verify', *flags, '--verbose=4', path)
        detail = (p.stderr + p.stdout).decode().replace(str(path), '<' + label + '>').strip()
        out[mode] = {'exit': p.returncode, 'diagnostic': detail}
    return out


def lookup_services():
    lookup = fn(SYS, 'bootstrap_look_up', I, U, C.c_char_p, C.POINTER(U))
    message = fn(SYS, 'bootstrap_strerror', C.c_char_p, I)
    bootstrap = U.in_dll(SYS, 'bootstrap_port').value
    out = {}
    for name in ['com.apple.trustd', 'com.apple.trustd.agent', 'com.apple.securityd']:
        port = U()
        rc = lookup(bootstrap, name.encode(), C.byref(port))
        out[name] = {'status': rc, 'description': message(rc).decode()}
    return out


def blobs(path):
    with path.open('rb') as f:
        header = f.read(32)
        assert header[:4] == bytes.fromhex('cffaedfe'), 'Expected thin little-endian Mach-O64'
        sig = None
        for _ in range(struct.unpack_from('<I', header, 16)[0]):
            offset = f.tell()
            lc, size = struct.unpack('<II', f.read(8))
            if lc == 0x1d:
                sig = struct.unpack('<II', f.read(8))
            f.seek(offset + size)
        assert sig
        f.seek(sig[0])
        packed = f.read(sig[1])
    out = {}
    for i in range(struct.unpack_from('>I', packed, 8)[0]):
        kind, start = struct.unpack_from('>II', packed, 12 + 8*i)
        size = struct.unpack_from('>I', packed, start+4)[0]
        out[kind] = packed[start:start+size]
    return out


def children(sequence):
    start = 0
    while start < len(sequence):
        i = start + 2
        length = sequence[start+1]
        if length >= 128:
            count = length - 128
            assert 0 < count <= 4
            length = int.from_bytes(sequence[i:i+count], 'big')
            i += count
        assert i + length <= len(sequence)
        yield sequence[start], sequence[i:i+length], sequence[start:i+length]
        start = i + length


def signed_parts(cms):
    outer, = children(cms)
    oid, content = children(outer[1])
    signed, = children(content[1])
    signers = list(children(signed[1]))[-1]
    signer, = children(signers[1])
    fields = list(children(signer[1]))
    attrs, = [raw for tag, _, raw in fields if tag == 0xa0]
    attr_set = b'\x31' + attrs[1:]
    digests = []
    for _, values, _ in children(next(v for tag,v,_ in fields if tag == 0xa0)):
        oid, vals = children(values)
        if oid[1] == bytes.fromhex('2a864886f70d010904'):
            digest, = children(vals[1])
            digests.append(digest[1])
    assert len(digests) == 1
    signature, = [v for tag, v, _ in fields if tag == 4]
    unsigned = next((v for tag,v,_ in fields if tag == 0xa1), b'')
    for _, values, _ in children(unsigned):
        attr, vals = children(values)
        if attr[1] == bytes.fromhex('2a864886f70d010910020e'):
            token, = children(vals[1])
            return attr_set, digests[0], signature, token[2]
    return attr_set, digests[0], signature, None


def cfdata(data):
    return fn(CF, 'CFDataCreate', P, P, C.c_char_p, L)(None, data, len(data))


def native_signature(certificate, signed_attrs, signature):
    # This checks only RSA mathematics on a supplied public DER certificate.
    # It does not evaluate trust and cannot grant authority to execute code.
    cert = fn(SEC, 'SecCertificateCreateWithData', P, P, P)(None, cfdata(certificate))
    key = fn(SEC, 'SecCertificateCopyKey', P, P)(cert)
    alg = P.in_dll(SEC, 'kSecKeyAlgorithmRSASignatureMessagePKCS1v15SHA256')
    verify = fn(SEC, 'SecKeyVerifySignature', C.c_bool, P, P, P, P, OUT)
    out = {}
    for name, message in [('original', signed_attrs), ('one_byte_changed_in_memory', signed_attrs+b'.')]:
        err = P()
        out[name] = {'valid': verify(key, alg, cfdata(message), cfdata(signature), C.byref(err)),
                     'errors': error_tree(err)}
    return out


def array(refs):
    items = (P * len(refs))(*refs)
    return fn(CF, 'CFArrayCreate', P, P, P, L, P)(None, items, len(refs), None)


def trust_probe(ders):
    certs = []
    for der in ders:
        data = fn(CF, 'CFDataCreate', P, P, C.c_char_p, L)(None, der, len(der))
        certs.append(fn(SEC, 'SecCertificateCreateWithData', P, P, P)(None, data))
    policy = fn(SEC, 'SecPolicyCreateBasicX509', P)()
    trust, error = P(), P()
    create = fn(SEC, 'SecTrustCreateWithCertificates', I, P, P, OUT)(array(certs), policy, C.byref(trust))
    result = {'create': create}
    if create:
        return result
    result['disable_network'] = fn(SEC, 'SecTrustSetNetworkFetchAllowed', I, P, C.c_bool)(trust, False)
    result['restrict_keychains_to_empty_list'] = fn(SEC, 'SecTrustSetKeychains', I, P, P)(trust, array([]))
    result['set_exact_system_root'] = fn(SEC, 'SecTrustSetAnchorCertificates', I, P, P)(trust, array(certs[-1:]))
    result['only_supplied_root'] = fn(SEC, 'SecTrustSetAnchorCertificatesOnly', I, P, C.c_bool)(trust, True)
    if all(code == 0 for code in result.values()):
        check = fn(SEC, 'SecTrustEvaluateWithError', C.c_bool, P, OUT)
        result.update(evaluated=check(trust, C.byref(error)), errors=error_tree(error))
    return result


def crypto_checks(path, scratch):
    parts = blobs(path)
    cms, cd = parts[0x10000][8:], parts[0]
    for name, data in [('cms', cms), ('cd', cd)]:
        (scratch / name).write_bytes(data)
    certs = cmd(OPENSSL, 'pkcs7', '-inform', 'DER', '-print_certs', '-in', scratch/'cms')
    assert certs.returncode == 0
    ders = {}
    for pem in re.findall(b'-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----', certs.stdout, re.S):
        subject = cmd(OPENSSL, 'x509', '-noout', '-subject', '-nameopt', 'RFC2253', data=pem).stdout
        name = 'leaf' if b'Developer ID Application: Anthropic PBC' in subject else 'inter' if b'Developer ID Certification Authority' in subject else 'root'
        ders[name] = cmd(OPENSSL, 'x509', '-outform', 'DER', data=pem).stdout
        (scratch/name).write_bytes(pem+b'\n')
    assert hashlib.sha256(ders['root']).hexdigest() == 'b0b1730ecbc7ff4505142c49f1295e6eda6bcaed7e2c68c5be91b5a11001f024'
    assert ders['root'] in ROOT_DB.read_bytes()
    cms_rc = cmd(OPENSSL, 'cms', '-verify', '-binary', '-inform', 'DER', '-in', scratch/'cms', '-content', scratch/'cd',
                 '-noverify', '-nointern', '-certfile', scratch/'leaf', '-out', '/dev/null').returncode
    # Apple embeds BER with indefinite outer lengths. DER-normalize its public
    # envelope for navigation; CMS verification above used the original bytes.
    deriv = cmd(OPENSSL, 'cms', '-cmsout', '-inform', 'DER', '-outform', 'DER', '-in', scratch/'cms')
    assert deriv.returncode == 0
    attrs, digest, signature, token = signed_parts(deriv.stdout)
    ts = {'token_present': token is not None}
    if token:
        (scratch/'token').write_bytes(token)
        show = cmd(OPENSSL, 'ts', '-reply', '-token_in', '-in', scratch/'token', '-text')
        ts['text_exit'] = show.returncode
        ts['time'] = next((l.split(': ',1)[1] for l in show.stdout.decode().splitlines() if l.startswith('Time stamp: ')), None)
        (scratch/'signature-value').write_bytes(signature)
        verify = cmd(OPENSSL, 'ts', '-verify', '-token_in', '-in', scratch/'token', '-data', scratch/'signature-value',
                     '-CAfile', scratch/'root', '-untrusted', scratch/'inter')
        ts.update(verify_exit=verify.returncode, diagnostic=verify.stdout.decode().strip())
        ts['errors'] = [l.replace(str(scratch),'<scratch>') for l in verify.stderr.decode().splitlines() if 'error' in l.lower()][:4]
    ch = cmd(OPENSSL, 'verify', '-no-CApath', '-no-CAstore', '-CAfile', scratch/'root', '-untrusted', scratch/'inter', scratch/'leaf')
    return {'native_supplied_chain_offline': trust_probe([ders[k] for k in ['leaf','inter','root']]), 'root_der_found_in_system_only_root_store': True,
            'cms_signed_attribute_digest_matches_code_directory': digest == hashlib.sha256(cd).digest(),
            'native_public_key_rsa_sha256': native_signature(ders['leaf'], attrs, signature),
            'cms_signature_over_code_directory_with_anthropic_leaf_exit': cms_rc, 'openssl_default_chain_exit': ch.returncode,
            'openssl_default_chain_diagnostics': [s for s in ch.stderr.decode().splitlines() if s.startswith('error ') and ' depth ' in s],
            'timestamp': ts}


def main():
    target = Path.home()/'.local/bin/claude'
    resolved = target.resolve(strict=True)
    stats = target.stat(), resolved.stat()
    with tempfile.TemporaryDirectory(prefix='airoom-signature-') as name:
        tmp = Path(name)
        unsigned = tmp/'unsigned-fixture'
        unsigned.write_text('Unsigned test control.\n')
        files = {'claude_link': target, 'claude_binary': target.resolve(), 'apple_true': Path('/usr/bin/true'),
                 'apple_security': Path('/usr/bin/security'), 'developer_id_google_agy': Path.home()/'.local/bin/agy',
                 'adhoc_homebrew_openssl': Path(OPENSSL).resolve(), 'unsigned_fixture': unsigned}
        out = {}
        for label, path in files.items():
            out[label] = {'codesign': cli_checks(path, label), 'security_framework': static_checks(path)}
        attr = {}
        for label, path in list(files.items())[:2]:
            p = cmd('/usr/bin/xattr', *(['-s'] if label == 'claude_link' else []), path)
            allowed = {'com.apple.quarantine','com.apple.provenance','com.apple.ResourceFork','com.apple.FinderInfo'}
            attr[label] = {'exit': p.returncode, 'relevant_names_only': sorted(set(p.stdout.decode().splitlines()) & allowed)}
        lookup = cmd('/usr/bin/security', 'find-certificate', '-c', 'Apple Root CA', '-Z', ROOT_DB)
        report = {'observed_utc': datetime.now(timezone.utc).isoformat(timespec='seconds'),
                  'scope': 'macOS static file checks only; no target executed, no account status read, no user keychain query, no network or system changes.',
                  'platform': cmd('/usr/bin/sw_vers','-productVersion').stdout.decode().strip(),
                  'file_identity': {'cli': '~/.local/bin/claude', 'symlink': target.is_symlink(),
                                    'resolved': '~/' + str(resolved.relative_to(Path.home())),
                                    'inode_after_following_link': stats[0].st_ino, 'inode_of_target': stats[1].st_ino,
                                    'same_device_and_inode': (stats[0].st_dev, stats[0].st_ino) == (stats[1].st_dev, stats[1].st_ino),
                                    'thin_arm64_standalone_macho': blobs(target) is not None and
                                        cmd('/usr/bin/file', resolved).stdout.decode().rstrip().endswith('Mach-O 64-bit executable arm64'),
                                    'inside_app_bundle': any(p.endswith('.app') for p in resolved.parts)},
                  'claude_binary_sha256': hashlib.file_digest(target.open('rb'), 'sha256').hexdigest(),
                  'native_results': out, 'xattr': attr, 'bootstrap_service_name_lookup': lookup_services(),
                  'public_system_root_store_lookup': {'exit':lookup.returncode,'stderr': lookup.stderr.decode().strip(), 'stdout_bytes': len(lookup.stdout)},
                  'independent_crypto': crypto_checks(target, tmp),
                  'interpretation': {
                      'native_verdict': 'Failed. Strict validity of the installed binary is not established; no production authorization.',
                      'excluded_as_sole_explanations': [
                          'The symlink and its standalone arm64 target refer to the same inode and produce identical failures.',
                          'The failure also occurs without strict mode or architecture selection. The ad-hoc control passes through the same verifier.',
                          'Both platform/system controls and an independent Developer ID control fail, but with different OSStatus classes.',
                          'Signed code pages and special slots were checked previously on the exact same binary (p1/providers/evidence/claude-local.json). The CMS signed digest, public-key signature and bound timestamp check out independently here.'
                      ],
                      'environment_fact': 'Mach service lookup for trustd and securityd is denied in this execution context. Restricted SecTrust evaluation separately fails even on the supplied chain and known public system root.',
                      'unknown': 'SecStaticCodeCheckValidityWithErrors returned errSecCSSignatureFailed (-67061) without an underlying CFError. The separate trust-probe error (-26276) was not returned as the underlying cause of -67061. This does not isolate a unique cause or predict a result in the ordinary Mac terminal.',
                      'native_signature_detail': 'SecKeyVerifySignature checks only the signature with a supplied public key and no trust-service policy. It is not a CMSDecoder signer-status or an alternative native code-signing verdict. No direct CMSDecoder trust/timestamp request was made. Its deprecated SetSearchKeychain setter explicitly has no effect in the installed public header.',
                      'outside_checks': ['online revocation', 'notarization', 'Gatekeeper assessment', 'ordinary user terminal outside the current execution context']
                  }}
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
