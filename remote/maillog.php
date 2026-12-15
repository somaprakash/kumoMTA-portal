<?php
/**
 * Runs ON the KumoMTA host (shipped by the portal, needs php-cli + zstd).
 * Reads one day of KumoMTA JSON delivery logs (zstd segments in /var/log/kumomta) and prints one
 * JSON document: newest rows (PowerMTA accounting-log style) + counts per source, sender domain,
 * recipient domain and PowerMTA bounce category.
 * Input: env KP_ARGS = base64(JSON {date, find, provider[], limit, tz, log_dir})
 */
$a = json_decode(base64_decode(getenv('KP_ARGS') ?: ''), true) ?: [];
$tzMin = isset($a['tz']) && $a['tz'] !== null ? (int)$a['tz'] : null;
$tz = $tzMin === null ? new DateTimeZone(date_default_timezone_get())
    : new DateTimeZone(sprintf('%+03d:%02d', intdiv($tzMin, 60), abs($tzMin) % 60));
$date = $a['date'] ?? (new DateTimeImmutable('now', $tz))->format('Y-m-d');
$find = strtolower((string)($a['find'] ?? ''));
$provider = array_map('strtolower', $a['provider'] ?? []);
$limit = (int)($a['limit'] ?? 500) ?: 500;
$logDir = $a['log_dir'] ?? '/var/log/kumomta';

const ACTION = ['Reception' => 'received', 'Delivery' => 'relayed', 'Bounce' => 'failed', 'AdminBounce' => 'failed',
    'Expiration' => 'failed', 'TransientFailure' => 'delayed'];

// ---- PowerMTA-style bounce categories ------------------------------------------------------
const CATEGORY_TEXT = [
    'delivered' => 'Accepted by the receiving server.',
    'bad-mailbox' => 'The address does not exist. Remove it from your list.',
    'bad-domain' => 'The recipient domain does not exist or has no mail server (check the spelling).',
    'inactive-mailbox' => 'The mailbox is disabled or inactive. Remove it from your list.',
    'quota-issues' => "The recipient's mailbox is full. It may work later.",
    'invalid-sender' => 'The receiver rejects the sender address or domain (check the From / return-path and its DNS).',
    'spam-related' => 'Blocked as spam or because of IP/domain reputation or a blocklist. Slow down, check blocklists and content.',
    'policy-related' => "Refused by the receiver's policy (SPF/DKIM/DMARC authentication, greylisting or local rules).",
    'rate-limited' => 'The receiver is throttling this IP (too much mail too fast). KumoMTA retries; lower the rate for this IP (warm-up).',
    'content-related' => 'The message content, size or format was refused.',
    'virus-related' => 'The receiver found a virus or a blocked attachment.',
    'relaying-issues' => 'The receiving server refused to relay for this recipient.',
    'routing-errors' => 'The message could not be routed (MX / mail loop / routing problem).',
    'no-answer-from-host' => 'The receiving server did not answer (timeout, refused or unreachable). KumoMTA retries.',
    'bad-connection' => 'The connection broke during delivery (network or TLS problem). KumoMTA retries.',
    'protocol-errors' => 'SMTP protocol error between the servers.',
    'bad-configuration' => 'Mail-server configuration problem on one side.',
    'message-expired' => 'The message stayed in the queue too long and was given up.',
    'admin-bounce' => 'Bounced on purpose from the portal (DELETE / ALL QUEUE DELETE).',
    'other' => "Not classified. Read the remote server's reply.",
];
const KUMO_CLASS = ['InvalidRecipient' => 'bad-mailbox', 'BadDomain' => 'bad-domain', 'DNSFailure' => 'bad-domain',
    'InactiveMailbox' => 'inactive-mailbox', 'QuotaIssues' => 'quota-issues', 'InvalidSender' => 'invalid-sender',
    'SpamBlock' => 'spam-related', 'SpamContent' => 'spam-related', 'PolicyRelated' => 'policy-related',
    'ContentRelated' => 'content-related', 'ProhibitedAttachment' => 'virus-related', 'VirusRelated' => 'virus-related',
    'RelayDenied' => 'relaying-issues', 'RoutingErrors' => 'routing-errors', 'NoAnswerFromHost' => 'no-answer-from-host',
    'BadConnection' => 'bad-connection', 'ProtocolErrors' => 'protocol-errors', 'BadConfiguration' => 'bad-configuration',
    'MessageExpired' => 'message-expired'];
