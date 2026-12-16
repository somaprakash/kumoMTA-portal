<?php
require_once __DIR__ . '/LogReader.php';

/**
 * Live server status for the page header:
 *  - traffic in / out for the last 1, 10 and 60 minutes (messages + data), from the delivery logs
 *  - per-minute in / out for the last hour (small chart)
 *  - queues right now: SITE / SOURCE / PROTO / D T C Q, and the scheduled queue per domain,
 *    from KumoMTA's local HTTP API (/metrics and /api/admin/ready-q-states/v1)
 */
final class Status
{
    private const OUT = ['Delivery' => 'delivered', 'TransientFailure' => 'deferred', 'Bounce' => 'failed', 'AdminBounce' => 'failed', 'Expiration' => 'failed'];

    public function __construct(private array $cfg) {}

    public function build(array $ips): array
    {
        $reader = new LogReader($this->cfg);
        $map = $reader->sourceMap();
        $out = ['generated' => time(), 'traffic' => null, 'traffic_error' => null, 'queues' => null, 'queues_error' => null];
        try { $out['traffic'] = $this->traffic($ips, $map); } catch (Throwable $e) { $out['traffic_error'] = $e->getMessage(); }
        try { $out['queues'] = $this->queues($ips, $map); } catch (Throwable $e) { $out['queues_error'] = $e->getMessage(); }
        return $out;
    }

    // ------------------------------------------------------------------ traffic from the logs (last hour)
    private function traffic(array $ips, array $map): array
    {
        $dir = rtrim($this->cfg['log_dir'], '/');
        if (!is_dir($dir) || !is_readable($dir)) throw new RuntimeException("Cannot read $dir");
        $now = time();
        $from = $now - 3600;
        $files = [];
        foreach ([gmdate('Ymd', $now - 86400), gmdate('Ymd', $now)] as $d) {
            foreach (glob("$dir/$d-*") ?: [] as $f) if (@filemtime($f) >= $from - 120) $files[] = $f;
        }
        sort($files);
        $want = array_flip($ips);
        $win = [1 => 60, 10 => 600, 60 => 3600];
        $blank = ['in' => 0, 'in_bytes' => 0, 'rejected' => 0, 'delivered' => 0, 'deferred' => 0, 'failed' => 0, 'out_bytes' => 0];
        $t = array_fill_keys(array_keys($win), $blank);
        $series = array_fill(0, 60, ['in' => 0, 'out' => 0, 'in_bytes' => 0, 'out_bytes' => 0]);
        $zstd = $this->cfg['zstdcat'] ?? 'zstdcat';
        foreach ($files as $f) {
            $p = popen(escapeshellcmd($zstd) . ' -q ' . escapeshellarg($f) . ' 2>/dev/null', 'r');
            if (!$p) continue;
            while (($line = fgets($p)) !== false) {
                $r = json_decode($line, true);
                if (!is_array($r)) continue;
                $ts = $r['timestamp'] ?? null;
                $ts = is_numeric($ts) ? (int)$ts : (is_string($ts) ? (int)strtotime($ts) : 0);
                if ($ts < $from || $ts > $now + 5) continue;
                $type = (string)($r['type'] ?? '');
                $where = ($r['site'] ?? '') . ' ' . ($r['queue'] ?? '');
                if (str_contains($where, 'tsa.kumomta') || strtolower((string)($r['delivery_protocol'] ?? '')) === 'lua') continue;
                $size = (int)($r['size'] ?? 0);
                $age = $now - $ts;
                $min = min(59, intdiv(max(0, $age), 60));
                if ($type === 'Reception' || $type === 'Rejection') {
                    if ($ips) continue;                        // inbound is not tied to a sending IP
                    foreach ($win as $k => $sec) if ($age < $sec) {
                        if ($type === 'Reception') { $t[$k]['in']++; $t[$k]['in_bytes'] += $size; } else $t[$k]['rejected']++;
                    }
                    if ($type === 'Reception') { $series[59 - $min]['in']++; $series[59 - $min]['in_bytes'] += $size; }
                    continue;
                }
                $kind = self::OUT[$type] ?? null;
                if (!$kind) continue;
                if ($ips) {
                    $src = (string)($r['egress_source'] ?? '');
                    $ip = $map[$src] ?? (preg_match('/^ip-(\d+)-(\d+)-(\d+)-(\d+)$/', $src, $m) ? "$m[1].$m[2].$m[3].$m[4]" : $src);
                    if (!isset($want[$ip])) continue;
                }
                foreach ($win as $k => $sec) if ($age < $sec) {
                    $t[$k][$kind]++;
                    if ($kind === 'delivered') $t[$k]['out_bytes'] += $size;
                }
                if ($kind === 'delivered') { $series[59 - $min]['out']++; $series[59 - $min]['out_bytes'] += $size; }
            }
            pclose($p);
        }
        return ['windows' => $t, 'per_minute' => $series, 'inbound_counted' => !$ips];
    }

    // ------------------------------------------------------------------ queues from KumoMTA's HTTP API
    private function http(string $path): string
    {
        $base = rtrim((string)($this->cfg['kumo_http'] ?? 'http://127.0.0.1:8000'), '/');
        $ctx = stream_context_create(['http' => ['timeout' => 4, 'ignore_errors' => true, 'header' => "Accept: */*\r\n"]]);
        $body = @file_get_contents($base . $path, false, $ctx);
        $code = 0;
        foreach ($http_response_header ?? [] as $hdr) if (preg_match('#^HTTP/\S+\s+(\d{3})#', $hdr, $m)) $code = (int)$m[1];
        if ($body === false || $code === 0) {
            throw new RuntimeException("Cannot reach KumoMTA at $base (is kumod running? Rocky/Alma: setsebool -P httpd_can_network_connect 1)");
        }
        if ($code !== 200) throw new RuntimeException("KumoMTA $base$path answered HTTP $code");
        return $body;
    }

