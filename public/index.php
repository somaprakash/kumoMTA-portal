<?php
/**
 * KumoPortal front controller (Apache / nginx + PHP-FPM).
 *   <base>/                  -> index.html (the single-page UI; Apache serves static files itself)
 *   <base>/api/...           -> JSON API
 *   <base>/live_logView      -> public read-only log page (data needs ?key=)
 */
declare(strict_types=1);
require __DIR__ . '/../src/bootstrap.php';

$cfg = require __DIR__ . '/../config.php';
$base = rtrim(str_replace('\\', '/', dirname($_SERVER['SCRIPT_NAME'] ?? '/index.php')), '/');
$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
if ($base !== '' && str_starts_with($path, $base)) $path = substr($path, strlen($base)) ?: '/';
$https = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') || ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https';

header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header('Referrer-Policy: no-referrer');
header('Cache-Control: no-store');

$static = function (string $file, array $extra = []) {
    header('Content-Type: text/html; charset=utf-8');
    header("Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
    foreach ($extra as $h) header($h);
    readfile(__DIR__ . '/' . $file);
};

if (rtrim($path, '/') === '/live_logView') { $static('live.html', ['X-Robots-Tag: noindex, nofollow']); exit; }
if (!str_starts_with($path, '/api/')) { $static('index.html'); exit; }

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($method === 'HEAD') $method = 'GET';
if ($method === 'POST') {
    $ov = strtoupper($_SERVER['HTTP_X_HTTP_METHOD_OVERRIDE'] ?? '');
    if (in_array($ov, ['PUT', 'DELETE'], true)) $method = $ov;
}
$raw = (string)file_get_contents('php://input', false, null, 0, 5 * 1024 * 1024);
$headers = ['x-requested-with' => $_SERVER['HTTP_X_REQUESTED_WITH'] ?? ''];
parse_str($_SERVER['QUERY_STRING'] ?? '', $query);

$api = new KumoPortal\Api($cfg['data_dir']);
[$status, $body] = $api->handle($method, $path, $raw, $query, $_COOKIE['kp_session'] ?? null, $headers);
if ($api->setCookie !== null) {
    setcookie('kp_session', $api->setCookie, ['expires' => $api->setCookie === '' ? time() - 3600 : time() + 43200,
        'path' => ($base ?: '') . '/', 'httponly' => true, 'samesite' => 'Strict', 'secure' => $https]);
}
http_response_code($status);
header('Content-Type: application/json');
echo json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