const RULES = [
    ['administrator bounced', 'admin-bounce'], ['greylist', 'policy-related'], ['graylist', 'policy-related'],
    ['sender address', 'invalid-sender'], ['sender domain', 'invalid-sender'], ['sender rejected', 'invalid-sender'],
    ['tss04', 'rate-limited'], ['4.7.28', 'rate-limited'], ['rate limit', 'rate-limited'], ['too many', 'rate-limited'],
    ['try again later', 'rate-limited'], ['throttl', 'rate-limited'], ['temporarily deferred', 'rate-limited'],
    ['spamhaus', 'spam-related'], ['blocklist', 'spam-related'], ['blacklist', 'spam-related'], ['block list', 'spam-related'],
    ['listed', 'spam-related'], ['reputation', 'spam-related'], ['spam', 'spam-related'], ['tss09', 'spam-related'],
    ['s3150', 'spam-related'], ['s3140', 'spam-related'], ['5.7.606', 'spam-related'], ['5.7.511', 'spam-related'],
    ['unsolicited', 'spam-related'], ['5.7.26', 'policy-related'], ['5.7.27', 'policy-related'], ['dmarc', 'policy-related'],
    ['spf', 'policy-related'], ['dkim', 'policy-related'], ['unauthenticated', 'policy-related'], ['authentication', 'policy-related'],
    ['virus', 'virus-related'], ['attachment', 'virus-related'], ['user unknown', 'bad-mailbox'], ['unknown user', 'bad-mailbox'],
    ['no such user', 'bad-mailbox'], ['does not exist', 'bad-mailbox'], ["doesn't exist", 'bad-mailbox'],
    ['invalid recipient', 'bad-mailbox'], ['recipient rejected', 'bad-mailbox'], ['no mailbox', 'bad-mailbox'],
    ['mailbox unavailable', 'bad-mailbox'], ['address rejected', 'bad-mailbox'], ['host not found', 'bad-domain'],
    ['domain not found', 'bad-domain'], ['nxdomain', 'bad-domain'], ['no mx', 'bad-domain'], ['not found', 'bad-mailbox'],
    ['disabled', 'inactive-mailbox'], ['inactive', 'inactive-mailbox'], ['suspended', 'inactive-mailbox'], ['deactivated', 'inactive-mailbox'],
    ['quota', 'quota-issues'], ['mailbox full', 'quota-issues'], ['mailbox is full', 'quota-issues'], ['insufficient storage', 'quota-issues'],
    ['relay', 'relaying-issues'], ['timed out', 'no-answer-from-host'], ['timeout', 'no-answer-from-host'],
    ['connection refused', 'no-answer-from-host'], ['no route', 'no-answer-from-host'], ['unreachable', 'no-answer-from-host'],
    ['tls', 'bad-connection'], ['connection reset', 'bad-connection'], ['broken pipe', 'bad-connection'],
    ['expired', 'message-expired'], ['too old', 'message-expired'], ['message size', 'content-related'],
    ['too large', 'content-related'], ['content', 'content-related'],
];
const ENH = ['1.1' => 'bad-mailbox', '1.2' => 'bad-domain', '1.3' => 'bad-mailbox', '1.6' => 'bad-mailbox', '1.7' => 'invalid-sender',
    '1.8' => 'invalid-sender', '1.10' => 'bad-mailbox', '2.1' => 'inactive-mailbox', '2.2' => 'quota-issues', '2.3' => 'content-related',
    '3.4' => 'content-related', '4.1' => 'no-answer-from-host', '4.2' => 'bad-connection', '4.3' => 'routing-errors',
    '4.4' => 'routing-errors', '4.6' => 'routing-errors', '4.7' => 'message-expired', '5.0' => 'protocol-errors',
    '5.2' => 'protocol-errors', '5.4' => 'protocol-errors', '6.0' => 'content-related', '7.1' => 'policy-related',
    '7.7' => 'content-related', '7.9' => 'policy-related'];

function classify(string $action, string $report, string $kumo, string $type): string
{
    if ($action === 'relayed') return 'delivered';
    if ($action === 'received') return '';
    if ($type === 'AdminBounce') return 'admin-bounce';
    if ($type === 'Expiration') return 'message-expired';
    if (isset(KUMO_CLASS[$kumo])) return KUMO_CLASS[$kumo];
    $t = strtolower($report);
    foreach (RULES as [$n, $c]) if (str_contains($t, $n)) return $c;
    if (preg_match('/\b[245]\.(\d{1,3}\.\d{1,3})\b/', $t, $m) && isset(ENH[$m[1]])) return ENH[$m[1]];
    if (str_starts_with($t, '421') || str_starts_with($t, '451')) return 'rate-limited';
    return 'other';
}

function dom_of(string $a): string { $i = strrpos($a, '@'); return strtolower($i === false ? '' : substr($a, $i + 1)); }

