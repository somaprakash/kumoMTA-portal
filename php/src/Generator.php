<?php
/**
 * PHP port of kumoportal/generator.py.
 *
 * Validates the portal's server model (normalize) and renders the KumoMTA policy files
 * (render_all). Output must be BYTE-IDENTICAL to the Python version - this is checked by
 * php/tests/parity.py against shared fixtures. If you change one side, change the other.
 */
declare(strict_types=1);

namespace KumoPortal;

final class ConfigError extends \RuntimeException {}

final class Generator
{
    public const POLICY_DIR = '/opt/kumomta/etc/policy';
    public const DKIM_DIR = '/opt/kumomta/etc/dkim';
    public const POOL_TENANT_PREFIX = '__pool__';
    public const NO_RELAY = '0.0.0.0/32';
    public const HEADER = "# Managed by KumoPortal - manual edits will be overwritten on next deploy.\n";

    public const NAME_RE = '/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/';
    public const DOMAIN_RE = '/^(?=.{1,253}$)([A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9-]{2,63}$/';
    public const RATE_RE = '/^\d+\s*\/\s*(s|sec|second|m|min|minute|h|hr|hour|d|day)$/';
    public const DURATION_RE = '/^[0-9][0-9a-z ]{0,30}$/';
    public const HEADER_RE = '/^[A-Za-z0-9-]{1,64}$/';
    public const SMTP_USER_RE = '/^[A-Za-z0-9._@+-]{1,128}$/';
    public const PATH_RE = '/^\/[A-Za-z0-9._\/@+-]{1,250}$/';

    public const TLS_VALUES = ['Opportunistic', 'OpportunisticInsecure', 'Required', 'RequiredInsecure', 'Disabled'];
    public const SHAPING_KEYS = [
        'connection_limit' => 'int',
        'max_connection_rate' => 'rate',
        'max_deliveries_per_connection' => 'int',
        'max_message_rate' => 'rate',
        'idle_timeout' => 'duration',
        'enable_tls' => 'tls',
        'max_ready' => 'int',
        'consecutive_connection_failures_before_delay' => 'int',
        'connect_timeout' => 'duration',
    ];

    public static function defaultConfig(): array
    {
        return [
            'hostname' => '',
            'smtp_listen' => ['0.0.0.0:25'],
            'relay_hosts' => ['127.0.0.1'],
            'http_listen' => '127.0.0.1:8000',
            'http_trusted_hosts' => ['127.0.0.1', '::1'],
            'tsa_enabled' => true,
            'tenant_header' => 'X-Tenant',
            'remove_tenant_header' => true,
            'campaign_header' => 'X-Campaign',
            'default_pool' => '',
            'queue_defaults' => ['max_age' => '3 days', 'retry_interval' => '20 minutes', 'max_retry_interval' => '8 hours'],
            'dkim_headers' => ['From', 'To', 'Subject', 'Date', 'MIME-Version', 'Content-Type', 'Sender'],
            'sources' => [],
            'pools' => [],
            'tenants' => [],
            'dkim' => [],
            'listener_domains' => [],
            'shaping' => [
                ['domain' => 'default', 'source' => '', 'settings' => [
                    'connection_limit' => 10, 'max_deliveries_per_connection' => 100,
                    'max_message_rate' => '100/s', 'idle_timeout' => '60s', 'enable_tls' => 'Opportunistic']],
            ],
            'smtp_auth' => ['enabled' => false, 'listen' => ['0.0.0.0:587'], 'tls_certificate' => '', 'tls_private_key' => ''],
            'smtp_users' => [],
            'log_retention_days' => 3,
            'custom_init_lua' => '',
        ];
    }

    // ------------------------------------------------------------- Python semantics helpers
    /** Python truthiness ("0" is true in Python, false in PHP). */
    public static function t($v): bool
    {
        if ($v === null || $v === false || $v === '' || $v === 0 || $v === 0.0 || $v === []) {
            return false;
        }
        return true;
    }

    /** Python str() for scalars as used by the generator. */
    public static function s($v): string
    {
        if ($v === null) return 'None';
        if ($v === true) return 'True';
        if ($v === false) return 'False';
        if (is_float($v)) {
            $r = rtrim(rtrim(sprintf('%.15g', $v), '0'), '.');
            return str_contains($r, '.') || str_contains($r, 'e') ? $r : $r . '.0';
        }
        if (is_array($v)) return json_encode($v);
        return (string)$v;
    }

