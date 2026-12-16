<?php
require_once __DIR__ . '/Classifier.php';

/**
 * Reads one day of KumoMTA delivery logs (zstd JSON segments named YYYYMMDD-HHMMSS in UTC)
 * and builds PowerMTA-style statistics: totals, per IP, per error category, latest rows.
 */
final class LogReader
{
    private const ACTION = [
        'Reception' => 'received', 'Delivery' => 'relayed', 'Bounce' => 'failed',
        'AdminBounce' => 'failed', 'Expiration' => 'failed', 'TransientFailure' => 'delayed',
    ];
    private const PROVIDERS = [
        'gmail' => ['gmail.com', 'googlemail.com'],
        'yahoo' => ['yahoo.', 'ymail.com', 'rocketmail.com'],
        'outlook' => ['outlook.', 'hotmail.', 'live.', 'msn.com'],
        'aol' => ['aol.com', 'aim.com'],
        'comcast' => ['comcast.net'],
    ];

    public function __construct(private array $cfg) {}

    /** source name -> IP, from KumoMTA's sources.toml (falls back to "ip-1-2-3-4" -> 1.2.3.4) */
    public function sourceMap(): array
    {
        $map = [];
        $f = $this->cfg['sources_toml'] ?? '';
        if ($f && is_readable($f)) {
            $cur = null;
            foreach (file($f, FILE_IGNORE_NEW_LINES) as $line) {
                if (preg_match('/^\[source\."?([^"\]]+)"?\]/', trim($line), $m)) $cur = $m[1];
                elseif ($cur && preg_match('/^source_address\s*=\s*"([^"]+)"/', trim($line), $m)) $map[$cur] = $m[1];
                elseif (str_starts_with(trim($line), '[')) $cur = null;
            }
        }
        return $map;
    }

    private function ipOf(string $src, array $map, array $rec): string
    {
        if (isset($map[$src])) return $map[$src];
        $sa = $rec['source_address']['address'] ?? ($rec['source_address'] ?? null);
        if (is_string($sa) && $sa !== '') return preg_replace('/:\d+$/', '', trim($sa, '[]'));
        if (preg_match('/^ip-(\d+)-(\d+)-(\d+)-(\d+)$/', $src, $m)) return "$m[1].$m[2].$m[3].$m[4]";
        return $src !== '' ? $src : '(default)';
    }

    public static function mask(string $e): string
    {
        if (!str_contains($e, '@')) return $e;
        [$u, $d] = [substr($e, 0, strrpos($e, '@')), substr($e, strrpos($e, '@') + 1)];
        if (strlen($u) <= 3) return substr($u, 0, 1) . '**@' . $d;
        return substr($u, 0, 2) . str_repeat('*', max(2, strlen($u) - 4)) . substr($u, -2) . '@' . $d;
    }

