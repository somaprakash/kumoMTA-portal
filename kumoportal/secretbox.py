"""Encrypt SMTP passwords at rest in the portal database (stdlib only).

Construction: HMAC-SHA256 counter-mode keystream + HMAC-SHA256 tag (encrypt-then-MAC).
Key: 32 random bytes in <data_dir>/secret.key (mode 0600). KumoMTA never sees these values;
it only receives salted hashes.
"""
import base64
import hashlib
import hmac
import os
import secrets


class SecretBox:
    def __init__(self, data_dir):
        path = os.path.join(data_dir, "secret.key")
        if not os.path.exists(path):
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(secrets.token_bytes(32))
        with open(path, "rb") as f:
            master = f.read()
        self.k_enc = hmac.new(master, b"kumoportal-enc", hashlib.sha256).digest()
        self.k_mac = hmac.new(master, b"kumoportal-mac", hashlib.sha256).digest()

    def _stream(self, nonce, n):
        out, i = b"", 0
        while len(out) < n:
            out += hmac.new(self.k_enc, nonce + i.to_bytes(8, "big"), hashlib.sha256).digest()
            i += 1
        return out[:n]

    def encrypt(self, text: str) -> str:
        pt = text.encode()
        nonce = secrets.token_bytes(16)
        ct = bytes(a ^ b for a, b in zip(pt, self._stream(nonce, len(pt))))
        tag = hmac.new(self.k_mac, nonce + ct, hashlib.sha256).digest()
        return "v1:" + base64.urlsafe_b64encode(nonce + ct + tag).decode()

    def decrypt(self, token: str):
        try:
            if not token or not token.startswith("v1:"):
                return None
            raw = base64.urlsafe_b64decode(token[3:].encode())
            nonce, ct, tag = raw[:16], raw[16:-32], raw[-32:]
            if not hmac.compare_digest(tag, hmac.new(self.k_mac, nonce + ct, hashlib.sha256).digest()):
                return None
            return bytes(a ^ b for a, b in zip(ct, self._stream(nonce, len(ct)))).decode()
        except Exception:  # noqa: BLE001
            return None
