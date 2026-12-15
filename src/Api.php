<?php
declare(strict_types=1);

namespace KumoPortal;

/** JSON API - same URLs and JSON shapes as before, so the browser UI works unchanged. */
final class Api
{
    public const VERSION = '2.0.0';
    private const EMAIL_RE = '/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/';
    private const HOST_RE = '/^[A-Za-z0-9.:_-]{1,253}$/';
    private const USER_RE = '/^[a-z_][a-z0-9_.-]{0,31}$/';
    private const DEV_RE = '/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,14}$/';
    private const PROVIDERS = [
        'yahoo' => ['yahoo.', 'ymail.', 'rocketmail.'], 'gmail' => ['gmail.com', 'googlemail.com'],
        'outlook' => ['hotmail.', 'outlook.', 'live.', 'msn.'], 'aol' => ['aol.com'], 'comcast' => ['comcast.net'],
    ];

    public Store $store;
    public Jobs $jobs;
    public SecretBox $box;
    private array $routes = [];
    // request state
    private array $body = [];
    public array $query = [];
    public ?string $token = null;
    public ?string $setCookie = null;

    public function __construct(public string $dataDir)
    {
        if (!is_dir($dataDir)) @mkdir($dataDir, 0700, true);
        $this->store = new Store("$dataDir/portal.db");
        $this->box = new SecretBox($dataDir);
        $this->jobs = new Jobs($this->store, $dataDir, fn(array $f, int $c, string $o) => $this->finalize($f, $c, $o));
        $this->register();
    }

    // ------------------------------------------------------------------ dispatch
    public function handle(string $method, string $path, string $rawBody, array $query, ?string $token, array $headers): array
    {
        $this->query = $query;
        $this->token = $token;
        $this->setCookie = null;
        try {
            if ($method !== 'GET' && ($headers['x-requested-with'] ?? '') !== 'kumoportal') throw new HttpError(403, 'Missing CSRF header');
            $this->body = [];
            if ($rawBody !== '') {
                $b = json_decode($rawBody, true);
                if (!is_array($b)) throw new HttpError(400, 'Invalid JSON');
                $this->body = $b;
            }
            $user = $this->store->sessionUser($token);
            foreach ($this->routes as [$m, $rx, $role, $fn]) {
                if ($m === $method && preg_match($rx, $path, $mm)) {
                    if ($role !== null) {
                        if (!$user) throw new HttpError(401, 'Login required');
                        if ($role === 'admin' && $user['role'] !== 'admin') throw new HttpError(403, 'Admin role required');
                    }
                    return [200, $fn($user, ...array_slice($mm, 1))];
                }
            }
            throw new HttpError(404, 'Not found');
        } catch (HttpError $e) {
            return [$e->status, ['error' => $e->getMessage()]];
        } catch (\Throwable $e) {
            error_log('kumoportal: ' . $e);
            return [500, ['error' => 'Internal error - see the web server error log']];
        }
    }

    private function r(string $method, string $pattern, ?string $role, callable $fn): void
    {
        $this->routes[] = [$method, '#^' . $pattern . '$#', $role, $fn];
    }

    private function b(string $k, $default = null) { return $this->body[$k] ?? $default; }

    private function server($sid): array
    {
        $s = $this->store->getServer((int)$sid);
        if (!$s) throw new HttpError(404, 'Server not found');
        return $s;
    }

    private static function normalize(array $cfg): array
    {
        try { return Generator::normalize($cfg); } catch (ConfigError $e) { throw new HttpError(400, $e->getMessage()); }
    }

    private static function withDefaults(array $cfg): array
    {
        return array_merge(Generator::defaultConfig(), $cfg);
    }

