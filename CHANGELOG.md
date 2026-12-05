# Changelog

## 1.3.0
- **ESP-style SMTP credentials** (like SMTP.com / Mailercloud / SenderBird): 👁 Show / Copy password, Credentials card
  (host, port, encryption, user, password, PHPMailer, .env), per-user **Test** that logs in, sends a test mail and then
  shows the delivery result (delivered / deferred / bounced + the provider's reply), **Reset** and **Reset hidden
  passwords** with a **Deploy now** banner. Passwords are kept encrypted in the portal (key in /var/lib/kumoportal/secret.key);
  KumoMTA still receives salted hashes only.
- Deploy: pre-flight checks (sending IPs exist, listen IP exists, port free), safe recovery when a restart fails
  (reset-failed + start previous policy), clear KumoMTA error lines.
- Save rejects conflicting listeners (e.g. 0.0.0.0:25 together with 203.0.113.12:25).
- Fixed: empty relay_hosts table broke the 587 listener; login test now uses the configured listen IP.
- Installer always restarts the service; the UI warns if the running service is an older version.

## 1.2.0
- **Monitor tab (PowerMTA console style):** accounting log (date/time, IP, from, to, action, report) read from the
  KumoMTA logs, date picker, Yahoo/Gmail/Outlook/Aol/Comcast filters, search, recipient masking, sortable columns;
  PAUSE / RESUME / DELETE / ALL QUEUE DELETE / RESTART / SHOW TOP QUEUES buttons (kcli suspend/bounce + admin API);
  server status, top queues and paused-queue list.
- **Mails per IP** and per sending domain / recipient domain (delivered, deferred, failed, delivery rate).
- **One SMTP user per IP:** creates a single-IP pool and a locked login for every IP; credentials export as
  CSV, MySQL (CREATE TABLE + INSERT ... ON DUPLICATE KEY UPDATE) and a PHPMailer example that reads the table.
- **Auto rDNS:** per-IP EHLO mode Auto/Manual; "Detect rDNS & save" stores PTR + FCrDNS and sets EHLO from PTR;
  runs automatically after Discover / Bulk add; typing an EHLO switches that IP to Manual.
- **Sending domains DNS check:** SPF (which IPs are listed), DKIM (published / matches key), DMARC.
- **Proper test messages:** Message-ID, Date, MIME headers; choose the pool/IP to send the test from.
- PowerMTA-style colours for the tab ribbon.

## 1.1.0
- New **SMTP Users** tab (PowerMTA `<smtp-user>` equivalent): username/password login for apps like PHPMailer
  on port 587 (AUTH PLAIN over STARTTLS), each user mapped to an IP pool, optional `X-Tenant` header override.
- Passwords stored as salted SHA-256 (never sent back to the browser); `init.lua` installed with mode 0640.
- "Test a login" from the server (password not stored in job history).
- One-click Let's Encrypt certificate for the SMTP listener (auto-renew hook restarts kumomta).
- PHPMailer connection snippet in the UI.

## 1.0.2
- Fixed HTTP 501 "Unsupported method ('{}GET')": the server now always reads the full request body,
  so leftover bytes no longer corrupt the next request on a keep-alive connection.

## 1.0.1
- Saves/deletes are sent as POST with `X-HTTP-Method-Override` so proxies that block PUT/DELETE don't break the portal.

## 1.0.0
- Initial release: servers (SSH/local), install KumoMTA, IPs/pools/tenants, DKIM, domains, traffic shaping,
  deploy with validate + auto-rollback + version history, console, jobs, users, audit log.