    /** "name{a="x",b="y"} 12" lines -> [[name, labels, value], ...] */
    private static function parseMetrics(string $text): array
    {
        $out = [];
        foreach (explode("\n", $text) as $line) {
            if ($line === '' || $line[0] === '#') continue;
            if (!preg_match('/^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})?\s+(\S+)/', $line, $m)) continue;
            $labels = [];
            if (($m[3] ?? '') !== '') {
                preg_match_all('/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\\\]|\\\\.)*)"/', $m[3], $lm, PREG_SET_ORDER);
                foreach ($lm as $l) $labels[$l[1]] = stripcslashes($l[2]);
            }
            $out[] = [$m[1], $labels, (float)$m[4]];
        }
        return $out;
    }

    /** "smtp_client:ip-1->(alt1|alt2)?.gmail-smtp-in.l.google.com@smtp_client" -> [source, site, proto] */
    private static function splitReady(string $name): ?array
    {
        $name = preg_replace('/^(smtp_client|lua|http|maildir|deferred_smtp_inject)[^:>]*:/', '', $name);
        if (!str_contains($name, '->')) return null;
        [$src, $site] = explode('->', $name, 2);
        $proto = 'smtp';
        if (preg_match('/^(.*)@([a-z_]+)$/', $site, $m)) { $site = $m[1]; $proto = str_replace('_client', '', $m[2]); }
        return [$src === '' ? 'unspecified' : $src, $site, strtoupper($proto)];
    }

    private function queues(array $ips, array $map): array
    {
        $metrics = self::parseMetrics($this->http('/metrics'));
        $states = [];
        try {
            $j = json_decode($this->http('/api/admin/ready-q-states/v1'), true);
            foreach ((array)($j['states_by_ready_queue'] ?? []) as $q => $s) $states[$q] = $s;
        } catch (Throwable $e) { /* older KumoMTA: no states endpoint */ }

        $ipOf = fn(string $src) => $map[$src] ?? (preg_match('/^ip-(\d+)-(\d+)-(\d+)-(\d+)$/', $src, $m) ? "$m[1].$m[2].$m[3].$m[4]" : $src);
        $want = array_flip($ips);
        $ready = []; $sched = []; $connIn = 0; $connOut = 0; $readyTotal = 0; $schedTotal = 0;
        $col = ['total_messages_delivered' => 'd', 'total_messages_transfail' => 't', 'total_messages_fail' => 'f', 'connection_count' => 'c', 'ready_count' => 'q'];
        foreach ($metrics as [$name, $labels, $value]) {
            $svc = (string)($labels['service'] ?? '');
            if ($name === 'connection_count' && str_starts_with($svc, 'esmtp_listener')) { $connIn += $value; continue; }
            if ($name === 'scheduled_count' && isset($labels['queue'])) {
                $q = $labels['queue'];
                // campaign:tenant@domain!routing_domain
                $dom = $q; $tenant = ''; $camp = '';
                if (str_contains($dom, '!')) $dom = substr($dom, strrpos($dom, '!') + 1);
                elseif (str_contains($dom, '@')) $dom = substr($dom, strrpos($dom, '@') + 1);
                $left = str_contains($q, '@') ? substr($q, 0, strrpos($q, '@')) : '';
                if (str_contains($left, ':')) [$camp, $tenant] = explode(':', $left, 2); else $tenant = $left;
                $sched[$dom] ??= ['domain' => $dom, 'count' => 0, 'tenants' => []];
                $sched[$dom]['count'] += $value;
                if ($tenant !== '' && $value > 0) $sched[$dom]['tenants'][$tenant] = true;
                $schedTotal += $value;
                continue;
            }
            if (!str_contains($svc, '->')) $svc = (string)($labels['queue'] ?? '');
            if (!isset($col[$name]) || !str_contains($svc, '->')) continue;
            $parts = self::splitReady($svc);
            if (!$parts) continue;
            [$src, $site, $proto] = $parts;
            $ip = $ipOf($src);
            if ($ips && !isset($want[$ip])) continue;
            $key = "$src->$site@$proto";
            $ready[$key] ??= ['site' => $site, 'source' => $ip, 'source_name' => $src, 'proto' => $proto, 'd' => 0, 't' => 0, 'f' => 0, 'c' => 0, 'q' => 0, 'state' => ''];
            $ready[$key][$col[$name]] += $value;
            if ($name === 'connection_count') $connOut += $value;
            if ($name === 'ready_count') $readyTotal += $value;
        }
        foreach ($states as $q => $s) {
            $parts = self::splitReady((string)$q);
            if (!$parts) continue;
            $key = "{$parts[0]}->{$parts[1]}@{$parts[2]}";
            if (isset($ready[$key])) $ready[$key]['state'] = trim((string)($s['context'] ?? ''));
        }
        $ready = array_values($ready);
        usort($ready, fn($a, $b) => [$b['q'], $b['c'], $b['d']] <=> [$a['q'], $a['c'], $a['d']]);
        $sched = array_values(array_map(function ($x) { $x['tenants'] = array_keys($x['tenants']); return $x; }, $sched));
        usort($sched, fn($a, $b) => $b['count'] <=> $a['count']);
        return [
            'ready' => array_slice($ready, 0, 300), 'scheduled' => array_slice(array_values(array_filter($sched, fn($x) => $x['count'] > 0)), 0, 300),
            'totals' => ['connections_in' => $connIn, 'connections_out' => $connOut, 'ready' => $readyTotal, 'scheduled' => $schedTotal],
            'filtered_by_ip' => (bool)$ips,
        ];
    }
}
