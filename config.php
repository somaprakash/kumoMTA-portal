<?php
// KumoPortal (PHP) settings. The web server user (www-data) must own data_dir.
return [
    'data_dir' => getenv('KUMOPORTAL_DATA') ?: '/var/lib/kumoportal',
];