    /** Python int(): int, bool, float (truncates) or a decimal string; otherwise throws. */
    public static function pyInt($v): int
    {
        if (is_int($v)) return $v;
        if (is_bool($v)) return $v ? 1 : 0;
        if (is_float($v)) return (int)$v;
        if (is_string($v) && preg_match('/^\s*[+-]?\d+(_\d+)*\s*$/', $v)) return (int)str_replace('_', '', trim($v));
        throw new \InvalidArgumentException('not an int');
    }

    private static function get(array $a, string $k, $default = null)
    {
        return array_key_exists($k, $a) ? $a[$k] : $default;
    }

    private static function m(string $re, $v): bool
    {
        return is_string($v) && preg_match($re, $v) === 1;
    }

    public static function isIp($v): bool
    {
        return is_string($v) && filter_var($v, FILTER_VALIDATE_IP) !== false;
    }

    public static function isListen($v): bool
    {
        if (!is_string($v) || !str_contains($v, ':')) return false;
        $i = strrpos($v, ':');
        $host = trim(substr($v, 0, $i), '[]');
        $port = substr($v, $i + 1);
        return ctype_digit($port) && (int)$port > 0 && (int)$port < 65536
            && (self::isIp($host) || self::m(self::DOMAIN_RE, $host) || $host === 'localhost');
    }

    public static function isCidr($v): bool
    {
        if (!is_string($v)) return false;
        if (!str_contains($v, '/')) return self::isIp($v);
        [$ip, $len] = explode('/', $v, 2);
        if (!self::isIp($ip) || !ctype_digit($len)) return false;
        $max = str_contains($ip, ':') ? 128 : 32;
        return (int)$len <= $max;
    }

    private static function stripList($list): array
    {
        $out = [];
        foreach ((array)$list as $s) {
            $x = trim(self::s($s));
            if ($x !== '') $out[] = $x;
        }
        return $out;
    }

