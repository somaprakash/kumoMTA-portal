<?php
declare(strict_types=1);

namespace KumoPortal;

/**
 * Encrypts SMTP passwords at rest. Same format as the Python version ("v1:" + urlsafe base64 of
 * nonce|ciphertext|tag, HMAC-SHA256 counter keystream + HMAC-SHA256 tag), so passwords saved by
 * the Python portal can still be shown after switching to PHP.
 */
final class SecretBox
{
    private string $kEnc;
    private string $kMac;

    public function __construct(string $dataDir)
    {
        $path = $dataDir . '/secret.key';
        if (!is_file($path)) {
            $old = umask(077);
            file_put_contents($path, random_bytes(32), LOCK_EX);
            umask($old);
            @chmod($path, 0600);
        }
        $master = (string)file_get_contents($path);
        $this->kEnc = hash_hmac('sha256', 'kumoportal-enc', $master, true);
        $this->kMac = hash_hmac('sha256', 'kumoportal-mac', $master, true);
    }

    private function stream(string $nonce, int $n): string
    {
        $out = '';
        for ($i = 0; strlen($out) < $n; $i++) {
            $out .= hash_hmac('sha256', $nonce . pack('J', $i), $this->kEnc, true);
        }
        return substr($out, 0, $n);
    }

    public function encrypt(string $text): string
    {
        $nonce = random_bytes(16);
        $ct = $text ^ $this->stream($nonce, strlen($text));
        $tag = hash_hmac('sha256', $nonce . $ct, $this->kMac, true);
        return 'v1:' . strtr(base64_encode($nonce . $ct . $tag), '+/', '-_');
    }

    public function decrypt($token): ?string
    {
        if (!is_string($token) || !str_starts_with($token, 'v1:')) return null;
        $raw = base64_decode(strtr(substr($token, 3), '-_', '+/'), true);
        if ($raw === false || strlen($raw) < 48) return null;
        $nonce = substr($raw, 0, 16);
        $ct = substr($raw, 16, -32);
        $tag = substr($raw, -32);
        if (!hash_equals(hash_hmac('sha256', $nonce . $ct, $this->kMac, true), $tag)) return null;
        $pt = $ct ^ $this->stream($nonce, strlen($ct));
        return mb_check_encoding($pt, 'UTF-8') ? $pt : null;
    }
}