    // ------------------------------------------------------------------ routes
    private function register(): void
    {
        $S = '/api/servers/(\d+)';

        // auth ------------------------------------------------------------------
        $this->r('GET', '/api/me', null, fn($u) => ['user' => $u, 'version' => self::VERSION]);

        $this->r('POST', '/api/login', null, function () {
            $ip = $_SERVER['REMOTE_ADDR'] ?? '';
            $this->store->x('DELETE FROM login_failures WHERE ts < ?', [microtime(true) - 900]);
            if ((int)$this->store->one('SELECT COUNT(*) n FROM login_failures WHERE ip=?', [$ip])['n'] >= 10) {
                throw new HttpError(429, 'Too many failed logins. Try again in 15 minutes.');
            }
            $u = $this->store->one('SELECT * FROM users WHERE username=?', [(string)$this->b('username', '')]);
            if (!$u || !Store::verifyPassword((string)$this->b('password', ''), $u['pw_hash'])) {
                $this->store->x('INSERT INTO login_failures(ip,ts) VALUES(?,?)', [$ip, microtime(true)]);
                throw new HttpError(401, 'Invalid username or password');
            }
            $this->store->x('DELETE FROM login_failures WHERE ip=?', [$ip]);
            $this->setCookie = $this->store->createSession((int)$u['id']);
            $this->store->audit($u['username'], 'login', $ip);
            return ['user' => ['id' => (int)$u['id'], 'username' => $u['username'], 'role' => $u['role']]];
        });

        $this->r('POST', '/api/logout', null, function () {
            $this->store->x('DELETE FROM sessions WHERE token=?', [$this->token ?? '']);
            $this->setCookie = '';
            return ['ok' => true];
        });

        $this->r('POST', '/api/password', 'viewer', function ($user) {
            $u = $this->store->one('SELECT * FROM users WHERE id=?', [$user['id']]);
            if (!Store::verifyPassword((string)$this->b('current', ''), $u['pw_hash'])) throw new HttpError(400, 'Current password is wrong');
            if (strlen((string)$this->b('new', '')) < 10) throw new HttpError(400, 'New password must be at least 10 characters');
            $this->store->x('UPDATE users SET pw_hash=? WHERE id=?', [Store::hashPassword($this->b('new')), $user['id']]);
            $this->store->x('DELETE FROM sessions WHERE user_id=? AND token<>?', [$user['id'], $this->token]);
            $this->store->audit($user['username'], 'password.change');
            return ['ok' => true];
        });

        // portal users ------------------------------------------------------------
        $this->r('GET', '/api/users', 'admin', fn() => $this->store->q('SELECT id, username, role, created FROM users ORDER BY username'));
        $this->r('POST', '/api/users', 'admin', function ($user) {
            $n = (string)$this->b('username', ''); $role = $this->b('role'); $pw = (string)$this->b('password', '');
            if (!preg_match(self::USER_RE, $n)) throw new HttpError(400, 'Username: lowercase letters, digits, . _ -');
            if (!in_array($role, ['admin', 'viewer'], true)) throw new HttpError(400, 'Role must be admin or viewer');
            if (strlen($pw) < 10) throw new HttpError(400, 'Password must be at least 10 characters');
            if ($this->store->one('SELECT id FROM users WHERE username=?', [$n])) throw new HttpError(400, 'User already exists');
            $this->store->x('INSERT INTO users(username,pw_hash,role,created) VALUES(?,?,?,?)', [$n, Store::hashPassword($pw), $role, microtime(true)]);
            $this->store->audit($user['username'], 'user.add', $n);
            return ['ok' => true];
        });
        $this->r('DELETE', '/api/users/(\d+)', 'admin', function ($user, $uid) {
            if ((int)$uid === $user['id']) throw new HttpError(400, 'You cannot delete yourself');
            $this->store->x('DELETE FROM users WHERE id=?', [(int)$uid]);
            $this->store->x('DELETE FROM sessions WHERE user_id=?', [(int)$uid]);
            $this->store->audit($user['username'], 'user.delete', $uid);
            return ['ok' => true];
        });
        $this->r('GET', '/api/portal/sshkey', 'viewer', function () {
            $pub = "{$this->dataDir}/ssh/id_ed25519.pub";
            return ['path' => is_file($pub) ? substr($pub, 0, -4) : null,
                'public_key' => is_file($pub) ? trim((string)file_get_contents($pub)) : 'not created yet - run install.sh (ssh-keygen)'];
        });
        $this->r('GET', '/api/audit', 'admin', fn() => $this->store->q('SELECT * FROM audit ORDER BY id DESC LIMIT 300'));

        // servers -----------------------------------------------------------------
        $this->r('GET', '/api/servers', 'viewer', fn() => $this->store->listServers());
        $this->r('POST', '/api/servers', 'admin', function ($user) {
            $b = $this->serverFields($this->body);
            if ($this->store->one('SELECT id FROM servers WHERE name=?', [$b['name']])) throw new HttpError(400, 'A server with this name already exists');
            $sid = $this->store->x('INSERT INTO servers(name,mode,host,port,username,key_path,use_sudo,config,created) VALUES(?,?,?,?,?,?,?,?,?)',
                [$b['name'], $b['mode'], $b['host'], $b['port'], $b['username'], $b['key_path'], (int)$b['use_sudo'], json_encode(Generator::defaultConfig()), microtime(true)]);
            $this->store->audit($user['username'], 'server.add', $b);
            return $this->store->getServer($sid);
        });
        $this->r('GET', $S, 'viewer', fn($u, $sid) => $this->server($sid));
        $this->r('PUT', $S, 'admin', function ($user, $sid) {
            $this->server($sid);
            $b = $this->serverFields($this->body);
            $this->store->x('UPDATE servers SET name=?,mode=?,host=?,port=?,username=?,key_path=?,use_sudo=? WHERE id=?',
                [$b['name'], $b['mode'], $b['host'], $b['port'], $b['username'], $b['key_path'], (int)$b['use_sudo'], (int)$sid]);
            $this->store->audit($user['username'], 'server.update', $b);
            return $this->store->getServer((int)$sid);
        });
        $this->r('DELETE', $S, 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $this->store->x('DELETE FROM servers WHERE id=?', [(int)$sid]);
            $this->store->x('DELETE FROM versions WHERE server_id=?', [(int)$sid]);
            $this->store->audit($user['username'], 'server.delete', $s['name']);
            return ['ok' => true];
        });
        $this->r('POST', "$S/test", 'viewer', function ($u, $sid) {
            $s = $this->server($sid);
            [$code, $out] = $this->jobs->run($s, Scripts::probe(), 30);
            $info = [];
            foreach (explode("\n", $out) as $l) if (str_contains($l, '=')) { [$k, $v] = explode('=', $l, 2); $info[$k] = $v; }
            $st = ['ok' => $code === 0, 'info' => (object)$info, 'error' => $code === 0 ? '' : substr($out, -1500)];
            $this->store->x('UPDATE servers SET last_status=?, last_check=? WHERE id=?', [json_encode($st), microtime(true), (int)$sid]);
            return $st;
        });
        $this->r('GET', "$S/ips", 'viewer', function ($u, $sid) {
            [$code, $out] = $this->jobs->run($this->server($sid), Scripts::discoverIps(), 30);
            if ($code !== 0) throw new HttpError(502, "Could not list IPs:\n" . substr($out, -1500));
            $ips = [];
            foreach (explode("\n", $out) as $l) {
                $p = preg_split('/\s+/', trim($l));
                if (count($p) >= 4 && $p[0] === 'ip') $ips[] = ['iface' => $p[1], 'address' => $p[2], 'prefix' => $p[3]];
            }
            return ['ips' => $ips];
        });
        $this->r('POST', "$S/rdns", 'viewer', function ($u, $sid) {
            $this->server($sid);
            $out = [];
            foreach (array_slice((array)$this->b('items', []), 0, 512) as $i) {
                $ip = (string)($i['ip'] ?? '');
                if (Generator::isIp($ip)) $out[$ip] = Net::rdns($ip, (string)($i['ehlo'] ?? ''));
            }
            return (object)$out;
        });
        $this->r('POST', "$S/ptr", 'viewer', function ($u, $sid) {
            $out = [];
            foreach ($this->server($sid)['config']['sources'] ?? [] as $src) {
                $r = Net::rdns((string)$src['source_address'], (string)($src['ehlo_domain'] ?? ''));
                $out[$src['name']] = ['ptr' => $r['ptr'], 'fcrdns' => $r['fcrdns'], 'ehlo_resolves' => $r['ehlo_resolves']];
            }
            return (object)$out;
        });
        $this->r('POST', "$S/dns-check", 'viewer', function ($u, $sid) {
            $s = $this->server($sid);
            $dom = strtolower(trim((string)$this->b('domain', '')));
            if (!preg_match(Generator::DOMAIN_RE, $dom)) throw new HttpError(400, 'Invalid domain');
            return Net::dnsCheck($dom, $s['config']);
        });