    // ------------------------------------------------------------- normalize
    public static function normalize(?array $cfg): array
    {
        $out = self::defaultConfig();
        foreach ($cfg ?? [] as $k => $v) {
            if (array_key_exists($k, $out)) $out[$k] = $v;
        }
        $errs = [];
        $err = function (string $m) use (&$errs) { $errs[] = $m; };

        if (self::t($out['hostname']) && !self::m(self::DOMAIN_RE, $out['hostname'])) {
            $err("hostname '" . self::s($out['hostname']) . "' is not a valid FQDN");
        }
        $out['smtp_listen'] = self::stripList($out['smtp_listen']);
        foreach ($out['smtp_listen'] as $s) {
            if (!self::isListen($s)) $err("SMTP listener '$s' must look like 0.0.0.0:25");
        }
        if (!self::isListen($out['http_listen'])) {
            $err("HTTP listener '" . self::s($out['http_listen']) . "' must look like 127.0.0.1:8000");
        }
        foreach (['relay_hosts', 'http_trusted_hosts'] as $key) {
            $out[$key] = self::stripList($out[$key]);
            foreach ($out[$key] as $h) {
                if (!self::isCidr($h)) $err("$key: '$h' is not an IP or CIDR");
            }
        }
        foreach (['tenant_header', 'campaign_header'] as $key) {
            if (self::t($out[$key]) && !self::m(self::HEADER_RE, $out[$key])) {
                $err("$key '" . self::s($out[$key]) . "' is not a valid header name");
            }
        }
        $out['dkim_headers'] = self::stripList($out['dkim_headers']);
        foreach ($out['dkim_headers'] as $h) {
            if (!self::m(self::HEADER_RE, $h)) $err("DKIM header '$h' is invalid");
        }
        foreach ($out['queue_defaults'] as $k => $v) {
            if ($v === '' || $v === null) {
                unset($out['queue_defaults'][$k]);
            } elseif (!in_array($k, ['max_age', 'retry_interval', 'max_retry_interval'], true) || !self::m(self::DURATION_RE, self::s($v))) {
                $err("queue default $k='" . self::s($v) . "' is invalid (use e.g. '20 minutes')");
            }
        }

        // Sources (IPs)
        $names = [];
        foreach ($out['sources'] as &$s) {
            $s += ['enabled' => true, 'note' => ''];
            if (!array_key_exists('ehlo_mode', $s)) $s['ehlo_mode'] = self::t(self::get($s, 'ehlo_domain')) ? 'manual' : 'auto';
            if (!in_array($s['ehlo_mode'], ['auto', 'manual'], true)) {
                $err("source '" . self::s(self::get($s, 'name')) . "': EHLO mode must be auto or manual");
            }
            $s['ptr'] = mb_substr(rtrim(self::s(self::t(self::get($s, 'ptr')) ? $s['ptr'] : ''), '.'), 0, 253);
            $s['fcrdns'] = self::t(self::get($s, 'fcrdns'));
            $s['rdns_checked'] = (float)(self::t(self::get($s, 'rdns_checked')) ? $s['rdns_checked'] : 0);
            $n = self::get($s, 'name', '');
            if (!self::m(self::NAME_RE, $n)) $err("source name '" . self::s($n) . "' is invalid (letters, digits, . _ -)");
            if (in_array($n, $names, true)) $err("duplicate source name '" . self::s($n) . "'");
            $names[] = $n;
            if (!self::isIp(self::get($s, 'source_address', ''))) {
                $err("source '" . self::s($n) . "': '" . self::s(self::get($s, 'source_address')) . "' is not an IP address");
            }
            if (self::t(self::get($s, 'ehlo_domain')) && !self::m(self::DOMAIN_RE, $s['ehlo_domain'])) {
                $err("source '" . self::s($n) . "': EHLO domain '" . self::s($s['ehlo_domain']) . "' is invalid");
            }
        }
        unset($s);
        $enabled = [];
        foreach ($out['sources'] as $s) if (self::t(self::get($s, 'enabled'))) $enabled[] = $s['name'];

        // Pools
        $pnames = [];
        foreach ($out['pools'] as &$p) {
            $n = self::get($p, 'name', '');
            if (!self::m(self::NAME_RE, $n)) $err("pool name '" . self::s($n) . "' is invalid");
            if (in_array($n, $pnames, true)) $err("duplicate pool name '" . self::s($n) . "'");
            $pnames[] = $n;
            $p['members'] = array_values(array_filter(self::get($p, 'members', []) ?? [], fn($m) => self::t(self::get($m, 'source'))));
            foreach ($p['members'] as &$m) {
                if (!in_array($m['source'], $names, true)) $err("pool '" . self::s($n) . "' references unknown source '" . self::s($m['source']) . "'");
                try {
                    $w = self::get($m, 'weight');
                    $m['weight'] = self::pyInt(self::t($w) ? $w : 1);
                    if ($m['weight'] < 1) throw new \InvalidArgumentException();
                } catch (\InvalidArgumentException $e) {
                    $err("pool '" . self::s($n) . "': weight for '" . self::s($m['source']) . "' must be a positive integer");
                }
            }
            unset($m);
            $live = array_filter($p['members'], fn($m) => in_array($m['source'], $enabled, true));
            if (!$live) $err("pool '" . self::s($n) . "' has no enabled sources");
        }
        unset($p);
        if (self::t($out['default_pool']) && !in_array($out['default_pool'], $pnames, true)) {
            $err("default pool '" . self::s($out['default_pool']) . "' does not exist");
        }

        // Tenants were removed in 1.4
        $out['tenants'] = [];

        // DKIM
        $seen = [];
        foreach ($out['dkim'] as &$d) {
            $d += ['algo' => 'sha256', 'public_key' => ''];
            if (!self::m(self::DOMAIN_RE, self::get($d, 'domain', ''))) $err("DKIM domain '" . self::s(self::get($d, 'domain')) . "' is invalid");
            if (!self::m(self::NAME_RE, self::get($d, 'selector', ''))) $err("DKIM selector '" . self::s(self::get($d, 'selector')) . "' is invalid");
            if (!in_array($d['algo'], ['sha256', 'ed25519'], true)) $err('DKIM algo for ' . self::s(self::get($d, 'domain')) . ' must be sha256 or ed25519');
            if (in_array(self::get($d, 'domain'), $seen, true)) $err("duplicate DKIM domain '" . self::s(self::get($d, 'domain')) . "'");
            $seen[] = self::get($d, 'domain');
        }
        unset($d);

        // Listener domains
        foreach ($out['listener_domains'] as &$ld) {
            if (!self::m(self::DOMAIN_RE, self::get($ld, 'domain', ''))) $err("listener domain '" . self::s(self::get($ld, 'domain')) . "' is invalid");
            foreach (['relay_to', 'log_oob', 'log_arf'] as $k) $ld[$k] = self::t(self::get($ld, $k));
        }
        unset($ld);

        // Shaping
        $keys = [];
        $tlsSorted = self::TLS_VALUES;
        sort($tlsSorted, SORT_STRING);
        foreach ($out['shaping'] as &$r) {
            $dom = self::get($r, 'domain', '');
            $src = self::get($r, 'source', '');
            if (!self::t($src)) $src = '';
            if ($dom !== 'default' && !self::m(self::DOMAIN_RE, $dom)) $err("shaping domain '" . self::s($dom) . "' is invalid");
            if (self::t($src) && !in_array($src, $names, true)) $err("shaping rule for " . self::s($dom) . " references unknown source '" . self::s($src) . "'");
            $key = self::s($dom) . "\0" . self::s($src);
            if (isset($keys[$key])) $err('duplicate shaping rule for ' . self::s($dom) . (self::t($src) ? ' / ' . self::s($src) : ''));
            $keys[$key] = true;
            $clean = [];
            foreach ((self::get($r, 'settings') ?: []) as $k => $v) {
                if ($v === '' || $v === null) continue;
                $kind = self::SHAPING_KEYS[$k] ?? null;
                if ($kind === null) {
                    $err('shaping ' . self::s($dom) . ": unknown option '$k'");
                } elseif ($kind === 'int') {
                    try { $clean[$k] = self::pyInt($v); }
                    catch (\InvalidArgumentException $e) { $err('shaping ' . self::s($dom) . ": $k must be a number"); }
                } elseif ($kind === 'rate' && !self::m(self::RATE_RE, self::s($v))) {
                    $err('shaping ' . self::s($dom) . ": $k='" . self::s($v) . "' must look like 100/s, 500/h");
                } elseif ($kind === 'duration' && !self::m(self::DURATION_RE, self::s($v))) {
                    $err('shaping ' . self::s($dom) . ": $k='" . self::s($v) . "' must look like 60s or 5 minutes");
                } elseif ($kind === 'tls' && !in_array($v, self::TLS_VALUES, true)) {
                    $err('shaping ' . self::s($dom) . ': enable_tls must be one of ' . implode(', ', $tlsSorted));
                } elseif (!array_key_exists($k, $clean)) {
                    $clean[$k] = $kind === 'rate' ? str_replace(' ', '', self::s($v)) : $v;
                }
            }
            $r['settings'] = $clean;
            $r['source'] = $src;
        }
        unset($r);

        // SMTP AUTH listener + users
        $sa = array_merge(self::defaultConfig()['smtp_auth'], self::t(self::get($out, 'smtp_auth')) ? $out['smtp_auth'] : []);
        $sa['enabled'] = self::t(self::get($sa, 'enabled'));
        if (is_string($sa['listen'])) $sa['listen'] = [$sa['listen']];
        $sa['listen'] = self::stripList($sa['listen']);
        foreach ($sa['listen'] as $x) {
            if (!self::isListen($x)) $err("SMTP AUTH listener '$x' must look like 0.0.0.0:587");
            if (in_array($x, $out['smtp_listen'], true)) $err("SMTP AUTH listener '$x' is also a relay listener - use a different port (e.g. 587)");
        }
        if ($sa['enabled'] && !$sa['listen']) $err('SMTP AUTH is enabled but has no listen address');
        foreach (['tls_certificate', 'tls_private_key'] as $k) {
            $sa[$k] = trim(self::s(self::t(self::get($sa, $k)) ? $sa[$k] : ''));
            if ($sa[$k] !== '' && !self::m(self::PATH_RE, $sa[$k])) $err("$k must be an absolute file path on the server");
        }
        if (($sa['tls_certificate'] !== '') !== ($sa['tls_private_key'] !== '')) {
            $err('Set both the TLS certificate and private key paths, or neither');
        }
        $out['smtp_auth'] = $sa;
        $all = [];
        foreach ($out['smtp_listen'] as $a) $all[] = ['SMTP listen', $a];
        if ($sa['enabled']) foreach ($sa['listen'] as $a) $all[] = ['SMTP AUTH listen', $a];
        $byPort = [];
        foreach ($all as [$label, $a]) {
            $i = strrpos($a, ':');   // Python rpartition: no ':' -> host '', port = whole string
            $port = $i === false ? $a : substr($a, $i + 1);
            $host = $i === false ? '' : trim(substr($a, 0, $i), '[]');
            $byPort[$port][] = [$label, $host, $a];
        }
        foreach ($byPort as $port => $items) {
            if (count($items) < 2) continue;
            $hosts = array_map(fn($x) => $x[1], $items);
            $wild = array_values(array_map(fn($x) => $x[2], array_filter($items, fn($x) => in_array($x[1], ['0.0.0.0', '::', ''], true))));
            if ($wild) {
                $others = array_values(array_map(fn($x) => $x[2], array_filter($items, fn($x) => !in_array($x[2], $wild, true))));
                $list = $others ? implode(', ', $others) : $wild[1];
                $err("port $port: {$wild[0]} already listens on ALL IPs, so $list cannot also use port $port. "
                    . "Keep only {$wild[0]}, or replace it with the specific IPs you want.");
            } elseif (count(array_unique($hosts)) !== count($hosts)) {
                $err("port $port: the same address is listed twice (" . implode(', ', array_map(fn($x) => $x[2], $items)) . ')');
            }
        }
        $unames = [];
        foreach ($out['smtp_users'] as &$u) {
            $n = trim(self::s(self::t(self::get($u, 'username')) ? $u['username'] : ''));
            $u['username'] = $n;
            unset($u['orig_username']);
            if (!self::m(self::SMTP_USER_RE, $n)) $err("SMTP username '$n' is invalid (letters, digits, . _ @ + -)");
            if (in_array($n, $unames, true)) $err("duplicate SMTP user '$n'");
            $unames[] = $n;
            $pw = self::get($u, 'password', '');
            $pw = self::t($pw) ? self::s($pw) : '';
            unset($u['password']);
            if ($pw !== '') {
                if (mb_strlen($pw) < 8) $err("SMTP user '$n': password must be at least 8 characters");
                else [$u['salt'], $u['hash']] = self::hashSmtpPassword($pw);
            }
            if (!self::t(self::get($u, 'hash')) || !self::t(self::get($u, 'salt'))) $err("SMTP user '$n': set a password");
            if (!in_array(self::get($u, 'pool'), $pnames, true)) $err("SMTP user '$n': choose an existing pool");
            $u['allow_override'] = self::t(self::get($u, 'allow_override', true));
            $u['enabled'] = self::t(self::get($u, 'enabled', true));
            $u['note'] = mb_substr(self::s(self::t(self::get($u, 'note')) ? $u['note'] : ''), 0, 200);
            unset($u['has_password'], $u['pw_stored']);
        }
        unset($u);
        if ($errs) throw new ConfigError(implode("\n", $errs));
        return $out;
    }

