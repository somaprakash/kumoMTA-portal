<?php
declare(strict_types=1);
require __DIR__ . '/lib/common.php';
header('Referrer-Policy: no-referrer');
header('X-Robots-Tag: noindex, nofollow');
header('X-Frame-Options: DENY');
$cfg = lv_config();
if (!lv_key_ok()) {
    http_response_code(403);
    echo '<!doctype html><meta charset="utf-8"><title>403</title><p style="font-family:sans-serif">Wrong or missing access key.</p>';
    exit;
}
$ips = lv_ips();
// where api.php lives, relative to this script (works at /live_logView/ and /live_logView/mainIp=...)
$base = rtrim(str_replace('\\', '/', dirname($_SERVER['SCRIPT_NAME'] ?? '/live_logView/index.php')), '/');
$boot = ['api' => $base . '/api.php', 'ips' => $ips, 'key' => (string)($_GET['key'] ?? ''), 'status' => (bool)($cfg['show_status'] ?? true)];
$title = htmlspecialchars((string)($cfg['title'] ?? 'Live delivery log'), ENT_QUOTES);
?><!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title><?= $title ?></title>
<script src="https://cdn.tailwindcss.com"></script>
<style>
  .bar { display:flex; height:8px; border-radius:4px; overflow:hidden; background:#e5e7eb; min-width:110px }
  .bar i { display:block }
  .num { font-variant-numeric: tabular-nums }
</style>
</head>
<body class="bg-slate-100 text-slate-800 text-sm">
<header class="bg-slate-900 text-white">
  <div class="max-w-7xl mx-auto px-4 py-3 flex flex-wrap items-center gap-3">
    <h1 class="text-base font-semibold mr-2"><?= $title ?></h1>
    <span id="ipchips" class="flex flex-wrap gap-1"></span>
    <div class="ml-auto flex flex-wrap items-center gap-2">
      <input id="date" type="date" class="rounded px-2 py-1 text-slate-900">
      <select id="every" class="rounded px-2 py-1 text-slate-900" title="Auto refresh (today only)">
        <option value="0">Auto refresh: off</option><option value="15">every 15 s</option>
        <option value="30" selected>every 30 s</option><option value="60">every 60 s</option>
      </select>
      <select id="prov" class="rounded px-2 py-1 text-slate-900">
        <option value="">All providers</option><option value="gmail">Gmail</option><option value="yahoo">Yahoo</option>
        <option value="outlook">Outlook / Hotmail</option><option value="aol">AOL</option><option value="comcast">Comcast</option>
      </select>
      <button id="refresh" class="rounded bg-orange-600 hover:bg-orange-500 px-3 py-1 font-semibold">⟳ Refresh</button>
      <span id="status" class="text-slate-300 text-xs"></span>
    </div>
  </div>
</header>
<main id="app" class="max-w-7xl mx-auto px-4 py-5">
  <div class="bg-white rounded-lg shadow p-6 text-slate-500">Loading…</div>
</main>
<script>window.LIVE_LOG = <?= json_encode($boot, JSON_UNESCAPED_SLASHES | JSON_HEX_TAG | JSON_HEX_AMP) ?>;</script>
<script src="<?= htmlspecialchars($base, ENT_QUOTES) ?>/app.js"></script>
</body>
</html>