        // logs / monitor -------------------------------------------------------------
        $this->r('GET', "$S/maillog", 'viewer', function ($u, $sid) {
            $s = $this->server($sid);
            $date = $this->query['date'] ?? '' ?: date('Y-m-d');
            if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $date)) throw new HttpError(400, 'Invalid date');
            $limit = max(10, min((int)($this->query['limit'] ?? 500) ?: 500, 5000));
            return $this->maillog($s, $date, mb_substr((string)($this->query['find'] ?? ''), 0, 100),
                self::PROVIDERS[$this->query['provider'] ?? ''] ?? [], $limit, $this->tz());
        });
        $this->r('GET', "$S/public-link", 'admin', function ($u, $sid) {
            $this->server($sid);
            return $this->store->one('SELECT token, created, created_by FROM public_links WHERE server_id=?', [(int)$sid]) ?? ['token' => null];
        });
        $this->r('POST', "$S/public-link", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $a = trim((string)$this->b('action', ''));
            if (!in_array($a, ['enable', 'regenerate', 'disable'], true)) throw new HttpError(400, 'action must be enable, regenerate or disable');
            $row = $this->store->one('SELECT token FROM public_links WHERE server_id=?', [(int)$sid]);
            if ($a === 'disable') $this->store->x('DELETE FROM public_links WHERE server_id=?', [(int)$sid]);
            elseif ($a === 'regenerate' || !$row) {
                $this->store->x('INSERT OR REPLACE INTO public_links (server_id, token, created, created_by) VALUES (?,?,?,?)', [(int)$sid, token(24), microtime(true), $user['username']]);
            }
            $this->store->audit($user['username'], "public_link.$a", ['server' => $s['name']]);
            return $this->store->one('SELECT token, created, created_by FROM public_links WHERE server_id=?', [(int)$sid]) ?? ['token' => null];
        });
        $this->r('GET', '/api/public/live', null, fn() => $this->publicLive());
        $this->r('GET', "$S/monitor", 'viewer', function ($u, $sid) {
            $s = $this->server($sid);
            [, $out] = $this->jobs->run($s, Scripts::monitor($s['config']), 60);
            preg_match_all('/=====(\w+)\n(.*?)(?=\n=====|\z)/s', $out, $m, PREG_SET_ORDER);
            $parts = [];
            foreach ($m as $x) $parts[$x[1]] = $x[2];
            $js = function ($k) use ($parts) { $v = json_decode(trim($parts[$k] ?? '[]') ?: '[]', true); return is_array($v) && array_is_list($v) ? $v : []; };
            return ['status' => $parts['STATUS'] ?? substr($out, -3000), 'topq' => $parts['TOPQ'] ?? '', 'suspended' => $js('SUSPENDED'), 'bounces' => $js('BOUNCES')];
        });
        $this->r('POST', "$S/queue-action", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $a = $this->b('action'); $kind = $this->b('kind') ?: 'domain'; $t = trim((string)$this->b('target', ''));
            if (!in_array($a, ['pause', 'resume', 'delete', 'delete_all', 'restart', 'cancel_bounce'], true)) throw new HttpError(400, 'Unknown action');
            if (!in_array($kind, ['domain', 'tenant', 'campaign'], true)) throw new HttpError(400, 'Target type must be domain, tenant or campaign');
            $all = in_array($t, ['', '*', '*/*', 'all'], true);
            if (!$all && !preg_match('/^[A-Za-z0-9._@:-]{1,253}$/', $t)) throw new HttpError(400, 'Invalid queue target');
            if ($a === 'cancel_bounce' && !preg_match('/^[A-Za-z0-9-]{8,64}$/', $t)) throw new HttpError(400, 'Invalid bounce rule id');
            if ($a === 'delete' && $all) throw new HttpError(400, 'Enter a domain to delete, or use ALL QUEUE DELETE');
            [$code, $out] = $this->jobs->run($s, Scripts::queueAction($s['config'], $a, $kind, $t), 60);
            $this->store->audit($user['username'], "queue.$a", ['server' => $s['name'], 'kind' => $kind, 'target' => $t]);
            return ['ok' => $code === 0, 'output' => trim($out)];
        });

        // config / deploy ------------------------------------------------------------
        $this->r('GET', "$S/config", 'viewer', fn($u, $sid) => Generator::publicConfig(self::withDefaults($this->server($sid)['config'])));
        $this->r('PUT', "$S/config", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $in = Generator::mergeSecrets($this->body, $s['config']);
            foreach ($in['smtp_users'] ?? [] as $i => $u) if (Generator::t($u['password'] ?? null)) $in['smtp_users'][$i]['pw_enc'] = $this->box->encrypt((string)$u['password']);
            $cfg = self::normalize($in);
            $this->store->saveConfig((int)$sid, $cfg);
            $this->store->audit($user['username'], 'config.save', ['server' => (int)$sid]);
            return Generator::publicConfig($cfg);
        });
        $this->r('POST', "$S/preview", 'viewer', function ($u, $sid) {
            $s = $this->server($sid);
            $cfg = self::normalize($this->body ? Generator::mergeSecrets($this->body, $s['config']) : $s['config']);
            $files = Generator::renderAll($cfg);
            $last = $this->store->one("SELECT files FROM versions WHERE server_id=? AND status='applied' ORDER BY id DESC LIMIT 1", [(int)$sid]);
            $prev = $last ? (json_decode($last['files'], true) ?: []) : [];
            $out = [];
            foreach ($files as $path => $content) {
                $out[] = ['path' => $path, 'content' => $content, 'diff' => Diff::unified($prev[$path] ?? '', $content), 'changed' => ($prev[$path] ?? null) !== $content];
            }
            return ['files' => $out, 'has_deployed' => (bool)$last];
        });
        $this->r('POST', "$S/deploy", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $raw = $s['config'];
            $tls = self::fixTls($raw);
            if ($tls !== '') $this->store->saveConfig($s['id'], $raw);   // paths now point at the copy kumod can read
            try { $cfg = Generator::normalize($raw); } catch (ConfigError $e) { throw new HttpError(400, "Saved config is invalid:\n" . $e->getMessage()); }
            [$listens, $ips] = self::listens($cfg);
            $pre = Scripts::notes(self::relayNotes($cfg)) . "\n" . $tls;
            return $this->deployFiles($s, Generator::renderAll($cfg), $this->body, $user, (string)$this->b('note', ''), $listens, $ips, $pre);
        });
        $this->r('GET', "$S/versions", 'viewer', fn($u, $sid) => $this->store->q('SELECT id, note, status, job_id, created, created_by FROM versions WHERE server_id=? ORDER BY id DESC LIMIT 50', [(int)$sid]));
        $this->r('GET', "$S/versions/(\d+)", 'viewer', function ($u, $sid, $vid) {
            $v = $this->store->one('SELECT * FROM versions WHERE id=? AND server_id=?', [(int)$vid, (int)$sid]);
            if (!$v) throw new HttpError(404, 'Version not found');
            $v['files'] = json_decode($v['files'], true);
            return $v;
        });
        $this->r('POST', "$S/versions/(\d+)/rollback", 'admin', function ($user, $sid, $vid) {
            $s = $this->server($sid);
            $v = $this->store->one('SELECT * FROM versions WHERE id=? AND server_id=?', [(int)$vid, (int)$sid]);
            if (!$v) throw new HttpError(404, 'Version not found');
            return $this->deployFiles($s, json_decode($v['files'], true), ['validate' => true, 'restart' => 'always'], $user, "rollback to v$vid", [], []);
        });

        // operations -------------------------------------------------------------------
        $this->r('POST', "$S/install", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $jid = $this->jobs->submit($s, 'install', 'Install KumoMTA', Scripts::install((bool)$this->b('enable_tsa', true), (bool)$this->b('stop_postfix', true)), $user['username'], 1800);
            $this->store->audit($user['username'], 'install', ['server' => $s['name'], 'job' => $jid]);
            return ['job_id' => $jid];
        });
        $this->r('GET', "$S/actions", 'viewer', function ($u, $sid) {
            $out = [];
            foreach (Scripts::actions($this->server($sid)['config']) as $k => [$t, $c]) $out[] = ['id' => $k, 'title' => $t, 'command' => $c];
            return $out;
        });
        $this->r('POST', "$S/actions/([a-z_]+)", 'viewer', function ($user, $sid, $name) {
            $s = $this->server($sid);
            $acts = Scripts::actions($s['config']);
            if (!isset($acts[$name])) throw new HttpError(404, 'Unknown action');
            if (in_array($name, ['start', 'stop', 'restart', 'restart_tsa'], true) && $user['role'] !== 'admin') throw new HttpError(403, 'Admin role required');
            $jid = $this->jobs->submit($s, 'action', $acts[$name][0], $acts[$name][1], $user['username'], 300);
            $this->store->audit($user['username'], "action.$name", ['server' => $s['name'], 'job' => $jid]);
            return ['job_id' => $jid];
        });
        $this->r('POST', "$S/exec", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $cmd = trim((string)$this->b('command', ''));
            if ($cmd === '') throw new HttpError(400, 'Command is empty');
            if (strlen($cmd) > 20000) throw new HttpError(400, 'Command too long');
            $jid = $this->jobs->submit($s, 'exec', mb_substr(strtok($cmd, "\n"), 0, 120), $cmd, $user['username'], 900);
            $this->store->audit($user['username'], 'exec', ['server' => $s['name'], 'job' => $jid, 'command' => mb_substr($cmd, 0, 1000)]);
            return ['job_id' => $jid];
        });
        $this->r('POST', "$S/dkim/generate", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $dom = (string)$this->b('domain', ''); $sel = (string)$this->b('selector', '');
            $algo = (string)$this->b('algo', 'sha256'); $bits = (int)($this->b('bits') ?: 2048);
            if (!preg_match(Generator::DOMAIN_RE, $dom) || !preg_match(Generator::NAME_RE, $sel)) throw new HttpError(400, 'Invalid domain or selector');
            if (!in_array($algo, ['sha256', 'ed25519'], true) || !in_array($bits, [1024, 2048, 4096], true)) throw new HttpError(400, 'Invalid algorithm or key size');
            $jid = $this->jobs->submit($s, 'dkim', "DKIM key $sel._domainkey.$dom", Scripts::dkimGenerate($dom, $sel, $algo, $bits, (bool)$this->b('overwrite')),
                $user['username'], 120, ['type' => 'dkim', 'sid' => (int)$sid, 'domain' => $dom, 'selector' => $sel, 'algo' => $algo, 'bits' => $bits]);
            $this->store->audit($user['username'], 'dkim.generate', ['server' => $s['name'], 'domain' => $dom]);
            return ['job_id' => $jid];
        });
        $this->r('POST', "$S/dkim/import", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $dom = strtolower(trim((string)$this->b('domain', ''))); $sel = trim((string)$this->b('selector', ''));
            $pem = trim((string)$this->b('private_key', ''));
            if (!preg_match(Generator::DOMAIN_RE, $dom) || !preg_match(Generator::NAME_RE, $sel)) throw new HttpError(400, 'Invalid domain or selector');
            if (!preg_match('/-----BEGIN [A-Z ]*PRIVATE KEY-----/', $pem) || strlen($pem) > 16000) throw new HttpError(400, 'Paste the PRIVATE key in PEM format (-----BEGIN ... PRIVATE KEY-----)');
            if (str_contains($pem, 'ENCRYPTED')) throw new HttpError(400, 'This key is password-protected. Decrypt it first: openssl pkey -in old.key -out new.key');
            $jid = $this->jobs->submit($s, 'dkim', "Import DKIM key $sel._domainkey.$dom", Scripts::dkimImport($dom, $sel, $pem, (bool)$this->b('overwrite')),
                $user['username'], 60, ['type' => 'dkim', 'sid' => (int)$sid, 'domain' => $dom, 'selector' => $sel, 'imported' => true], '(redacted: contains a DKIM private key)');
            $this->store->audit($user['username'], 'dkim.import', ['server' => $s['name'], 'domain' => $dom, 'selector' => $sel]);
            return ['job_id' => $jid];
        });
        $this->r('POST', "$S/test-send", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $from = (string)$this->b('from', ''); $to = (string)$this->b('to', '');
            if (!preg_match(self::EMAIL_RE, $from) || !preg_match(self::EMAIL_RE, $to)) throw new HttpError(400, 'Enter valid from/to email addresses');
            $tenant = (string)$this->b('tenant', ''); $pool = (string)$this->b('pool', '');
            if ($tenant !== '' && !preg_match(Generator::NAME_RE, $tenant)) throw new HttpError(400, 'Invalid tenant');
            $cfg = self::withDefaults($s['config']);
            $label = $tenant ? "tenant $tenant" : '';
            if ($pool !== '') {
                $p = null;
                foreach ($cfg['pools'] as $x) if ($x['name'] === $pool) $p = $x;
                if (!$p) throw new HttpError(400, 'Unknown pool');
                $tenant = Generator::POOL_TENANT_PREFIX . $pool;
                $ips = array_column($cfg['sources'], 'source_address', 'name');
                $label = "pool $pool (" . implode(', ', array_map(fn($m) => $ips[$m['source']] ?? $m['source'], $p['members'] ?? [])) . ')';
            }
            $jid = $this->jobs->submit($s, 'test', "Test send to $to", Scripts::testSend((string)$cfg['http_listen'], $from, $to, $tenant, $cfg['tenant_header'] ?: 'X-Tenant', $label), $user['username'], 60);
            $this->store->audit($user['username'], 'test-send', ['server' => $s['name'], 'to' => $to]);
            return ['job_id' => $jid];
        });
        $this->r('POST', "$S/smtp-test", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $cfg = self::normalize($s['config']);
            if (!$cfg['smtp_auth']['listen']) throw new HttpError(400, 'No SMTP AUTH listener configured');
            $un = (string)$this->b('username', ''); $pw = (string)$this->b('password', '');
            if ($un !== '' && $pw === '') {
                $pw = (string)$this->box->decrypt($this->smtpUser($s, $un)['pw_enc'] ?? '');
                if ($pw === '') throw new HttpError(400, 'No stored password for this user - type it, or Reset the user to get a viewable password');
            }
            if ($un === '' || $pw === '') throw new HttpError(400, 'Enter the username and password to test');
            $to = (string)$this->b('to', ''); $from = (string)$this->b('from', '');
            if ($to !== '' && (!preg_match(self::EMAIL_RE, $to) || !preg_match(self::EMAIL_RE, $from))) throw new HttpError(400, "Enter valid from/to addresses (or leave 'to' empty to test login only)");
            $tenant = (string)$this->b('tenant', '');
            if ($tenant !== '' && !preg_match(Generator::NAME_RE, $tenant)) throw new HttpError(400, 'Invalid tenant/pool name');
            $i = strrpos($cfg['smtp_auth']['listen'][0], ':');
            $host = trim(substr($cfg['smtp_auth']['listen'][0], 0, $i), '[]'); $port = substr($cfg['smtp_auth']['listen'][0], $i + 1);
            if (in_array($host, ['', '0.0.0.0', '::'], true)) $host = '127.0.0.1';
            $jid = $this->jobs->submit($s, 'smtp-test', "SMTP AUTH test as $un", Scripts::smtpLoginTest($host, $port, $un, $pw, $from, $to, $tenant, $cfg['tenant_header'] ?: 'X-Tenant'),
                $user['username'], 60, [], '(redacted: contains SMTP password)');
            $this->store->audit($user['username'], 'smtp-test', ['server' => $s['name'], 'smtp_user' => $un, 'to' => $to]);
            return ['job_id' => $jid];
        });
        $this->r('POST', "$S/log-retention", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $d = $this->b('days', 3);
            if (!is_numeric($d) || (int)$d < 0 || (int)$d > 365) throw new HttpError(400, 'Days must be between 0 (off) and 365');
            $d = (int)$d;
            $cfg = $s['config']; $cfg['log_retention_days'] = $d;
            $this->store->saveConfig($s['id'], $cfg);
            $jid = $this->jobs->submit($s, 'logs', $d ? "Log cleanup: keep $d day(s)" : 'Log cleanup: off', Scripts::logRetention($d), $user['username'], 300);
            $this->store->audit($user['username'], 'log_retention', ['server' => $s['name'], 'days' => $d]);
            return ['job_id' => $jid];
        });
        $this->r('POST', "$S/force-restart", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            try { [$listens] = self::listens(Generator::normalize($s['config'])); } catch (ConfigError $e) { $listens = []; }
            $jid = $this->jobs->submit($s, 'force-restart', 'KUMO force restart', Scripts::forceRestart($listens), $user['username'], 300);
            $this->store->audit($user['username'], 'force_restart', ['server' => $s['name']]);
            return ['job_id' => $jid];
        });
        $this->r('POST', "$S/port-check", 'admin', fn($user, $sid) => $this->portCheck($user, $sid));
        $this->r('POST', "$S/config-check", 'viewer', function ($user, $sid) {
            $s = $this->server($sid);
            try { $cfg = Generator::normalize($s['config']); } catch (ConfigError $e) { throw new HttpError(400, "Saved config is invalid:\n" . $e->getMessage()); }
            $expected = array_map(fn($c) => hash('sha256', $c), Generator::renderAll($cfg));
            $extra = array_map(fn($d) => ["DKIM {$d['domain']}", Generator::dkimKeyPath($d['domain'], $d['selector'])], $cfg['dkim']);
            if ($cfg['smtp_auth']['tls_certificate'] !== '') {
                $extra[] = ['TLS certificate', $cfg['smtp_auth']['tls_certificate']];
                $extra[] = ['TLS key', $cfg['smtp_auth']['tls_private_key']];
            }
            [$listens, $ips] = self::listens($cfg);
            $notes = self::relayNotes($cfg);
            if (str_starts_with($cfg['smtp_auth']['tls_certificate'], '/etc/letsencrypt/')) $notes[] = 'WARNING: the TLS certificate is read from /etc/letsencrypt, which kumod cannot read. Click Deploy - the portal copies it to /opt/kumomta/etc/tls and switches the paths automatically.';
            return ['job_id' => $this->jobs->submit($s, 'config-check', 'Config check', Scripts::configCheck($expected, $listens, $ips, $extra, $notes), $user['username'], 120)];
        });

        // IP tunnel / detunnel ---------------------------------------------------------
        $this->r('GET', "$S/net", 'viewer', fn($u, $sid) => $this->netInfo($this->server($sid)));
        $this->r('POST', "$S/tunnel", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $action = $this->b('action');
            if (!in_array($action, ['tunnel', 'detunnel'], true)) throw new HttpError(400, 'action must be tunnel or detunnel');
            $dev = (string)$this->b('dev', '');
            if (!preg_match(self::DEV_RE, $dev)) throw new HttpError(400, 'Choose a network device (e.g. ens3, eth0)');
            $cidrs = self::parseIps((string)$this->b('ips', ''), (int)($this->b('prefix') ?: 0));
            $jid = $this->jobs->submit($s, 'tunnel', ($action === 'tunnel' ? 'Tunnel ' : 'Detunnel ') . count($cidrs) . " IP(s) on $dev",
                Scripts::tunnel($action, $dev, $cidrs), $user['username'], 120);
            $this->store->audit($user['username'], "ip.$action", ['server' => $s['name'], 'dev' => $dev, 'ips' => $cidrs]);
            return ['job_id' => $jid, 'ips' => $cidrs];
        });

        // firewall: open what the server needs, all at once -------------------------------
        $this->r('GET', "$S/firewall", 'viewer', function ($u, $sid) {
            $s = $this->server($sid);
            [$code, $out] = $this->jobs->run($s, Scripts::firewallStatus(), 30);
            if ($code !== 0) throw new HttpError(502, "Could not read the firewall:\n" . substr($out, -1500));
            $fw = ['name' => 'none', 'active' => false]; $ssh = '22';
            if (preg_match('/^FW (\S+) (\S+)$/m', $out, $m)) $fw = ['name' => $m[1], 'active' => $m[2] === 'active'];
            if (preg_match('/^SSHPORT (.+)$/m', $out, $m)) $ssh = trim($m[1]);
            $rules = preg_match('/=====RULES\n(.*?)\n=====LISTEN/s', $out, $m) ? $m[1] : '';
            $listen = preg_match('/=====LISTEN\n(.*)$/s', $out, $m) ? array_values(array_filter(explode("\n", trim($m[1])))) : [];
            return ['firewall' => $fw, 'ssh_ports' => $ssh, 'rules' => $rules, 'listening' => $listen, 'needed' => $this->neededPorts($s)];
        });
        $this->r('POST', "$S/firewall", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $ports = [];
            foreach (array_merge((array)$this->b('ports', []), preg_split('/[\s,;]+/', trim((string)$this->b('extra', '')))) as $p) {
                $p = strtolower(trim((string)$p));
                if ($p === '') continue;
                if (!preg_match('#^(\d{1,5})(?:/(tcp|udp))?$#', $p, $m) || (int)$m[1] < 1 || (int)$m[1] > 65535) throw new HttpError(400, "'$p' is not a port (examples: 25, 587/tcp, 53/udp)");
                $ports[$m[1] . '/' . ($m[2] ?? 'tcp')] = true;
            }
            $ports = array_keys($ports);
            $jid = $this->jobs->submit($s, 'firewall', 'Set up firewall (' . (implode(', ', $ports) ?: 'SSH only') . ')', Scripts::firewallSetup($ports), $user['username'], 300);
            $this->store->audit($user['username'], 'firewall.setup', ['server' => $s['name'], 'ports' => $ports]);
            return ['job_id' => $jid];
        });

        // ESP-style credentials --------------------------------------------------------
        $this->r('GET', "$S/smtp-users/([^/]+)/password", 'admin', function ($user, $sid, $un) {
            $s = $this->server($sid);
            $u = $this->smtpUser($s, $un);
            $pw = $this->box->decrypt($u['pw_enc'] ?? '');
            if ($pw === null) throw new HttpError(404, 'This password was created before passwords were stored. Click Reset to make a new one you can view.');
            $this->store->audit($user['username'], 'smtp_user.view_password', ['server' => $s['name'], 'smtp_user' => $u['username']]);
            return ['username' => $u['username'], 'password' => $pw];
        });
        $this->r('POST', "$S/smtp-users/([^/]+)/reset", 'admin', function ($user, $sid, $un) {
            $s = $this->server($sid);
            $cfg = $s['config'];
            $u = $this->smtpUser($s, $un);
            $pw = $this->setPassword($u);
            foreach ($cfg['smtp_users'] as $i => $x) if (($x['username'] ?? '') === $u['username']) $cfg['smtp_users'][$i] = $u;
            $this->store->saveConfig($s['id'], $cfg);
            $this->store->audit($user['username'], 'smtp_user.reset', ['server' => $s['name'], 'smtp_user' => $u['username']]);
            return ['username' => $u['username'], 'password' => $pw, 'deploy_needed' => true];
        });
        $this->r('POST', "$S/smtp-users/reset-all", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $cfg = $s['config'];
            $only = (bool)$this->b('only_missing');
            $out = [];
            foreach ($cfg['smtp_users'] ?? [] as $i => $u) {
                if ($only && $this->box->decrypt($u['pw_enc'] ?? '') !== null) continue;
                $pw = $this->setPassword($u);
                $cfg['smtp_users'][$i] = $u;
                $out[] = ['username' => $u['username'], 'password' => $pw, 'pool' => $u['pool'] ?? null];
            }
            $this->store->saveConfig($s['id'], $cfg);
            $this->store->audit($user['username'], 'smtp_user.reset_all', ['server' => $s['name'], 'count' => count($out)]);
            return ['users' => $out, 'deploy_needed' => (bool)$out];
        });
        $this->r('POST', "$S/tls/letsencrypt", 'admin', function ($user, $sid) {
            $s = $this->server($sid);
            $host = trim((string)($this->b('hostname') ?: ($s['config']['hostname'] ?? '')));
            $email = trim((string)$this->b('email', ''));
            if (!preg_match(Generator::DOMAIN_RE, $host)) throw new HttpError(400, 'Set a valid server hostname first (Listeners & settings)');
            if (!preg_match(self::EMAIL_RE, $email)) throw new HttpError(400, "Enter a valid email for Let's Encrypt notices");
            $extra = [];
            foreach ($s['config']['sources'] ?? [] as $x) {
                $e = (string)($x['ehlo_domain'] ?? '');
                if (($x['enabled'] ?? true) && preg_match(Generator::DOMAIN_RE, $e) && $e !== $host) $extra[$e] = true;
            }
            $extra = array_keys($extra); sort($extra);
            $jid = $this->jobs->submit($s, 'tls', "Let's Encrypt certificate for $host" . ($extra ? ' + ' . count($extra) . ' IP hostnames' : ''),
                Scripts::letsencrypt($host, $email, $extra), $user['username'], 600, ['type' => 'tls', 'sid' => (int)$sid]);
            $this->store->audit($user['username'], 'tls.letsencrypt', ['server' => $s['name'], 'host' => $host]);
            return ['job_id' => $jid];
        });

        // jobs ---------------------------------------------------------------------------
        $this->r('GET', '/api/jobs', 'viewer', function () {
            $this->jobs->refreshRunning();
            $sql = 'SELECT j.id, j.server_id, s.name AS server, j.kind, j.title, j.status, j.exit_code, j.created, j.finished, j.created_by FROM jobs j LEFT JOIN servers s ON s.id=j.server_id ';
            if (!empty($this->query['server'])) return $this->store->q($sql . 'WHERE j.server_id=? ORDER BY j.id DESC LIMIT 100', [(int)$this->query['server']]);
            return $this->store->q($sql . 'ORDER BY j.id DESC LIMIT 100');
        });
        $this->r('GET', '/api/jobs/(\d+)', 'viewer', function ($u, $jid) {
            $this->jobs->refresh((int)$jid);
            $j = $this->store->one('SELECT id, server_id, kind, title, script, status, exit_code, output, created, finished, created_by FROM jobs WHERE id=?', [(int)$jid]);
            if (!$j) throw new HttpError(404, 'Job not found');
            $out = $j['status'] === 'running' ? ($this->jobs->liveOutput((int)$jid) ?? '') : $j['output'];
            unset($j['output']);
            $off = max(0, (int)($this->query['offset'] ?? 0));
            $j['output'] = (string)substr($out, $off);
            $j['offset'] = strlen($out);
            foreach (['id', 'server_id', 'exit_code'] as $k) if ($j[$k] !== null) $j[$k] = (int)$j[$k];
            return $j;
        });
        $this->r('POST', '/api/jobs/(\d+)/cancel', 'admin', fn($u, $jid) => ['cancelled' => $this->jobs->cancel((int)$jid)]);
    }

    // ------------------------------------------------------------------ helpers
    private function tz(): ?int
    {
        $t = $this->query['tz'] ?? '';
        return is_numeric($t) ? max(-840, min(840, (int)$t)) : null;
    }

    public static function listens(array $cfg): array
    {
        $l = $cfg['smtp_listen'];
        $authOn = $cfg['smtp_auth']['enabled'] && array_filter($cfg['smtp_users'], fn($u) => $u['enabled']) && trim((string)($cfg['custom_init_lua'] ?? '')) === '';
        if ($authOn) $l = array_merge($l, $cfg['smtp_auth']['listen']);
        return [$l, array_values(array_map(fn($x) => $x['source_address'], array_filter($cfg['sources'], fn($x) => !empty($x['enabled']))))];
    }

    /** Ports this server needs open (SSH is always added by the script itself). */
    private function neededPorts(array $s): array
    {
        $out = [];
        try {
            $cfg = Generator::normalize($s['config']);
            [$listens] = self::listens($cfg);
            foreach ($listens as $a) {
                $port = (int)substr($a, strrpos($a, ':') + 1);
                $out["$port/tcp"] ??= ['port' => "$port/tcp", 'why' => $port === 25 ? 'SMTP - mail in / relay (KumoMTA)' : ($port === 587 ? 'SMTP submission - logins (KumoMTA)' : 'SMTP listener (KumoMTA)')];
            }
        } catch (ConfigError $e) {
            $out['25/tcp'] = ['port' => '25/tcp', 'why' => 'SMTP (KumoMTA)'];
        }
        $out['80/tcp'] = ['port' => '80/tcp', 'why' => "HTTP - this portal and Let's Encrypt checks"];
        $out['443/tcp'] = ['port' => '443/tcp', 'why' => 'HTTPS - this portal'];
        return array_values($out);
    }

    /** /etc/letsencrypt/live/<dom>/... -> /opt/kumomta/etc/tls/<dom>.crt/.key. Returns the copy script, or '' if nothing to fix. */
    public static function fixTls(array &$cfg): string
    {
        $sa = $cfg['smtp_auth'] ?? [];
        $c = (string)($sa['tls_certificate'] ?? ''); $k = (string)($sa['tls_private_key'] ?? '');
        if (!preg_match('#^/etc/letsencrypt/(?:live|archive)/([^/]+)/#', $c, $m) || !str_starts_with($k, '/etc/letsencrypt/')) return '';
        $dom = $m[1];
        if (!preg_match(Generator::DOMAIN_RE, $dom)) return '';
        $cfg['smtp_auth']['tls_certificate'] = "/opt/kumomta/etc/tls/$dom.crt";
        $cfg['smtp_auth']['tls_private_key'] = "/opt/kumomta/etc/tls/$dom.key";
        return Scripts::tlsCopy($dom);
    }

    /** relay_hosts wider than one address lets every machine in that range send through this server. */
    public static function relayNotes(array $cfg): array
    {
        $n = [];
        foreach ($cfg['relay_hosts'] ?? [] as $r) {
            if (!preg_match('#^(.+)/(\d+)$#', (string)$r, $m)) continue;
            $v6 = str_contains($m[1], ':'); $len = (int)$m[2];
            if ($len >= ($v6 ? 128 : 32) || str_starts_with($m[1], '127.') || $m[1] === '::1') continue;
            $n[] = "WARNING: relay_hosts has $r - every machine in that range can relay mail through this server (open-relay risk). Use single IPs (/32) in Listeners & settings.";
        }
        return $n;
    }

    private function serverFields(array $b): array
    {
        $o = ['name' => trim((string)($b['name'] ?? '')), 'mode' => $b['mode'] ?? 'ssh', 'host' => trim((string)($b['host'] ?? '')),
            'port' => (int)($b['port'] ?? 22) ?: 22, 'username' => trim((string)($b['username'] ?? 'root')) ?: 'root',
            'key_path' => trim((string)($b['key_path'] ?? '')), 'use_sudo' => (bool)($b['use_sudo'] ?? false)];
        if (!preg_match(Generator::NAME_RE, $o['name'])) throw new HttpError(400, 'Name: letters, digits, . _ - (max 64)');
        if (!in_array($o['mode'], ['ssh', 'local'], true)) throw new HttpError(400, 'Mode must be ssh or local');
        if ($o['mode'] === 'ssh') {
            if (!preg_match(self::HOST_RE, $o['host'])) throw new HttpError(400, 'Enter a valid host / IP');
            if (!preg_match(self::USER_RE, $o['username'])) throw new HttpError(400, 'Invalid SSH username');
            if ($o['port'] < 1 || $o['port'] > 65535) throw new HttpError(400, 'Invalid port');
            if ($o['key_path'] !== '' && !preg_match(Generator::PATH_RE, $o['key_path'])) throw new HttpError(400, 'Key path must be an absolute path');
        }
        return $o;
    }

    private function smtpUser(array $s, string $un): array
    {
        $un = rawurldecode($un);
        foreach ($s['config']['smtp_users'] ?? [] as $u) if (($u['username'] ?? '') === $un) return $u;
        throw new HttpError(404, 'SMTP user not found (save the config first)');
    }

    private function setPassword(array &$u): string
    {
        $chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        $pw = '';
        for ($i = 0; $i < 18; $i++) $pw .= $chars[random_int(0, 61)];
        [$u['salt'], $u['hash']] = Generator::hashSmtpPassword($pw);
        $u['pw_enc'] = $this->box->encrypt($pw);
        return $pw;
    }

    private function deployFiles(array $s, array $files, array $opts, array $user, string $note, array $listens, array $ips, string $extraPre = ''): array
    {
        $vid = $this->store->x('INSERT INTO versions(server_id,files,note,status,created,created_by) VALUES(?,?,?,?,?,?)',
            [$s['id'], json_encode($files, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), mb_substr($note, 0, 200), 'pending', microtime(true), $user['username']]);
        $rs = $opts['restart'] ?? 'auto';
        $restart = in_array($rs, ['auto', 'always', 'never'], true) ? $rs : ($rs ? 'auto' : 'never');
        $init = $files[Generator::POLICY_DIR . '/init.lua'] ?? '';
        $script = Scripts::deploy($files, (bool)($opts['validate'] ?? true), $restart, $listens, $ips, str_replace(Generator::POLICY_DIR . '/', '__KP_STAGE__/', $init), $extraPre);
        $jid = $this->jobs->submit($s, 'deploy', "Deploy config v$vid" . ($note ? " ($note)" : ''), $script, $user['username'], 600, ['type' => 'deploy', 'vid' => $vid]);
        $this->store->x('UPDATE versions SET job_id=? WHERE id=?', [$jid, $vid]);
        $this->store->audit($user['username'], 'deploy', ['server' => $s['name'], 'version' => $vid, 'job' => $jid]);
        return ['job_id' => $jid, 'version_id' => $vid];
    }

    /** Runs when a background job has finished (called from Jobs::refresh). */
    private function finalize(array $f, int $code, string $out): ?string
    {
        switch ($f['type'] ?? '') {
            case 'deploy':
                $this->store->x('UPDATE versions SET status=? WHERE id=?', [$code === 0 && str_contains($out, 'DEPLOY_OK') ? 'applied' : 'failed', $f['vid']]);
                return null;
            case 'dkim':
                if ($code !== 0 || !preg_match('/^DKIM_PUB=(\S+)$/m', $out, $m)) return null;
                $kt = preg_match('/^DKIM_KTYPE=(\S+)$/m', $out, $k) ? $k[1] : 'rsa';
                $srv = $this->store->getServer((int)$f['sid']);
                if (!$srv) return null;
                $cfg = $srv['config'];
                $list = array_values(array_filter($cfg['dkim'] ?? [], fn($d) => ($d['domain'] ?? '') !== $f['domain']));
                $e = ['domain' => $f['domain'], 'selector' => $f['selector'], 'algo' => !empty($f['imported']) ? ($kt === 'ed25519' ? 'ed25519' : 'sha256') : $f['algo'],
                    'public_key' => $m[1], 'key_type' => $kt];
                if (!empty($f['imported'])) $e['imported'] = true; else $e['bits'] = $f['bits'];
                $list[] = $e;
                usort($list, fn($a, $b) => strcmp($a['domain'], $b['domain']));
                $cfg['dkim'] = $list;
                $this->store->saveConfig((int)$f['sid'], $cfg);
                return !empty($f['imported'])
                    ? "\n==> Saved to portal. Your DNS must have this TXT record (if you moved the key, it already does):\n{$f['selector']}._domainkey.{$f['domain']}  TXT  \"v=DKIM1; k=$kt; p={$m[1]}\"\n==> Click Check DNS, then Deploy to start signing.\n"
                    : "\n==> Saved to portal. Publish this DNS TXT record:\n{$f['selector']}._domainkey.{$f['domain']}  TXT  \"v=DKIM1; k=$kt; p={$m[1]}\"\n==> Deploy the config to start signing.\n";
            case 'tls':
                if ($code !== 0 || !preg_match('/^TLS_CERT=(\S+)$/m', $out, $c) || !preg_match('/^TLS_KEY=(\S+)$/m', $out, $k)) return null;
                $srv = $this->store->getServer((int)$f['sid']);
                $cfg = $srv['config'];
                $sa = array_merge(Generator::defaultConfig()['smtp_auth'], $cfg['smtp_auth'] ?? []);
                $sa['tls_certificate'] = $c[1]; $sa['tls_private_key'] = $k[1];
                $cfg['smtp_auth'] = $sa;
                $this->store->saveConfig((int)$f['sid'], $cfg);
                return "\n==> Certificate paths saved in the portal. Deploy to start using it.\n";
        }
        return null;
    }

    private function maillog(array $s, string $date, string $find, array $prov, int $limit, ?int $tz): array
    {
        [, $out] = $this->jobs->run($s, Scripts::maillog($date, $find, $prov, $limit, $tz), 180);
        $lines = array_values(array_filter(explode("\n", trim($out)), 'strlen'));
        $data = json_decode((string)end($lines), true);
        if (!is_array($data)) throw new HttpError(502, "Could not read logs on the server:\n" . substr($out, -1500));
        if (!empty($data['error'])) throw new HttpError(502, $data['error']);
        $map = array_column($s['config']['sources'] ?? [], 'source_address', 'name');
        foreach ($data['rows'] as &$row) { $row['ip'] = $map[$row['source']] ?? $row['source']; $row['to'] = mask_email($row['to'] ?? ''); }
        unset($row);
        $data['ip_of'] = (object)$map;
        return $data;
    }

    private function publicLive(): array
    {
        $key = substr((string)($this->query['key'] ?? ''), 0, 100);
        $row = strlen($key) >= 20 ? $this->store->one('SELECT server_id FROM public_links WHERE token=?', [$key]) : null;
        if (!$row) throw new HttpError(404, 'This link is not valid or has been switched off.');
        $s = $this->server($row['server_id']);
        $date = ($this->query['date'] ?? '') ?: date('Y-m-d');
        if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $date)) throw new HttpError(400, 'Invalid date');
        $prov = (string)($this->query['provider'] ?? '');
        $tz = $this->tz();
        $cache = sys_get_temp_dir() . '/kumoportal-public-' . sha1(json_encode([$s['id'], $date, $prov, $tz])) . '.json';
        if (is_file($cache) && time() - filemtime($cache) < 20) return json_decode((string)file_get_contents($cache), true);
        $d = $this->maillog($s, $date, '', self::PROVIDERS[$prov] ?? [], 300, $tz);
        $ipmap = (array)$d['ip_of'];
        $byIp = [];
        foreach ((array)$d['by_source'] as $k => $v) $byIp[] = ['ip' => $ipmap[$k] ?? $k] + (array)$v;
        $rows = [];
        foreach ($d['rows'] as $r) {
            if ($r['action'] === 'received') continue;
            $rows[] = ['ts' => $r['ts'], 'ip' => $r['ip'], 'from' => $r['from'], 'to' => $r['to'], 'action' => $r['action'], 'report' => $r['report'], 'category' => $r['category'] ?? ''];
            if (count($rows) >= 200) break;
        }
        $out = ['server' => $s['name'], 'date' => $date, 'totals' => $d['totals'], 'by_ip' => $byIp, 'by_category' => $d['by_category'] ?? new \stdClass(),
            'category_text' => $d['category_text'] ?? new \stdClass(), 'rows' => $rows, 'generated' => time()];
        @file_put_contents($cache, json_encode($out), LOCK_EX);
        return $out;
    }

    private function portCheck(array $user, $sid): array
    {
        $s = $this->server($sid);
        try { $cfg = Generator::normalize($s['config']); } catch (ConfigError $e) { throw new HttpError(400, "Saved config is invalid:\n" . $e->getMessage()); }
        [$listens] = self::listens($cfg);
        if (!$listens) throw new HttpError(400, 'No SMTP listeners configured');
        $srcIp = array_column($cfg['sources'], 'source_address', 'name');
        $stored = array_column($s['config']['smtp_users'] ?? [], null, 'username');
        $tests = []; $ports = [];
        foreach ($listens as $addr) {
            $i = strrpos($addr, ':');
            $host = trim(substr($addr, 0, $i), '[]'); $port = (int)substr($addr, $i + 1);
            if (!in_array($port, $ports, true)) $ports[] = $port;
            foreach ($cfg['smtp_users'] as $u) {
                if (!$u['enabled']) continue;
                $pool = null;
                foreach ($cfg['pools'] as $p) if ($p['name'] === $u['pool']) $pool = $p;
                $ips = array_map(fn($m) => $srcIp[$m['source']] ?? null, $pool['members'] ?? []);
                $ip = count($ips) === 1 && $ips[0] ? $ips[0] : '127.0.0.1';
                $any = in_array($host, ['', '0.0.0.0', '::'], true);
                if (!$any && $host !== $ip) continue;
                $tests[] = ['user' => $u['username'], 'ip' => $any ? $ip : $host, 'port' => $port, 'pw' => $this->box->decrypt($stored[$u['username']]['pw_enc'] ?? '')];
            }
        }
        if (!$tests) throw new HttpError(400, 'No enabled SMTP users to test - create users first');
        $h = (string)$cfg['hostname'];
        $dom = (substr_count($h, '.') >= 2 ? explode('.', $h, 2)[1] : $h) ?: 'example.com';
        $jid = $this->jobs->submit($s, 'port-check', 'Port check (' . count($tests) . ' tests)', Scripts::portCheck($tests, $ports, "port-check@$dom"),
            $user['username'], 300, [], '(redacted: contains SMTP passwords)');
        $this->store->audit($user['username'], 'port_check', ['server' => $s['name']]);
        return ['job_id' => $jid];
    }

    private function netInfo(array $s): array
    {
        [$code, $out] = $this->jobs->run($s, Scripts::netInfo(), 30);
        if ($code !== 0) throw new HttpError(502, "Could not read network devices:\n" . substr($out, -1500));
        $devs = []; $main = ''; $ssh = ''; $kept = [];
        foreach (explode("\n", $out) as $l) {
            $p = preg_split('/\s+/', trim($l));
            switch ($p[0] ?? '') {
                case 'DEV': $devs[$p[1]] = ['name' => $p[1], 'state' => $p[2] ?? '', 'addrs' => []]; break;
                case 'ADDR': if (isset($p[2])) { $devs[$p[1]] ??= ['name' => $p[1], 'state' => '', 'addrs' => []]; $devs[$p[1]]['addrs'][] = $p[2]; } break;
                case 'MAIN': $main = $p[1] ?? ''; break;
                case 'SSH': $ssh = $p[3] ?? ''; break;
                case 'KEEP': if (isset($p[2])) $kept[] = ['dev' => $p[1], 'cidr' => $p[2]]; break;
            }
        }
        unset($devs['lo']);
        $used = array_column($s['config']['sources'] ?? [], 'name', 'source_address');
        return ['devices' => array_values($devs), 'main_ip' => $main, 'ssh_ip' => $ssh, 'kept' => $kept, 'sending_ips' => (object)$used];
    }

    /** "1.2.3.4, 1.2.3.5/32 1.2.3.10-20" -> ["1.2.3.4/32", ...]  (max 256) */
    public static function parseIps(string $text, int $prefix): array
    {
        $out = [];
        foreach (preg_split('/[\s,;]+/', trim($text)) as $tok) {
            if ($tok === '') continue;
            $pfx = null;
            if (str_contains($tok, '/')) { [$tok, $pfx] = explode('/', $tok, 2); if (!ctype_digit($pfx)) throw new HttpError(400, "Bad prefix in $tok/$pfx"); $pfx = (int)$pfx; }
            $list = [$tok];
            if (preg_match('/^(\d+\.\d+\.\d+\.)(\d+)-(\d+)$/', $tok, $m)) {   // 1.2.3.10-20
                if ((int)$m[3] < (int)$m[2] || (int)$m[3] > 255) throw new HttpError(400, "Bad range $tok");
                $list = array_map(fn($i) => $m[1] . $i, range((int)$m[2], (int)$m[3]));
            }
            foreach ($list as $ip) {
                if (!Generator::isIp($ip)) throw new HttpError(400, "'$ip' is not an IP address");
                $v6 = str_contains($ip, ':');
                $p = $pfx ?? ($prefix ?: ($v6 ? 128 : 32));
                if ($p < 1 || $p > ($v6 ? 128 : 32)) throw new HttpError(400, "Prefix /$p is not valid for $ip");
                $out["$ip/$p"] = true;
            }
        }
        if (!$out) throw new HttpError(400, 'Put at least one IP in the box');
        if (count($out) > 256) throw new HttpError(400, 'At most 256 IPs at a time');
        return array_keys($out);
    }
}
