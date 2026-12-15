<?php
declare(strict_types=1);

namespace KumoPortal;

final class HttpError extends \RuntimeException
{
    public function __construct(public int $status, string $message)
    {
        parent::__construct($message);
    }
}

/** Shell-quote (same idea as Python shlex.quote): safe to paste into bash. */
function q($v): string
{
    $s = (string)$v;
    if ($s !== '' && preg_match('/^[A-Za-z0-9@%+=:,.\/_-]+$/', $s)) return $s;
    return "'" . str_replace("'", "'\"'\"'", $s) . "'";
}

function b64json(array $a): string
{
    return base64_encode(json_encode($a, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
}

/** pr*******19@gmail.com - recipients are always masked in the portal */
function mask_email($e): string
{
    $e = (string)$e;
    $i = strrpos($e, '@');
    if ($i === false) return $e;
    $u = substr($e, 0, $i);
    $d = substr($e, $i + 1);
    if (strlen($u) <= 3) return substr($u, 0, 1) . '**@' . $d;
    return substr($u, 0, 2) . str_repeat('*', max(2, strlen($u) - 4)) . substr($u, -2) . '@' . $d;
}

function token(int $bytes = 32): string
{
    return rtrim(strtr(base64_encode(random_bytes($bytes)), '+/', '-_'), '=');
}