    /** Salted SHA-256, verified in Lua with kumo.digest.sha256(salt .. password).hex */
    public static function hashSmtpPassword(string $password, ?string $salt = null): array
    {
        $salt = $salt ?? bin2hex(random_bytes(12));
        return [$salt, hash('sha256', $salt . $password)];
    }

    /** Browser view: password hashes replaced by flags. */
    public static function publicConfig(array $cfg): array
    {
        foreach ($cfg['smtp_users'] ?? [] as $i => $u) {
            $u['has_password'] = self::t($u['hash'] ?? null);
            $u['pw_stored'] = self::t($u['pw_enc'] ?? null);
            unset($u['hash'], $u['pw_enc'], $u['salt']);
            $cfg['smtp_users'][$i] = $u;
        }
        return $cfg;
    }

    /** Keep existing hashes / encrypted passwords for users whose password was not changed. */
    public static function mergeSecrets(array $incoming, ?array $stored): array
    {
        $old = [];
        foreach (($stored['smtp_users'] ?? []) as $u) $old[$u['username'] ?? ''] = $u;
        foreach (($incoming['smtp_users'] ?? []) as $i => $u) {
            unset($u['pw_enc']);
            if (!self::t($u['password'] ?? null)) {
                $src = $old[self::t($u['orig_username'] ?? null) ? $u['orig_username'] : ($u['username'] ?? '')] ?? null;
                if ($src && self::t($src['hash'] ?? null)) {
                    $u['salt'] = $src['salt'];
                    $u['hash'] = $src['hash'];
                    if (self::t($src['pw_enc'] ?? null)) $u['pw_enc'] = $src['pw_enc'];
                }
            }
            $incoming['smtp_users'][$i] = $u;
        }
        return $incoming;
    }

