<?php
/** Runs ON the KumoMTA host: cancel matching queue suspensions (RESUME button). env KP_ARGS = base64(JSON {url, everything, kind, target}) */
$a = json_decode(base64_decode(getenv('KP_ARGS') ?: ''), true) ?: [];
function http(string $method, string $url, ?array $body = null)
{
    $ctx = stream_context_create(['http' => ['method' => $method, 'timeout' => 10, 'ignore_errors' => true,
        'header' => "Content-Type: application/json\r\n", 'content' => $body ? json_encode($body) : '']]);
    $r = @file_get_contents($url, false, $ctx);
    return $r === false ? null : json_decode($r, true);
}
$items = http('GET', $a['url']);
if (!is_array($items)) { echo "ERROR: could not read suspensions from {$a['url']}\n"; exit(1); }
$n = 0;
foreach ($items as $it) {
    if (empty($a['everything']) && (string)($it[$a['kind']] ?? '') !== (string)$a['target']) continue;
    http('DELETE', $a['url'], ['id' => $it['id']]);
    $n++;
    echo 'resumed: ', $it['domain'] ?? $it['tenant'] ?? $it['campaign'] ?? 'everything', ' (', $it['reason'] ?? '', ")\n";
}
echo $n ? "RESUMED $n suspension(s)\n" : "Nothing was paused for that target.\n";