$day = DateTimeImmutable::createFromFormat('!Y-m-d', $date, $tz);
if (!$day) { echo json_encode(['error' => 'bad date']); exit(0); }
$files = [];
foreach ([-1, 0, 1] as $d) $files = array_merge($files, glob($logDir . '/' . $day->modify("$d day")->format('Ymd') . '-*') ?: []);
$files = array_values(array_unique($files));
sort($files);
if (trim((string)shell_exec('command -v zstdcat')) === '') { echo json_encode(['error' => "zstdcat not found - install the 'zstd' package"]); exit(0); }

$rows = []; $bySource = []; $bySender = []; $byRcpt = []; $byCat = []; $bySrcCat = [];
$totals = []; $scanned = 0;
$inc = function (array &$arr, string $k, string $act) { $arr[$k][$act] = ($arr[$k][$act] ?? 0) + 1; };
foreach ($files as $f) {
    $p = popen('zstdcat -q ' . escapeshellarg($f) . ' 2>/dev/null', 'r');
    if (!$p) continue;
    while (($line = fgets($p)) !== false) {
        $scanned++;
        $r = json_decode($line, true);
        if (!is_array($r)) continue;
        $type = (string)($r['type'] ?? '');
        $action = ACTION[$type] ?? null;
        if (!$action) continue;
        $where = ($r['site'] ?? '') . ' ' . ($r['queue'] ?? '') . ' ' . ($r['egress_pool'] ?? '');
        if (str_contains($where, 'tsa.kumomta') || strtolower((string)($r['delivery_protocol'] ?? '')) === 'lua') continue;
        $ts = $r['timestamp'] ?? null;
        try {
            if (is_numeric($ts)) $when = (new DateTimeImmutable('@' . (int)$ts))->setTimezone($tz);
            elseif (is_string($ts)) $when = (new DateTimeImmutable($ts))->setTimezone($tz);
            else continue;
        } catch (Exception $e) { continue; }
        if ($when->format('Y-m-d') !== $date) continue;
        $rcpt = $r['recipient'] ?? '';
        if (is_array($rcpt)) $rcpt = $rcpt[0] ?? '';
        $rcpt = (string)$rcpt;
        $sender = (string)($r['sender'] ?? '');
        $src = (string)($r['egress_source'] ?? '');
        $rdom = dom_of($rcpt); $sdom = dom_of($sender);
        $totals[$action] = ($totals[$action] ?? 0) + 1;
        if ($action !== 'received') { $inc($bySource, $src ?: '(default)', $action); $inc($byRcpt, $rdom, $action); }
        $inc($bySender, $sdom, $action);
        if ($provider) { $hit = false; foreach ($provider as $pv) if (str_contains($rdom, $pv)) { $hit = true; break; } if (!$hit) continue; }
        $resp = $r['response'] ?? [];
        $report = trim(($resp['code'] ?? '') . ' ' . ($resp['content'] ?? ''));
        $cat = classify($action, $report, (string)($r['bounce_classification'] ?? ''), $type);
        if ($action === 'failed' || $action === 'delayed') { $inc($byCat, $cat, $action); $bySrcCat[$src ?: '(default)'][$cat][$action] = ($bySrcCat[$src ?: '(default)'][$cat][$action] ?? 0) + 1; }
        $row = ['ts' => $when->format('Y-m-d H:i:s'), 'source' => $src, 'pool' => (string)($r['egress_pool'] ?? ''),
            'from' => $sender, 'to' => $rcpt, 'action' => $action, 'report' => mb_substr($report, 0, 300), 'category' => $cat,
            'site' => (string)($r['site'] ?? ''), 'tenant' => (string)($r['tenant'] ?? ''), 'id' => (string)($r['id'] ?? '')];
        if ($find !== '' && !str_contains(strtolower(json_encode($row)), $find)) continue;
        $rows[] = $row;
        if (count($rows) > $limit * 4) { usort($rows, fn($x, $y) => strcmp($y['ts'], $x['ts'])); $rows = array_slice($rows, 0, $limit); }
    }
    pclose($p);
}
usort($rows, fn($x, $y) => strcmp($y['ts'], $x['ts']));
uasort($byRcpt, fn($x, $y) => array_sum($y) <=> array_sum($x));
echo json_encode([
    'date' => $date, 'files' => count($files), 'scanned' => $scanned, 'totals' => (object)$totals,
    'by_source' => (object)$bySource, 'by_sender_domain' => (object)$bySender,
    'by_rcpt_domain' => (object)array_slice($byRcpt, 0, 25, true), 'by_category' => (object)$byCat,
    'by_source_category' => (object)$bySrcCat, 'category_text' => CATEGORY_TEXT, 'rows' => array_slice($rows, 0, $limit),
], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE), "\n";
