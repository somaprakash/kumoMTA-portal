# live_logView: KumoMTA live delivery log (PHP + HTML + Tailwind + JS)

This is a stand-alone page that shows KumoMTA's delivery log in one page:

* **totals**: received, relayed, delayed, failed, delivery rate;
* the **per-IP** table;
* **errors by category**, using standard bounce categories, with what each one means and what to do;
* the **latest deliveries** with time, IP, from, masked recipient, status, category and the remote server's reply.

It works without the portal and without a login. It needs only PHP on the KumoMTA server.

```
https://example.com/live_logView/                                   all IPs
https://example.com/live_logView/mainIp=203.0.113.10                one IP
https://example.com/live_logView/mainIp=203.0.113.10,203.0.113.11   several IPs (comma separated, as many as you like)
```

**Live server status (top of the page, refreshed with the page):**

* **Traffic in / out:** messages received, rejected and data in; delivered, deferred, failed and data out. It shows the last 1 min, 10 min and 1 hour, the average rate, and a per-minute chart of the last hour.
* **Queues right now:** one row per destination and sending IP, with these columns:

  | Column | Meaning |
  |---|---|
  | SITE | the receiving mail servers |
  | SOURCE | the sending IP |
  | PROTO | the protocol |
  | D | delivered |
  | T | temporary failures |
  | C | open connections |
  | Q | messages waiting |
  | STATE | e.g. suspended |

  You can filter by site or IP.
* **Scheduled queue per domain:** mail waiting for a retry, with tenants/pools.
* **Connections in / out**, and the ready and scheduled queue totals.

Queues come from KumoMTA's local HTTP API (`kumo_http`, default `http://127.0.0.1:8000`: `/metrics` and `/api/admin/ready-q-states/v1`). D and T count since KumoMTA last started. Traffic comes from the delivery logs. With `mainIp=` links everything is filtered to those IPs. Inbound and the scheduled queue are not per IP, so inbound is hidden and the scheduled queue shows all domains.

