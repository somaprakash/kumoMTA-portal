<?php
/**
 * KumoPortal command line:
 *   php bin/kumoportal.php reset-admin <password>   set (or create) the 'admin' password
 *   php bin/kumoportal.php init                      create data folder, first admin, SSH key
 */
declare(strict_types=1);
require __DIR__ . '/../src/bootstrap.php';
$cfg = require __DIR__ . '/../config.php';
$dir = $cfg['data_dir'];
$cmd = $argv[1] ?? '';
if (!is_dir($dir)) mkdir($dir, 0700, true);
$store = new KumoPortal\Store("$dir/portal.db");
new KumoPortal\SecretBox($dir);
if ($cmd === 'reset-admin') {
    $pw = $argv[2] ?? '';
    if (strlen($pw) < 10) { fwrite(STDERR, "Password must be at least 10 characters\n"); exit(1); }
    if ($store->one("SELECT id FROM users WHERE username='admin'")) $store->x("UPDATE users SET pw_hash=? WHERE username='admin'", [KumoPortal\Store::hashPassword($pw)]);
    else $store->x("INSERT INTO users(username,pw_hash,role,created) VALUES('admin',?,'admin',?)", [KumoPortal\Store::hashPassword($pw), microtime(true)]);
    echo "admin password updated\n";
} elseif ($cmd === 'init') {
    $pw = $store->ensureAdmin(getenv('KUMOPORTAL_ADMIN_PASSWORD') ?: null);
    if ($pw) { file_put_contents("$dir/initial_admin_password.txt", "$pw\n"); chmod("$dir/initial_admin_password.txt", 0600); echo "First run: login 'admin' / '$pw'\n"; }
    if (!is_file("$dir/ssh/id_ed25519")) {
        @mkdir("$dir/ssh", 0700, true);
        exec('ssh-keygen -q -t ed25519 -N "" -C kumoportal -f ' . escapeshellarg("$dir/ssh/id_ed25519") . ' 2>&1', $o, $rc);
        echo $rc === 0 ? "Created SSH key $dir/ssh/id_ed25519\n" : "ssh-keygen not available (only needed for remote servers)\n";
    }
    echo "OK\n";
} else {
    echo "usage: php bin/kumoportal.php init | reset-admin <password>\n";
}
