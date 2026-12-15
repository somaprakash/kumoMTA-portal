<?php
/**
 * KumoPortal self-test (no extra tools needed):  php tests/run.php
 *  - generator: every fixture renders exactly the saved expected files / errors
 *  - passwords, secret box, IP list parser, diff
 */
declare(strict_types=1);
require __DIR__ . '/../src/bootstrap.php';
use KumoPortal\{Generator, ConfigError, Store, SecretBox, Api, Diff, HttpError};

$fail = 0;
$ok = function (bool $c, string $name) use (&$fail) { echo ($c ? 'OK   ' : 'FAIL ') . "$name\n"; if (!$c) $fail++; };

foreach (glob(__DIR__ . '/fixtures/*.json') as $f) {
    if (str_ends_with($f, '.expected.json')) continue;
    $exp = json_decode(file_get_contents(substr($f, 0, -5) . '.expected.json'), true);
    try { $got = ['ok' => true, 'files' => Generator::renderAll(Generator::normalize(json_decode(file_get_contents($f), true)))]; }
    catch (ConfigError $e) { $got = ['ok' => false, 'error' => $e->getMessage()]; }
    $ok($got === $exp, 'generator ' . basename($f));
}

$h = Store::hashPassword('Pässwörd-123!');
$ok(Store::verifyPassword('Pässwörd-123!', $h) && !Store::verifyPassword('wrong', $h), 'password hash');
$tmp = sys_get_temp_dir() . '/kp-test-' . getmypid();
@mkdir($tmp);
$box = new SecretBox($tmp);
$ok($box->decrypt($box->encrypt('secret ✓')) === 'secret ✓', 'secret box');
array_map('unlink', glob("$tmp/*")); rmdir($tmp);

$ok(Api::parseIps("203.0.113.5, 203.0.113.6\n203.0.113.10-12 2001:db8::5", 0)
    === ['203.0.113.5/32', '203.0.113.6/32', '203.0.113.10/32', '203.0.113.11/32', '203.0.113.12/32', '2001:db8::5/128'], 'ip list parser');
$ok(Api::parseIps('203.0.113.5/24', 0) === ['203.0.113.5/24'], 'ip prefix');
foreach (['999.1.1.1', '203.0.113.5/40', '', '203.0.113.20-10', 'ens3; rm -rf /'] as $bad) {
    try { Api::parseIps($bad, 0); $ok(false, "reject '$bad'"); } catch (HttpError $e) { $ok(true, "reject '$bad'"); }
}
$ok(str_contains(Diff::unified("a\nb\n", "a\nc\n"), "-b\n+c"), 'diff');

echo $fail ? "\n$fail FAILED\n" : "\nall passed\n";
exit($fail ? 1 : 0);
