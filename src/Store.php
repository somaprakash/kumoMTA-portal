<?php
declare(strict_types=1);

namespace KumoPortal;

use PDO;

/** SQLite store. Same schema as the Python portal, so the existing portal.db keeps working. */
final class Store
{
    public const PBKDF2_ITERATIONS = 260000;
    private const SCHEMA = <<<'SQL'
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, pw_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires REAL NOT NULL);
CREATE TABLE IF NOT EXISTS servers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, mode TEXT NOT NULL DEFAULT 'ssh', host TEXT NOT NULL DEFAULT '', port INTEGER NOT NULL DEFAULT 22, username TEXT NOT NULL DEFAULT 'root', key_path TEXT NOT NULL DEFAULT '', use_sudo INTEGER NOT NULL DEFAULT 0, config TEXT NOT NULL DEFAULT '{}', last_status TEXT NOT NULL DEFAULT '', last_check REAL NOT NULL DEFAULT 0, created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS versions (id INTEGER PRIMARY KEY AUTOINCREMENT, server_id INTEGER NOT NULL, files TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', job_id INTEGER, created REAL NOT NULL, created_by TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, server_id INTEGER, kind TEXT NOT NULL, title TEXT NOT NULL, script TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', exit_code INTEGER, output TEXT NOT NULL DEFAULT '', created REAL NOT NULL, finished REAL, created_by TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS public_links (server_id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, created REAL NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, username TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS login_failures (ip TEXT NOT NULL, ts REAL NOT NULL);
SQL;

    public PDO $db;

    public function __construct(string $path)
    {
        $new = !is_file($path);
        $this->db = new PDO('sqlite:' . $path, null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_TIMEOUT => 15,
        ]);
        $this->db->exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000;');
        $this->db->exec(self::SCHEMA);
        // PHP-only column: what to do when a background job finishes (deploy status, DKIM save, ...)
        $cols = array_column($this->q('PRAGMA table_info(jobs)'), 'name');
        if (!in_array('finalize', $cols, true)) $this->db->exec("ALTER TABLE jobs ADD COLUMN finalize TEXT NOT NULL DEFAULT ''");
        if ($new) @chmod($path, 0600);
    }

    public function q(string $sql, array $args = []): array
    {
        $st = $this->db->prepare($sql);
        $st->execute($args);
        return $st->fetchAll();
    }

    public function one(string $sql, array $args = []): ?array
    {
        $r = $this->q($sql, $args);
        return $r[0] ?? null;
    }

    public function x(string $sql, array $args = []): int
    {
        $st = $this->db->prepare($sql);
        $st->execute($args);
        return (int)$this->db->lastInsertId();
    }

    // -- passwords (same pbkdf2_sha256 format as the Python portal) -------------
    public static function hashPassword(string $pw): string
    {
        $salt = bin2hex(random_bytes(16));
        $dk = hash_pbkdf2('sha256', $pw, hex2bin($salt), self::PBKDF2_ITERATIONS, 64);
        return 'pbkdf2_sha256$' . self::PBKDF2_ITERATIONS . '$' . $salt . '$' . $dk;
    }

    public static function verifyPassword(string $pw, string $stored): bool
    {
        $p = explode('$', $stored);
        if (count($p) !== 4 || !ctype_xdigit($p[2])) return false;
        $dk = hash_pbkdf2('sha256', $pw, hex2bin($p[2]), (int)$p[1], 64);
        return hash_equals($p[3], $dk);
    }

    public function ensureAdmin(?string $pw = null): ?string
    {
        if ($this->one('SELECT id FROM users LIMIT 1')) return null;
        $pw = $pw ?: token(9);
        $this->x('INSERT INTO users(username,pw_hash,role,created) VALUES(?,?,?,?)', ['admin', self::hashPassword($pw), 'admin', microtime(true)]);
        return $pw;
    }

    public function createSession(int $uid, int $ttl = 43200): string
    {
        $t = token(32);
        $this->x('INSERT INTO sessions(token,user_id,expires) VALUES(?,?,?)', [$t, $uid, microtime(true) + $ttl]);
        $this->x('DELETE FROM sessions WHERE expires < ?', [microtime(true)]);
        return $t;
    }

    public function sessionUser(?string $token): ?array
    {
        if (!$token) return null;
        $u = $this->one('SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?', [$token, microtime(true)]);
        if ($u) $u['id'] = (int)$u['id'];
        return $u;
    }

    public function audit(string $user, string $action, $detail = ''): void
    {
        if (!is_string($detail)) $detail = json_encode($detail, JSON_UNESCAPED_SLASHES);
        $this->x('INSERT INTO audit(ts,username,action,detail) VALUES(?,?,?,?)', [microtime(true), $user, $action, mb_substr($detail, 0, 4000)]);
    }

    public function getServer(int $id): ?array
    {
        $s = $this->one('SELECT * FROM servers WHERE id=?', [$id]);
        if ($s) $s = self::castServer($s);
        return $s;
    }

    public static function castServer(array $s): array
    {
        $s['id'] = (int)$s['id'];
        $s['port'] = (int)$s['port'];
        $s['use_sudo'] = (bool)$s['use_sudo'];
        $s['last_check'] = (float)$s['last_check'];
        $s['created'] = (float)$s['created'];
        $s['config'] = json_decode($s['config'] ?: '{}', true) ?: [];
        return $s;
    }

    public function saveConfig(int $sid, array $cfg): void
    {
        $this->x('UPDATE servers SET config=? WHERE id=?', [json_encode($cfg, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), $sid]);
    }

    public function listServers(): array
    {
        $out = [];
        foreach ($this->q('SELECT * FROM servers ORDER BY name') as $s) {
            $s = self::castServer($s);
            $cfg = $s['config'];
            unset($s['config']);
            $s['counts'] = ['sources' => count($cfg['sources'] ?? []), 'pools' => count($cfg['pools'] ?? []), 'dkim' => count($cfg['dkim'] ?? [])];
            $out[] = $s;
        }
        return $out;
    }
}