It has auto refresh (15, 30 or 60 seconds), a date picker (in the viewer's timezone) and a provider filter (Gmail, Yahoo, Outlook, AOL, Comcast). Click a category to show only those rows.

## Files

| File | What it does |
|---|---|
| `index.php` | the page (HTML + Tailwind CSS from the CDN) |
| `app.js` | draws the page and refreshes it (vanilla JS) |
| `api.php` | JSON for the page: reads the logs, filters by IP, caches for 15 s |
| `lib/LogReader.php` | reads KumoMTA's zstd JSON logs and builds the statistics |
| `lib/Classifier.php` | turns every SMTP reply into a standard bounce category |
| `config.php` | settings: log folder, optional access key, masking, cache |
| `.htaccess` / `nginx.conf.example` | the pretty `mainIp=` links |

## Install (Apache, on the KumoMTA server)

**With KumoPortal (branch `php-ported-version`):** nothing to do. `sudo bash install.sh` copies this folder to `/opt/kumoportal/live_logView`, adds `Alias /live_logView` with the `mainIp=` rewrite to Apache, and runs the `setfacl` lines below. Settings stay in `/opt/kumoportal/live_logView/config.php`, which is kept on upgrade.

**Without the portal (manual):**

```bash
sudo apt install -y apache2 php libapache2-mod-php zstd acl
sudo cp -r live_logView /var/www/html/
sudo a2enmod rewrite
# allow .htaccess in /var/www/html: set "AllowOverride All" for /var/www in /etc/apache2/apache2.conf
sudo systemctl reload apache2

# let the web server READ the KumoMTA logs and sources (read-only, also for new log files)
sudo setfacl -R -m u:www-data:rX /var/log/kumomta
sudo setfacl -d -m u:www-data:rX /var/log/kumomta
sudo setfacl -m u:www-data:rX /opt/kumomta /opt/kumomta/etc /opt/kumomta/etc/policy
sudo setfacl -m u:www-data:r /opt/kumomta/etc/policy/sources.toml
```

Open `http://<server>/live_logView/`. For `https://` without a port, use the same Apache with a certificate (`certbot --apache`).

**nginx + PHP-FPM:** copy the folder to the web root and put `nginx.conf.example` inside your `server {}` block. The PHP-FPM user is usually `www-data`, so use the same `setfacl` lines.

Check: open `/live_logView/api.php` in the browser. You should get JSON. If you see `Cannot read /var/log/kumomta`, the `setfacl` step is missing.

## Update an existing live_logView (live server status)

Already running live_logView and only want the new live status section (traffic in/out, queues `SITE SOURCE PROTO D T C Q`, scheduled queue)? Run this on the server:

```bash
curl -fsSL -o /tmp/update-status.sh https://raw.githubusercontent.com/somaprakash/kumoMTA-portal/php-ported-version/live_logView/update-status.sh
sudo bash /tmp/update-status.sh                               # folder /opt/kumoportal/live_logView
sudo bash /tmp/update-status.sh /var/www/html/live_logView    # or give your folder
```

What the script does:

* keeps a backup as `<folder>.bak-YYYY-MM-DD`;
* downloads `lib/Status.php` and `app.js`;
* edits `api.php`, `index.php` and `config.php` with `sed`;
* checks every file with `php -l`.

It is safe to run twice. To undo: `rm -rf <folder> && mv <folder>.bak-YYYY-MM-DD <folder>`.

## Settings (`config.php`)

| Key | Default | Meaning |
|---|---|---|
| `log_dir` | `/var/log/kumomta` | KumoMTA log folder |
| `sources_toml` | `/opt/kumomta/etc/policy/sources.toml` | maps source names to IPs |
| `access_key` | `''` | empty = anyone with the URL can open it. Set a long random value to require `?key=` |
| `mask_recipients` | `true` | `cu****12@gmail.com` instead of the full address |
| `max_rows` | `300` | how many latest rows the page shows |
| `cache_seconds` | `15` | the logs are read at most once every 15 s, however many people watch |
| `kumo_http` | `http://127.0.0.1:8000` | KumoMTA HTTP API for the queue tables (the `http_listener` address) |
| `status_cache_seconds` | `5` | live status cache |
| `show_status` | `true` | `false` hides the live status section |
| `zstdcat` | `zstdcat` | path of the zstd reader |

**Privacy note:** your sending IPs are public, because they appear in the headers of every email you send. Without an `access_key`, anyone who guesses `/live_logView/` can see your delivery statistics. Recipients stay masked either way. For a client link, set an `access_key` and share `…/live_logView/mainIp=…?key=…`.

## Error categories (how each SMTP reply is read)

The category is decided in this order:

1. KumoMTA's own bounce classifier (`bounce_classification` in the log), when present;
2. known reply texts (Gmail, Yahoo, Outlook, Spamhaus, …);
3. the enhanced status code (`5.1.1`, `5.7.26`, …);
4. the SMTP code.

| Category | Typical reply | Meaning / what to do |
|---|---|---|
| `delivered` | `250 2.0.0 OK` | accepted by the receiving server |
| `bad-mailbox` | `550 5.1.1 … does not exist` | address does not exist. Remove it from the list |
| `bad-domain` | `550 5.1.2 Host not found` | domain does not exist or has no MX |
| `inactive-mailbox` | `550 5.2.1 … disabled` | mailbox disabled. Remove it from the list |
| `quota-issues` | `552 5.2.2 Mailbox full` | mailbox full. May work later |
| `invalid-sender` | `553 5.1.8 Sender address rejected` | fix the From / return-path domain and its DNS |
| `spam-related` | `554 5.7.1 … Spamhaus`, Yahoo `TSS09`, Outlook `S3150` / `5.7.606` | reputation, blocklist or spam. Slow down, delist, fix content |
| `policy-related` | `550 5.7.26` (DMARC), greylisting | SPF/DKIM/DMARC or the receiver's rules |
| `rate-limited` | Gmail `421 4.7.28`, Yahoo `421 [TSS04]`, `try again later` | throttled. KumoMTA retries. Lower the IP's rate (warm-up) |
| `no-answer-from-host` | `Connection timed out` | the remote server did not answer. KumoMTA retries |
| `bad-connection` | TLS or connection reset | network or TLS problem. KumoMTA retries |
| `content-related` | `552 5.3.4 Message size exceeds` | content, size or format refused |
| `virus-related` | `… virus …` | virus or blocked attachment |
| `relaying-issues` | `… relay …` | the remote side refused to relay |
| `routing-errors` | `5.4.x` | MX / loop / routing problem |
| `protocol-errors` | `5.5.x` | SMTP protocol error |
| `message-expired` | Expiration | the message stayed queued too long and was given up |
| `admin-bounce` | `551 Administrator bounced` | deleted on purpose from a queue |
| `other` | anything else | read the reply text |

To add your own rule, add `['text in the reply', 'category']` near the top of `RULES` in `lib/Classifier.php`.