    // ------------------------------------------------------------- rendering helpers
    public static function tstr($v): string
    {
        return json_encode(self::s($v), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    }

    public static function tval($v): string
    {
        if (is_bool($v)) return $v ? 'true' : 'false';
        if (is_int($v)) return (string)$v;
        if (is_array($v) && array_is_list($v)) return '[' . implode(', ', array_map([self::class, 'tval'], $v)) . ']';
        return self::tstr($v);
    }

    public static function lstr($v): string
    {
        $s = str_replace(['\\', '"', "\n", "\r"], ['\\\\', '\\"', '\\n', '\\r'], self::s($v));
        return '"' . $s . '"';
    }

    public static function llist(array $items): string
    {
        return '{ ' . implode(', ', array_map([self::class, 'lstr'], $items)) . ' }';
    }

    private static function finish(array $lines): string
    {
        return rtrim(implode("\n", $lines)) . "\n";
    }

    public static function dkimKeyPath(string $domain, string $selector): string
    {
        return self::DKIM_DIR . "/$domain/$selector.key";
    }

    // ------------------------------------------------------------- renderers
    public static function renderSources(array $c): string
    {
        $lines = [self::HEADER];
        foreach ($c['sources'] as $s) {
            if (!self::t($s['enabled'] ?? null)) continue;
            if (self::t($s['note'] ?? null)) $lines[] = str_replace("\n", ' ', '# ' . mb_substr(self::s($s['note']), 0, 200));
            $lines[] = '[source.' . self::tstr($s['name']) . ']';
            $lines[] = 'source_address = ' . self::tstr($s['source_address']);
            if (self::t($s['ehlo_domain'] ?? null)) $lines[] = 'ehlo_domain = ' . self::tstr($s['ehlo_domain']);
            $lines[] = '';
        }
        $enabled = [];
        foreach ($c['sources'] as $s) if (self::t($s['enabled'] ?? null)) $enabled[] = $s['name'];
        foreach ($c['pools'] as $p) {
            $lines[] = '[pool.' . self::tstr($p['name']) . ']';
            foreach ($p['members'] as $m) {
                if (!in_array($m['source'], $enabled, true)) continue;
                $lines[] = '[pool.' . self::tstr($p['name']) . '.' . self::tstr($m['source']) . ']';
                if (self::pyInt($m['weight'] ?? 1) !== 1) $lines[] = 'weight = ' . self::pyInt($m['weight']);
            }
            $lines[] = '';
        }
        return self::finish($lines);
    }

    public static function renderQueues(array $c): string
    {
        $lines = [self::HEADER];
        if (self::t($c['tenant_header'])) {
            $lines[] = 'tenant_header = ' . self::tstr($c['tenant_header']);
            $lines[] = 'remove_tenant_header = ' . self::tval(self::t($c['remove_tenant_header']));
        }
        if (self::t($c['campaign_header'])) {
            $lines[] = 'campaign_header = ' . self::tstr($c['campaign_header']);
            $lines[] = 'remove_campaign_header = true';
        }
        $lines[] = '';
        $lines[] = '[queue.default]';
        if (self::t($c['default_pool'])) $lines[] = 'egress_pool = ' . self::tstr($c['default_pool']);
        foreach ($c['queue_defaults'] as $k => $v) $lines[] = "$k = " . self::tstr($v);
        $lines[] = '';
        if ($c['pools']) {
            $lines[] = '# One internal tenant per pool (routes SMTP users, the pool header and per-IP tests)';
            foreach ($c['pools'] as $p) {
                $lines[] = '[tenant.' . self::tstr(self::POOL_TENANT_PREFIX . $p['name']) . ']';
                $lines[] = 'egress_pool = ' . self::tstr($p['name']);
                $lines[] = '';
            }
        }
        return self::finish($lines);
    }

    public static function renderDkim(array $c): string
    {
        $lines = [self::HEADER, '[base]', 'headers = ' . self::tval($c['dkim_headers']), ''];
        foreach ($c['dkim'] as $d) {
            $lines[] = '[domain.' . self::tstr($d['domain']) . ']';
            $lines[] = 'selector = ' . self::tstr($d['selector']);
            $lines[] = 'algo = ' . self::tstr($d['algo']);
            $lines[] = 'filename = ' . self::tstr(self::dkimKeyPath($d['domain'], $d['selector']));
            $lines[] = '';
        }
        return self::finish($lines);
    }

    public static function renderListenerDomains(array $c): string
    {
        $lines = [self::HEADER];
        foreach ($c['listener_domains'] as $ld) {
            $lines[] = '[' . self::tstr($ld['domain']) . ']';
            foreach (['relay_to', 'log_oob', 'log_arf'] as $k) $lines[] = "$k = " . self::tval($ld[$k]);
            $lines[] = '';
        }
        $users = [];
        foreach ($c['smtp_users'] ?? [] as $u) if (self::t($u['enabled'] ?? null)) $users[] = $u['username'];
        if (self::t($c['smtp_auth']['enabled'] ?? null) && $users && trim(self::s($c['custom_init_lua'] ?? '')) === '') {
            $lines[] = '# SMTP AUTH users (KumoPortal > SMTP Users) may relay to any domain';
            $lines[] = '["*"]';
            $lines[] = 'relay_from_authz = ' . self::tval($users);
            $lines[] = '';
        }
        return self::finish($lines);
    }

    public static function renderShaping(array $c): string
    {
        $lines = [self::HEADER];
        $rules = $c['shaping'];
        usort($rules, function ($a, $b) {
            $ka = [$a['domain'] !== 'default' ? 1 : 0, $a['domain'], $a['source']];
            $kb = [$b['domain'] !== 'default' ? 1 : 0, $b['domain'], $b['source']];
            return $ka[0] <=> $kb[0] ?: (strcmp($ka[1], $kb[1]) ?: strcmp($ka[2], $kb[2]));
        });
        foreach ($rules as $r) {
            $lines[] = self::t($r['source'])
                ? '[' . self::tstr($r['domain']) . '.sources.' . self::tstr($r['source']) . ']'
                : '[' . self::tstr($r['domain']) . ']';
            foreach ($r['settings'] as $k => $v) $lines[] = "$k = " . self::tval($v);
            $lines[] = '';
        }
        return self::finish($lines);
    }

    private static function listener(string $addr, array $c, array $relayHosts): string
    {
        $sa = $c['smtp_auth'];
        $lines = ['  kumo.start_esmtp_listener {', '    listen = ' . self::lstr($addr) . ','];
        if (self::t($c['hostname'])) $lines[] = '    hostname = ' . self::lstr($c['hostname']) . ',';
        $lines[] = '    relay_hosts = ' . self::llist($relayHosts ?: [self::NO_RELAY]) . ',';
        if (self::t($sa['tls_certificate'])) {
            $lines[] = '    tls_certificate = ' . self::lstr($sa['tls_certificate']) . ',';
            $lines[] = '    tls_private_key = ' . self::lstr($sa['tls_private_key']) . ',';
        }
        $lines[] = '  }';
        return implode("\n", $lines) . "\n";
    }

    private static function routingBlock(array $c, bool $authOn): string
    {
        $header = self::t($c['tenant_header']) ? $c['tenant_header'] : 'X-Tenant';
        $routes = array_map(fn($p) => '  [' . self::lstr($p['name']) . '] = ' . self::lstr(self::POOL_TENANT_PREFIX . $p['name']) . ',', $c['pools']);
        $users = $authOn ? array_values(array_filter($c['smtp_users'], fn($u) => self::t($u['enabled']))) : [];
        $rows = array_map(fn($u) => '  [' . self::lstr($u['username']) . '] = { salt = ' . self::lstr($u['salt']) . ', hash = ' . self::lstr($u['hash']) . ', '
            . 'tenant = ' . self::lstr(self::POOL_TENANT_PREFIX . $u['pool']) . ', allow_override = ' . ($u['allow_override'] ? 'true' : 'false') . ' },', $users);
        if ($authOn) {
            $rowsTxt = implode("\n", $rows);
            $auth = <<<LUA

-- SMTP AUTH users (managed in KumoPortal > SMTP Users). Passwords are salted SHA-256.
local SMTP_USERS = {
$rowsTxt
}

kumo.on('smtp_server_auth_plain', function(authz, authc, password, conn_meta)
  local u = SMTP_USERS[authc]
  if not u or password == '' or authz ~= authc then
    return false
  end
  return kumo.digest.sha256(u.salt .. password).hex == u.hash
end)

LUA;
        } else {
            $auth = "\nlocal SMTP_USERS = {}\n";
        }
        $routesTxt = implode("\n", $routes);
        $hdr = self::lstr($header);
        $headerS = self::s($header);
        return $auth . <<<LUA

-- Pool names that may be requested with the "$headerS" header
local POOL_ROUTES = {
$routesTxt
}

-- Pick the pool for a message
local function route_message(msg)
  local hdr = msg:get_first_named_header_value($hdr)
  queue_helper:apply(msg)
  local wanted = hdr and POOL_ROUTES[hdr]
  local user = SMTP_USERS[msg:get_meta('authn_id') or '']
  if user then
    if user.allow_override and wanted then
      msg:set_meta('tenant', wanted)
    else
      msg:set_meta('tenant', user.tenant)
    end
  elseif wanted then
    msg:set_meta('tenant', wanted)
  end
end

LUA;
    }

    public static function renderInitLua(array $c, ?string $policyDir = null): string
    {
        if (trim(self::s($c['custom_init_lua'] ?? '')) !== '') return rtrim($c['custom_init_lua']) . "\n";
        $P = $policyDir ?? self::POLICY_DIR;
        $sa = $c['smtp_auth'];
        $authOn = $sa['enabled'] && (bool)array_filter($c['smtp_users'], fn($u) => self::t($u['enabled']));
        $listeners = '';
        foreach ($c['smtp_listen'] as $a) $listeners .= self::listener($a, $c, $c['relay_hosts']);
        if ($authOn) foreach ($sa['listen'] as $a) $listeners .= self::listener($a, $c, []);
        $tsa = self::t($c['tsa_enabled']);
        $shaper = "local shaper = shaping:setup_with_automation {\n"
            . ($tsa ? "  publish = { 'http://127.0.0.1:8008' },\n  subscribe = { 'http://127.0.0.1:8008' },\n" : '')
            . '  extra_files = { ' . self::lstr($P . '/shaping.toml') . " },\n}\n";
        $route = self::routingBlock($c, $authOn);
        $tsaLabel = $tsa ? ' (with TSA automation)' : '';
        $publish = $tsa ? "  shaper.setup_publish()\n" : '';
        $src = self::lstr($P . '/sources.toml');
        $dk = self::lstr($P . '/dkim_data.toml');
        $qu = self::lstr($P . '/queues.toml');
        $ld = self::lstr($P . '/listener_domains.toml');
        $http = self::lstr($c['http_listen']);
        $trusted = self::llist($c['http_trusted_hosts'] ?: ['127.0.0.1']);
        return <<<LUA
-- Managed by KumoPortal - manual edits will be overwritten on next deploy.
-- To take over this file, paste your own policy into "Custom init.lua" in the portal.
local kumo = require 'kumo'
local shaping = require 'policy-extras.shaping'
local queue_module = require 'policy-extras.queue'
local listener_domains = require 'policy-extras.listener_domains'
local sources = require 'policy-extras.sources'
local dkim_sign = require 'policy-extras.dkim_sign'

-- Sending IPs (egress sources) and pools
sources:setup { $src }

-- DKIM signing
local dkim_signer = dkim_sign:setup { $dk }

-- Traffic shaping$tsaLabel
$shaper
-- Pools per message, queue defaults
local queue_helper = queue_module:setup { $qu }
$route
kumo.on('init', function()
  kumo.define_spool { name = 'data', path = '/var/spool/kumomta/data', kind = 'RocksDB' }
  kumo.define_spool { name = 'meta', path = '/var/spool/kumomta/meta', kind = 'RocksDB' }

  kumo.configure_local_logs {
    log_dir = '/var/log/kumomta',
    max_segment_duration = '1 minute',
  }

  kumo.configure_bounce_classifier {
    files = { '/opt/kumomta/share/bounce_classifier/iana.toml' },
  }

  kumo.start_http_listener {
    listen = $http,
    trusted_hosts = $trusted,
  }

{$listeners}{$publish}end)

kumo.on('get_listener_domain', listener_domains:setup { $ld })

kumo.on('get_egress_path_config', shaper.get_egress_path_config)

kumo.on('smtp_server_message_received', function(msg)
  route_message(msg)
  dkim_signer(msg)
end)

kumo.on('http_message_generated', function(msg)
  route_message(msg)
  dkim_signer(msg)
end)

LUA;
    }

    /** @return array<string,string> absolute path => content (cfg must be normalized) */
    public static function renderAll(array $cfg): array
    {
        $P = self::POLICY_DIR;
        return [
            "$P/init.lua" => self::renderInitLua($cfg),
            "$P/sources.toml" => self::renderSources($cfg),
            "$P/queues.toml" => self::renderQueues($cfg),
            "$P/dkim_data.toml" => self::renderDkim($cfg),
            "$P/listener_domains.toml" => self::renderListenerDomains($cfg),
            "$P/shaping.toml" => self::renderShaping($cfg),
        ];
    }
}
