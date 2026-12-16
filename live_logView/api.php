<?php
/**
 * JSON API for the live log page.
 * GET api.php?date=YYYY-MM-DD&tz=330&ips=1.2.3.4,5.6.7.8&provider=gmail[&key=...]
 * GET api.php?view=status&ips=...   live traffic in/out and queues
 */
declare(strict_types=1);
require __DIR__ . '/lib/common.php';
require __DIR__ . '/lib/LogReader.php';

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');
header('X-Robots-Tag: noindex, nofollow');

function out(int $code, array $body): never
{
    http_response_code($code);
    echo json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}

if (!lv_key_ok()) out(403, ['error' => 'Wrong or missing access key.']);

$cfg = lv_config();

// GET api.php?view=status&ips=...  -> live traffic in/out + queues (cached a few seconds, one reader at a time)
if (($_GET['view'] ?? '') === 'status') {
    require __DIR__ . '/lib/Status.php';
    $ips = lv_ips();
    $cf = sys_get_temp_dir() . '/kumo-status-' . sha1(json_encode([$ips, $cfg['log_dir'], $cfg['kumo_http'] ?? ''])) . '.json';
    $ttl = max(3, (int)($cfg['status_cache_seconds'] ?? 5));
    if (is_file($cf) && time() - filemtime($cf) < $ttl) { echo file_get_contents($cf); exit; }
    $lk = fopen($cf . '.lock', 'c');
    if ($lk) flock($lk, LOCK_EX);
    if (is_file($cf) && time() - filemtime($cf) < $ttl) { echo file_get_contents($cf); exit; }
    $json = json_encode((new Status($cfg))->build($ips), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    @file_put_contents($cf, $json, LOCK_EX);
    echo $json;
    exit;
}
$tz = (int)($_GET['tz'] ?? 0);
$tz = max(-840, min(840, $tz));
$date = (string)($_GET['date'] ?? '');
if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $date)) {
    $date = (new DateTimeImmutable('now', new DateTimeZone(sprintf('%+03d:%02d', intdiv($tz, 60), abs($tz) % 60))))->format('Y-m-d');
}
$provider = preg_replace('/[^a-z]/', '', (string)($_GET['provider'] ?? ''));
$ips = lv_ips();

// small file cache: many viewers / fast refresh read the logs at most every cache_seconds
$ttl = (int)($cfg['cache_seconds'] ?? 15);
$cacheFile = sys_get_temp_dir() . '/kumo-live-' . sha1(json_encode([$date, $tz, $ips, $provider, $cfg['log_dir']])) . '.json';
if ($ttl > 0 && is_file($cacheFile) && time() - filemtime($cacheFile) < $ttl) {
    echo file_get_contents($cacheFile);
    exit;
}
$lock = fopen($cacheFile . '.lock', 'c');
if ($lock) flock($lock, LOCK_EX);  // one reader at a time per query, the others wait and reuse the cache
if ($ttl > 0 && is_file($cacheFile) && time() - filemtime($cacheFile) < $ttl) {
    echo file_get_contents($cacheFile);
    exit;
}
try {
    $data = (new LogReader($cfg))->read($date, $tz, $ips, $provider);
} catch (Throwable $e) {
    out(500, ['error' => $e->getMessage()]);
}
$json = json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
if ($ttl > 0) @file_put_contents($cacheFile, $json, LOCK_EX);
echo $json;
