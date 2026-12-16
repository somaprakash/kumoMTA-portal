#!/bin/bash
# Update an existing live_logView folder in place with the live server status section
# (traffic in/out, per-minute chart, queues SITE SOURCE PROTO D T C Q, scheduled queue per domain).
# Only api.php, index.php, config.php are edited (sed); lib/Status.php and app.js are downloaded.
# Usage:  sudo bash update-status.sh [/path/to/live_logView]      (default /opt/kumoportal/live_logView)
# A backup is kept as <folder>.bak-YYYY-MM-DD. Safe to run twice.
set -e
LV="${1:-/opt/kumoportal/live_logView}"
[ -f "$LV/api.php" ] || { echo "live_logView not found in $LV - give the folder: bash update-status.sh /var/www/html/live_logView"; exit 1; }
[ -e "$LV.bak-$(date +%F)" ] || cp -a "$LV" "$LV.bak-$(date +%F)"

# 1) new file lib/Status.php + new app.js (exact versions)
curl -fsSL -o $LV/lib/Status.php https://raw.githubusercontent.com/somaprakash/kumoMTA-portal/d7c9ad1/live_logView/lib/Status.php
curl -fsSL -o $LV/app.js         https://raw.githubusercontent.com/somaprakash/kumoMTA-portal/d7c9ad1/live_logView/app.js

# 2) api.php: add the status block right after  $cfg = lv_config();
cat > /tmp/kp_status_block.php <<'EOF'

// GET api.php?view=status&ips=...  -> live traffic in/out + queues (cached a few seconds, one reader at a time)
if (($_GET['view'] ?? '') === 'status') {
    require __DIR__ . '/lib/Status.php';
    $ips = lv_ips();
    $cf = sys_get_temp_dir() . '/kumo-status-' . sha1(json_encode([$ips, $cfg['log_dir'], $cfg['kumo_http'] ?? ''])) . '.json';
    $ttl = max(3, (int)($cfg['status_cache_seconds'] ?? 5));
    if (is_file($cf) && time() - filemtime($cf) < $ttl) { echo file_get_contents($cf); exit; }
    $lk = fopen($cf . '.lock', 'c');
    if ($lk) flock($lk, LOCK_EX);
    if (is_file($cf) && time() - filemtime($cf) < $ttl) { echo file_get_contents($cf); exit; }
    $json = json_encode((new Status($cfg))->build($ips), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    @file_put_contents($cf, $json, LOCK_EX);
    echo $json;
    exit;
}
EOF
grep -q "view=status" $LV/api.php || sed -i '/^\$cfg = lv_config();$/r /tmp/kp_status_block.php' $LV/api.php

# 3) index.php: pass show_status to the page + number style
sed -i "s|'key' => (string)(\$_GET\['key'\] ?? '')\];|'key' => (string)(\$_GET['key'] ?? ''), 'status' => (bool)(\$cfg['show_status'] ?? true)];|" $LV/index.php
grep -q "tabular-nums" $LV/index.php || sed -i 's|^  \.bar i { display:block }$|&\n  .num { font-variant-numeric: tabular-nums }|' $LV/index.php

# 4) config.php: new settings (before the zstdcat line)
grep -q "kumo_http" $LV/config.php || sed -i "/^    \/\/ Path of the zstdcat binary/i\\    // KumoMTA's local HTTP API (for the live queue tables)\n    'kumo_http' => 'http://127.0.0.1:8000',\n    // Seconds the live status (traffic + queues) is cached\n    'status_cache_seconds' => 5,\n    // Show the live status section at the top of the page\n    'show_status' => true,\n" $LV/config.php

# 5) check
php -l $LV/api.php && php -l $LV/index.php && php -l $LV/config.php && php -l $LV/lib/Status.php
grep -c "view=status" $LV/api.php; grep -c "show_status" $LV/index.php $LV/config.php
