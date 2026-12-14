<?php
/** Shared helpers for index.php and api.php */
function lv_config(): array
{
    static $c = null;
    return $c ??= require __DIR__ . '/../config.php';
}

/** true when no key is configured, or the request carries the right ?key= */
function lv_key_ok(): bool
{
    $need = (string)(lv_config()['access_key'] ?? '');
    return $need === '' || hash_equals($need, (string)($_GET['key'] ?? ''));
}

/** IPs from ?ips= / ?mainIp= / the path  .../live_logView/mainIp=1.2.3.4,5.6.7.8 */
function lv_ips(): array
{
    $raw = (string)($_GET['ips'] ?? $_GET['mainIp'] ?? '');
    if ($raw === '') {
        $path = (string)($_SERVER['PATH_INFO'] ?? parse_url($_SERVER['REQUEST_URI'] ?? '', PHP_URL_PATH) ?? '');
        if (preg_match('~mainIp=([^/?]+)~i', urldecode($path), $m)) $raw = $m[1];
    }
    $out = [];
    foreach (preg_split('/[,+\s]+/', $raw) as $ip) {
        if ($ip !== '' && filter_var($ip, FILTER_VALIDATE_IP) && !in_array($ip, $out, true)) $out[] = $ip;
    }
    return array_slice($out, 0, 50);
}
