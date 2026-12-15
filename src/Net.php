<?php
declare(strict_types=1);

namespace KumoPortal;

/** DNS helpers (run on the portal host): PTR / forward-confirmed rDNS, SPF / DKIM / DMARC. */
final class Net
{
    private static function aRecords(string $host): array
    {
        $out = [];
        foreach (@dns_get_record($host, DNS_A | DNS_AAAA) ?: [] as $r) $out[] = $r['ip'] ?? $r['ipv6'] ?? '';
        return array_filter($out);
    }

    public static function rdns(string $ip, string $ehlo = ''): array
    {
        $ptr = @gethostbyaddr($ip);
        $ptr = ($ptr && $ptr !== $ip) ? rtrim($ptr, '.') : '';
        return ['ptr' => $ptr, 'fcrdns' => $ptr !== '' && in_array($ip, self::aRecords($ptr), true),
            'ehlo_resolves' => $ehlo !== '' && in_array($ip, self::aRecords($ehlo), true), 'checked' => microtime(true)];
    }

    public static function txt(string $name): ?array
    {
        $r = @dns_get_record($name, DNS_TXT);
        if ($r === false) return null;
        return array_map(fn($x) => $x['txt'] ?? implode('', $x['entries'] ?? []), $r);
    }

    private static function inNet(string $ip, string $cidr): bool
    {
        [$net, $len] = array_pad(explode('/', $cidr, 2), 2, null);
        $a = @inet_pton($ip); $b = @inet_pton($net);
        if ($a === false || $b === false || strlen($a) !== strlen($b)) return false;
        $len = $len === null ? strlen($a) * 8 : (int)$len;
        $bytes = intdiv($len, 8); $bits = $len % 8;
        if (substr($a, 0, $bytes) !== substr($b, 0, $bytes)) return false;
        if ($bits === 0) return true;
        $mask = chr((0xff << (8 - $bits)) & 0xff);
        return (($a[$bytes] & $mask) === ($b[$bytes] & $mask));
    }

    public static function dnsCheck(string $dom, array $cfg): array
    {
        $ips = array_values(array_map(fn($x) => $x['source_address'], array_filter($cfg['sources'] ?? [], fn($x) => $x['enabled'] ?? true)));
        $txt = self::txt($dom);
        if ($txt === null) throw new HttpError(502, 'DNS lookup failed on the portal host');
        $spf = array_values(array_filter($txt, fn($t) => stripos($t, 'v=spf1') === 0));
        $nets = [];
        if ($spf) foreach (preg_split('/\s+/', $spf[0]) as $tok) { $tok = ltrim($tok, '+'); if (preg_match('/^ip[46]:(.+)$/', $tok, $m)) $nets[] = $m[1]; }
        $cover = [];
        foreach ($ips as $ip) { $cover[$ip] = false; foreach ($nets as $n) if (self::inNet($ip, $n)) $cover[$ip] = true; }
        $out = ['domain' => $dom,
            'spf' => ['record' => $spf[0] ?? '', 'ok' => count($spf) === 1, 'ips' => (object)$cover, 'note' => count($spf) > 1 ? 'multiple SPF records' : ''],
            'dkim' => new \stdClass(), 'dmarc' => new \stdClass()];
        foreach ($cfg['dkim'] ?? [] as $d) {
            if (($d['domain'] ?? '') !== $dom) continue;
            $name = "{$d['selector']}._domainkey.$dom";
            $rec = implode(' ', self::txt($name) ?? []);
            $has = preg_match('/p=([A-Za-z0-9+\/=]+)/', str_replace(' ', '', $rec), $m);
            $out['dkim'] = ['name' => $name, 'record' => mb_substr($rec, 0, 120) . (mb_strlen($rec) > 120 ? '…' : ''),
                'published' => (bool)$has, 'matches' => $has && !empty($d['public_key']) && $m[1] === $d['public_key']];
        }
        $dm = array_values(array_filter(self::txt("_dmarc.$dom") ?? [], fn($t) => stripos($t, 'v=DMARC1') === 0));
        $out['dmarc'] = ['record' => $dm[0] ?? '', 'ok' => (bool)$dm];
        return $out;
    }
}
