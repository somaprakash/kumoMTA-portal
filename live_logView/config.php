<?php
/**
 * KumoMTA Live Log Viewer - settings.
 * This file is read by index.php and api.php. Edit it on the server.
 */
return [
    // Where KumoMTA writes its delivery logs (zstd JSON segments)
    'log_dir' => '/var/log/kumomta',

    // Used to show IP addresses instead of source names (ip-203-0-113-10 -> 203.0.113.10)
    'sources_toml' => '/opt/kumomta/etc/policy/sources.toml',

    // Optional access key. Empty = page opens for anyone who knows the URL.
    // Set e.g. 'k9Qe7...' and open the page as  .../live_logView/?key=k9Qe7...
    'access_key' => '',

    // Title shown at the top of the page
    'title' => 'Live delivery log',

    // Recipient addresses are always masked (cu****12@gmail.com). Set false to show full addresses.
    'mask_recipients' => true,

    // Latest rows sent to the browser (per request)
    'max_rows' => 300,

    // Seconds the result is cached, so many viewers / fast refresh do not re-read the logs
    'cache_seconds' => 15,

    // KumoMTA's local HTTP API (for the live queue tables). Must be the http_listener address (default 127.0.0.1:8000).
    'kumo_http' => 'http://127.0.0.1:8000',

    // Seconds the live status (traffic + queues) is cached
    'status_cache_seconds' => 5,

    // Show the live status section (traffic in/out, queues) at the top of the page
    'show_status' => true,

    // Path of the zstdcat binary (package "zstd")
    'zstdcat' => 'zstdcat',
];