    /**
     * @param string $date     Y-m-d in the viewer's timezone
     * @param int    $tzMin    viewer offset in minutes east of UTC (IST = 330)
     * @param array  $ips      only these sending IPs (empty = all)
     * @param string $provider gmail|yahoo|outlook|aol|comcast|''
     */
    public function read(string $date, int $tzMin, array $ips, string $provider): array
    {
        $dir = rtrim($this->cfg['log_dir'], '/');
        if (!is_dir($dir) && !file_exists($dir) && is_readable(dirname($dir))) {
            throw new RuntimeException("$dir does not exist yet - KumoMTA has not written any delivery log. Send a test mail, or check log_dir in config.php.");
        }
        if (!is_dir($dir) || !is_readable($dir) || !is_executable($dir)) {
            $u = function_exists('posix_geteuid') ? (posix_getpwuid(posix_geteuid())['name'] ?? 'www-data') : 'www-data / apache';
            throw new RuntimeException("Cannot read $dir - the web server user ($u) has no read access. Fix on the server: "
                . "sudo setfacl -R -m u:$u:rX $dir && sudo setfacl -d -m u:$u:rX $dir   (or click Deploy in KumoPortal / run install.sh again - both do this)");
        }
        $tz = new DateTimeZone(sprintf('%+03d:%02d', intdiv($tzMin, 60), abs($tzMin) % 60));
        $day = DateTimeImmutable::createFromFormat('!Y-m-d', $date, $tz);
        $files = [];
        foreach ([-1, 0, 1] as $d) {
            $files = array_merge($files, glob($dir . '/' . $day->modify("$d day")->format('Ymd') . '-*') ?: []);
        }
        sort($files);
        $map = $this->sourceMap();
        $want = array_flip($ips);
        $provNeedles = self::PROVIDERS[$provider] ?? [];
        $maxRows = (int)($this->cfg['max_rows'] ?? 300);
        $mask = (bool)($this->cfg['mask_recipients'] ?? true);

        $totals = ['received' => 0, 'relayed' => 0, 'delayed' => 0, 'failed' => 0];
        $byIp = [];
        $byCat = [];
        $rows = [];
        $scanned = 0;
        $zstd = $this->cfg['zstdcat'] ?? 'zstdcat';
        foreach ($files as $f) {
            $p = popen(escapeshellcmd($zstd) . ' -q ' . escapeshellarg($f) . ' 2>/dev/null', 'r');
            if (!$p) continue;
            while (($line = fgets($p)) !== false) {
                $scanned++;
                $r = json_decode($line, true);
                if (!is_array($r)) continue;
                $type = (string)($r['type'] ?? '');
                $action = self::ACTION[$type] ?? null;
                if (!$action) continue;
                $where = ($r['site'] ?? '') . ' ' . ($r['queue'] ?? '') . ' ' . ($r['egress_pool'] ?? '');
                if (str_contains($where, 'tsa.kumomta') || strtolower((string)($r['delivery_protocol'] ?? '')) === 'lua') continue;
                $ts = $r['timestamp'] ?? null;
                if (is_numeric($ts)) $when = (new DateTimeImmutable('@' . (int)$ts))->setTimezone($tz);
                elseif (is_string($ts)) { try { $when = (new DateTimeImmutable($ts))->setTimezone($tz); } catch (Exception $e) { continue; } }
                else continue;
                if ($when->format('Y-m-d') !== $date) continue;

                $rcpt = $r['recipient'] ?? '';
                if (is_array($rcpt)) $rcpt = $rcpt[0] ?? '';
                $rdom = strtolower(substr((string)$rcpt, strrpos((string)$rcpt, '@') !== false ? strrpos((string)$rcpt, '@') + 1 : 0));
                if ($provNeedles) {
                    $hit = false;
                    foreach ($provNeedles as $n) if (str_contains($rdom, $n)) { $hit = true; break; }
                    if (!$hit) continue;
                }
                if ($action === 'received') {
                    if (!$ips) $totals['received']++;
                    continue; // reception is not tied to a sending IP
                }
                $ip = $this->ipOf((string)($r['egress_source'] ?? ''), $map, $r);
                if ($ips && !isset($want[$ip])) continue;

                $resp = $r['response'] ?? [];
                $report = trim(($resp['code'] ?? '') . ' ' . ($resp['content'] ?? ''));
                $cat = Classifier::classify($action, $report, (string)($r['bounce_classification'] ?? ''), $type);

                $totals[$action]++;
                $byIp[$ip] ??= ['ip' => $ip, 'relayed' => 0, 'delayed' => 0, 'failed' => 0];
                $byIp[$ip][$action]++;
                if ($action !== 'relayed') {
                    $byCat[$cat] ??= ['failed' => 0, 'delayed' => 0];
                    $byCat[$cat][$action]++;
                }
                $rows[] = [
                    'ts' => $when->format('H:i:s'), 'ip' => $ip, 'from' => (string)($r['sender'] ?? ''),
                    'to' => $mask ? self::mask((string)$rcpt) : (string)$rcpt, 'action' => $action,
                    'category' => $cat, 'report' => mb_substr($report, 0, 300), 'tsn' => $when->getTimestamp(),
                ];
                if (count($rows) > $maxRows * 4) { // keep memory bounded: only the newest rows
                    usort($rows, fn($a, $b) => $b['tsn'] <=> $a['tsn']);
                    $rows = array_slice($rows, 0, $maxRows);
                }
            }
            pclose($p);
        }
        usort($rows, fn($a, $b) => $b['tsn'] <=> $a['tsn']);
        $rows = array_map(function ($x) { unset($x['tsn']); return $x; }, array_slice($rows, 0, $maxRows));
        $known = array_values($map);
        foreach ($ips as $ip) {  // selected IPs with no mail yet still get a row (unknown ones are reported instead)
            if (!$known || in_array($ip, $known, true)) $byIp[$ip] ??= ['ip' => $ip, 'relayed' => 0, 'delayed' => 0, 'failed' => 0];
        }
        if ($ips) $totals['received'] = null;
        return [
            'date' => $date, 'files' => count($files), 'scanned' => $scanned, 'ips' => $ips,
            'unknown_ips' => $known ? array_values(array_diff($ips, $known)) : [],
            'totals' => $totals, 'by_ip' => array_values($byIp), 'by_category' => $byCat,
            'category_text' => Classifier::TEXT, 'rows' => $rows, 'generated' => time(),
        ];
    }
}
