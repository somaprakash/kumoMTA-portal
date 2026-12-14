# KumoPortal user guide (v1.4.5)

This guide explains every screen of KumoPortal, in the order you normally use them: from installing the portal to sending mail and watching it go out.

> All screenshots use demo data: IPs `203.0.113.10–13` and the domain `example.com`. Your own screens show your IPs and domains.

## Contents

1. [Install the portal](#1-install-the-portal)
2. [Log in and add the server](#2-log-in-and-add-the-server)
3. [The complete flow at a glance](#3-the-complete-flow-at-a-glance)
4. [Overview, and Ports & IPs](#4-overview-and-ports--ips)
5. [IPs and unique hostnames](#5-ips-and-unique-hostnames)
6. [Pools: how a message picks its IP](#6-pools-how-a-message-picks-its-ip)
7. [SMTP users (one login per IP)](#7-smtp-users-one-login-per-ip)
8. [Domains and DKIM](#8-domains-and-dkim)
9. [Bounce domains](#9-bounce-domains)
10. [Traffic shaping and warm-up](#10-traffic-shaping-and-warm-up)
11. [Listeners & settings and log cleanup](#11-listeners--settings-and-log-cleanup)
12. [Deploy](#12-deploy)
13. [Monitor (PowerMTA-style)](#13-monitor-powermta-style)
14. [Live monitor](#14-live-monitor)
15. [KUMO Force restart and Config check](#15-kumo-force-restart-and-config-check)
16. [Console, Security check and job history](#16-console-security-check-and-job-history)
17. [Portal settings](#17-portal-settings)
18. [SMTP settings for applications](#18-smtp-settings-for-applications)
19. [Troubleshooting](#19-troubleshooting)

---

## 1. Install the portal

Run these on the server where KumoMTA runs (Ubuntu 20/22/24, Rocky/RHEL/Alma 8–9 or Amazon Linux):

```bash
git clone https://github.com/<owner>/kumoMTA-portal.git kumoportal
cd kumoportal
sudo LOCAL_SUDO=1 ./deploy/install.sh
sudo ufw allow 8090/tcp          # portal
sudo ufw allow 25/tcp            # SMTP
sudo ufw allow 587/tcp           # SMTP submission (logins)
```

The installer does the following:

* creates the system user `kumoportal`;
* copies the code to `/opt/kumoportal` and keeps data in `/var/lib/kumoportal`;
* installs and starts the `kumoportal` systemd service on port **8090** (HTTPS, self-signed certificate);
* with `LOCAL_SUDO=1`, lets the portal run commands on this machine as root, so it can manage KumoMTA locally;
* prints the running version and the first admin password.

**Updating:** `cd kumoportal && git pull && sudo LOCAL_SUDO=1 ./deploy/install.sh`, then press **Ctrl+Shift+R** in the browser. Your data in `/var/lib/kumoportal` is never touched by an update.

## 2. Log in and add the server

Open `https://<server-ip>:8090` and log in as `admin` with the printed password.

![Login](screenshots/01-login.png)

Go to **Servers → Add server**. For the machine the portal runs on, choose **This machine (local)**. For another server, enter its SSH host and user, then add the portal's SSH key (shown in **Portal settings**) to that server's `authorized_keys`. Click **Test connection**.

![Servers](screenshots/02-servers.png)

If KumoMTA is not installed yet, use **Overview → Install / upgrade**.

## 3. The complete flow at a glance

1. **IPs:** discover the IPs and give each one its own hostname.
2. **Domains:** add your sending domain and publish the DNS records (SPF, DKIM, DMARC).
3. **SMTP Users → ⚡ One user per IP:** this creates one login for each IP.
4. **Traffic shaping:** set warm-up limits for new IPs.
5. **Save**, then **Deploy**.
6. **Overview → Test all ports**, and send a test message.
7. Watch the results in **Monitor** and **Live monitor**.

## 4. Overview, and Ports & IPs

![Overview](screenshots/04-overview.png)

* **Host:** OS, KumoMTA version and service state (filled in by *Test connection*).
* **Configuration summary:** hostname, listeners, IPs, pools and DKIM domains.
* **Ports & IPs:**
  * Ports 25 and 587 are always listed. A port that is off shows an **Enable port** button.
  * For every port you see the address it listens on, who may send through it, the TLS certificate (Let's Encrypt or self-signed) and the firewall state.
  * The matrix lists every SMTP user (IP + hostname) × port. **Test all ports** logs in as each user on each port from the server itself: STARTTLS → AUTH PLAIN → MAIL FROM / RCPT TO → reset. **No email is sent.**
  * ✓ means the client settings will work. ✕ shows the failing step: `connect`, `starttls`, `auth` (wrong password), `relay`, or `password` (not stored; Reset the user). Hover over a cell to see the full message.
  * If any IP accepts mail **without** a login, a red warning appears (open-relay guard).
* **Service control:** status / start / restart / stop / queue summary / logs.
* **Send a test message:** sends through a chosen pool (and so through a chosen IP).

## 5. IPs and unique hostnames

![IPs](screenshots/05-ips.png)

* **Discover IPs** imports the addresses configured on the server. **Bulk add** takes one `IP [hostname] [name]` per line.
* **EHLO mode:**
  * *Auto* uses the IP's rDNS (PTR) name when it is forward-confirmed.
  * *Manual* uses what you type.
* A red badge **"same hostname as another IP"** means two IPs share a hostname. Every IP should have its own.
* **Assign unique hostnames…** gives each IP a name from a pattern (`mta{n}.example.com` → `mta1`, `mta2`, …). Tokens: `{n}`, `{last}` (last number of the IP), `{ip}`.

![Assign unique hostnames](screenshots/06-hostnames.png)

After assigning, a **DNS records** dialog lists what to create:

* an **A record** for each hostname pointing to its IP;
* a **PTR (rDNS)** record for each IP pointing back to the hostname, set at your server provider.

Then **Save → Deploy**, and run **Get certificate** again so the TLS certificate covers the new names.

> Adding an IP in the portal does not add it to the network card. The IP must already be configured on the server (netplan). The deploy pre-flight refuses IPs that are not on the server.

## 6. Pools: how a message picks its IP

![Pools](screenshots/07-pools.png)

A pool is a weighted group of IPs (PowerMTA's *virtual-mta-pool*). A message picks its pool in this order:

1. **SMTP user:** the pool of the user who logged in. If that user has *header override* on, a pool header can change it.
2. **Pool header:** `X-Tenant: <pool name>` on mail without a login (for example from relay hosts or the HTTP API).
3. **Default pool:** everything else.

The header name can be changed in *Listeners & settings*. It is removed before delivery.

## 7. SMTP users (one login per IP)

![SMTP users](screenshots/08-smtp-users.png)

* **⚡ One user per IP** creates a pool and a login for each IP (for example `ip-203-0-113-10`). With *hostnames* ticked, it also gives every IP a unique hostname.

![One user per IP](screenshots/09-perip-wizard.png)

* Each user row has these buttons:
  * **Show / Copy:** passwords are stored encrypted in the portal, so you can see them again later.
  * **Test:** logs in from the server.
  * **Credentials:** host, port, encryption, username and password, plus PHPMailer and `.env` snippets.
  * **Reset:** creates a new password.

![Credentials](screenshots/10-credentials.png)

* After the wizard (or with **Export new passwords** before saving), an export dialog gives you a table, CSV, MySQL `INSERT` statements and a PHPMailer example, each with the IP's own hostname. Later you can always open **Credentials** on any user.
* **Listener settings:**
  * Logins work on every SMTP port after **STARTTLS**, with **AUTH PLAIN** only. AUTH LOGIN is not supported by KumoMTA, so .NET `System.Net.Mail` cannot log in.
  * **Get certificate** requests a Let's Encrypt certificate for the hostname and all IP hostnames that point to this server. Port 80 must be open while it runs. Renewal is automatic.

## 8. Domains and DKIM

![Domains](screenshots/11-domains.png)

Open it from the left sidebar (**Domains**) or the server tab of the same name.

* **Domains – N added:** every domain you added, its DKIM selector, the DNS status, and how many mails it sent on the chosen date (received / delivered / deferred / failed / rate).
* Domains that sent mail but are **not added** are flagged *not added – not signed*. Click **Add** to fill in the form below.
* **Add a new domain:** type the domain and click **Add domain** (a new key is created), or **Import existing key…** for a domain that already has DKIM in DNS. Both are explained step by step below.
* **DNS records & keys:** the DKIM TXT record to publish, plus **Check DNS** for SPF / DKIM / DMARC.

### 8a. Add a domain manually, step by step (new key)

1. Open **Domains** (sidebar) → **Add a new domain**.
2. **Domain:** `example.com`. **Selector:** any short name, by default `sYYYYMM` (for example `s202612`). **Algorithm:** RSA-SHA256 (works everywhere). **Key size:** 2048.
3. Click **Add domain**. A job creates the key on the server and prints the DNS record:
   `s202612._domainkey.example.com  TXT  "v=DKIM1; k=rsa; p=MIIBIjANBg…"`
4. Add that TXT record at your DNS provider. Long values are split into 255-character pieces automatically by most providers.
5. Add or extend **SPF** and **DMARC** (table below).
6. Click **Check DNS**. When SPF, DKIM and DMARC are all green, click **Deploy**. From now on every mail with `From: …@example.com` is signed.

### 8b. Use an existing domain and its existing DKIM key (moving from PowerMTA / another server)

If the domain already has a DKIM record in DNS, **reuse its private key**. Then you do not touch DNS, and the old signatures stay valid.

1. **Find the selector.** It is the first part of the existing DNS record name: `k1._domainkey.example.com` → selector `k1`. Or look at a received mail: header `DKIM-Signature: … s=k1; d=example.com`.
2. **Get the private key** from the old system, for example:
   * PowerMTA: the file named in `<domain-key k1,example.com,/etc/pmta/dkim/example.com.pem>`;
   * another KumoMTA, Postfix/OpenDKIM: `/etc/opendkim/keys/example.com/k1.private` or similar;
   * an ESP: export it from their panel if they allow it. If not, create a new key (8a).

   It must look like `-----BEGIN PRIVATE KEY-----` or `-----BEGIN RSA PRIVATE KEY-----`. A key with a password (`ENCRYPTED`) must be decrypted first: `openssl pkey -in old.key -out plain.key`.
3. **Domains → Add a new domain → Import existing key…** Enter the domain and selector, paste the private key, and click **Import key**.
4. The job checks the key, installs it as `/opt/kumomta/etc/dkim/<domain>/<selector>.key` (owner `kumod`, mode 600) and prints the matching DNS record. **Compare it with the record already in DNS: the `p=` value must be identical.** If it differs, you pasted the wrong key or the wrong selector.
5. Click **Check DNS**. DKIM should show *published* and *matches key*. Then **Deploy**.

The pasted key is sent to the server only once. It is **not** saved in the portal database or in the job history (the job shows "redacted"). If a different key already exists for that selector, import stops unless you tick *Replace*, and then the old key is backed up next to it.

**Doing it by hand on the server instead** (same result):

```bash
sudo mkdir -p /opt/kumomta/etc/dkim/example.com
sudo nano /opt/kumomta/etc/dkim/example.com/k1.key          # paste the private key
sudo chown -R kumod:kumod /opt/kumomta/etc/dkim && sudo chmod 600 /opt/kumomta/etc/dkim/example.com/k1.key
openssl pkey -in /opt/kumomta/etc/dkim/example.com/k1.key -pubout | grep -v -- ----- | tr -d '\n'; echo   # public key = p= value
```

Then in the portal: **Domains → DNS records & keys → + Add existing key**, enter domain `example.com`, selector `k1`, algorithm RSA → **Save → Deploy**.

Records to publish for each sending domain:

| Type | Name | Value (example) |
|---|---|---|
| TXT | `example.com` | `v=spf1 ip4:203.0.113.10 ip4:203.0.113.11 ip4:203.0.113.12 -all` |
| TXT | `s202612._domainkey.example.com` | shown by the portal |
| TXT | `_dmarc.example.com` | `v=DMARC1; p=none; rua=mailto:dmarc@example.com` |

## 9. Bounce domains

![Bounce domains](screenshots/12-bounce.png)

These are domains KumoMTA accepts inbound mail for, such as bounce or return-path domains and feedback loops. You choose whether to relay that mail, log out-of-band bounces (OOB) and log ARF complaints.

## 10. Traffic shaping and warm-up

![Traffic shaping](screenshots/13-shaping.png)

This is the PowerMTA `<domain>` block. *default* applies to every destination, and a domain rule overrides it. Choose a **source IP** to set limits for one IP only, which is how warm-up works. Rates look like `100/s`, `2000/h` or `50000/d`. KumoMTA's built-in rules already cover Gmail, Yahoo and Outlook, so add your own only when you need a stricter limit.

The complete warm-up method, with a day-by-day schedule, is in **[WARMUP.md](WARMUP.md)**.

## 11. Listeners & settings and log cleanup

![Settings](screenshots/14-settings.png)

* **Hostname:** the main SMTP hostname.
* **SMTP listen addresses:** for example `0.0.0.0:25`.
* **Relay hosts:** IPs that may send **without** a login. Keep this to `127.0.0.1` only.
* **Pool header:** the header name used to pick a pool by name (`X-Tenant`).
* **Log cleanup:** installs a nightly cron job that deletes delivery logs older than *N* days (default 3) and policy backups older than 30 days. `0` turns it off. See [SERVER-FILES-AND-CRON.md](SERVER-FILES-AND-CRON.md).
* **Custom init.lua:** for experts. Leave it empty to use the generated policy.

## 12. Deploy

![Deploy](screenshots/15-deploy.png)

**Save** stores the config in the portal. **Deploy** writes it to KumoMTA. Every deploy is safe:

1. A lock stops two deploys from running at once.
2. A pre-flight check confirms the sending IPs exist and the ports are free.
3. The new files are validated in a staging folder (`kumod --validate`). If they are invalid, nothing changes.
4. A **restart** happens only when listeners or service settings changed (*Auto*). You can also choose *Always* or *Never*.
5. The current policy is backed up, the new files are installed, and the deploy waits until kumod is up and listening on every port.
6. If KumoMTA does not come up, the previous policy is restored and started again automatically.

![Deploy job](screenshots/16-deploy-job.png)

A deploy ends with `DEPLOY_OK`. Each deploy is kept as a version you can roll back to.

## 13. Monitor (PowerMTA-style)

**Dashboard:** the accounting log for a day, with time, IP, from, to (recipient **always masked**, e.g. `cu****12@gmail.com`), result and the remote reply. You can filter by provider and search.

![Monitor dashboard](screenshots/19-monitor-dashboard.png)

**Monitoring:** server status, the queue tables and paused queues.

![Monitoring](screenshots/20-monitor-monitoring.png)

| Column | Full name | Meaning |
|---|---|---|
| D | Delivered | messages delivered on this connection path |
| T | Temp failed (deferred) | temporary failures, will be retried |
| C | Connections | open SMTP connections right now |
| Q | Queued (ready) | messages waiting to go out now |

*Scheduled queues* lists messages waiting for a retry, by recipient domain, pool and campaign. **Raw output** shows the original `kcli queue-summary` text.

**Ribbon buttons:**

| Button | What it does |
|---|---|
| PAUSE | suspends a domain or campaign queue |
| RESUME | cancels a pause |
| DELETE | bounces the queued mail of that queue (rule expires after 20 s) |
| ALL QUEUE DELETE | bounces everything queued (rule expires after 20 s) |
| RESTART | restarts KumoMTA |
| CANCEL (red panel) | removes an active bounce rule |

**IP & Domain stats:** mails per IP, per sending domain and per recipient domain for the day. EHLO and rDNS names are intentionally **not shown** here.

![Stats](screenshots/21-monitor-stats.png)

## 14. Live monitor

![Live monitor](screenshots/25-live.png)

A separate page in the sidebar. It shows totals and a per-IP table (relayed / delayed / failed / rate) plus the latest deliveries.

* **Auto refresh** can be off, 15, 30 or 60 seconds. It works only for today and pauses while the browser tab is hidden.
* The date picker works in your own timezone.

### Public log link (no login)

To share the live log with someone who should not have a portal login, use **Live monitor → 🔗 Public link → Create public link**. You get a secret link:

```
https://<your-portal>/live_logView?key=gzsj0NfCuRh63w12pVMYgf3UXbE_a7vj
```

* The page shows totals, the per-IP table and the latest deliveries (recipients masked), with auto refresh, date and provider filters. Nothing else can be seen or changed.
* Anyone with the link can open it, so share it carefully. **Regenerate** (the old link stops working) or **Switch off** at any time.
* **Link without a port:** put Apache or nginx in front of the portal on port 443 and proxy everything to `https://127.0.0.1:8090`. The link then becomes `https://panel.example.com/live_logView?key=…`. Apache example:

```apache
<VirtualHost *:443>
    ServerName panel.example.com
    SSLEngine on
    SSLCertificateFile    /etc/letsencrypt/live/panel.example.com/fullchain.pem
    SSLCertificateKeyFile /etc/letsencrypt/live/panel.example.com/privkey.pem
    SSLProxyEngine on
    SSLProxyVerify none
    SSLProxyCheckPeerName off
    SSLProxyCheckPeerCN off
    ProxyPreserveHost On
    ProxyPass        / https://127.0.0.1:8090/
    ProxyPassReverse / https://127.0.0.1:8090/
</VirtualHost>
```

## 15. KUMO Force restart and Config check

Both are in the left sidebar.

**KUMO Force restart** is for when KumoMTA is stuck: `systemctl restart` hangs, the service shows *failed* or *start request repeated too quickly*, or a deploy never finishes. It runs these steps:

1. stops a hung portal deploy and cancels stuck systemd jobs;
2. kills kumod (SIGKILL). Queued mail is safe in the spool;
3. runs `reset-failed`;
4. validates the policy. If the live policy is broken, it restores the newest backup that validates;
5. starts KumoMTA and waits until it is listening.

![Force restart](screenshots/26-force.png)

![Force restart job](screenshots/27-force-job.png)

**Config check** is read-only. It checks that:

* the policy files are present and match the portal;
* the DKIM keys and TLS certificate exist;
* the sending IPs are on the interface;
* kumod is listening on every port;
* the live policy validates.

![Config check](screenshots/29-config-job.png)

The result is one of:

* `CONFIG_OK`: everything is fine;
* *files differ*: the config on the server is valid but older than the portal's. Click **Deploy**;
* *N problem(s)*: see the lines marked `MISSING` or `INVALID`.

## 16. Console, Security check and job history

![Console](screenshots/17-console.png)

The Console has one-click commands (status, queue summary, ports, disk, latest log lines and more) and a command box. **Security check** checks OpenSSH against known CVEs, the SSH settings, the firewall, open relay and file permissions, and prints PASS / WARN / FAIL with fixes. See [SECURITY.md](SECURITY.md). Every command runs as a **job** with live output, and the job is kept in **Job history** for 30 days. Scripts that contain passwords are stored redacted.

![Jobs](screenshots/23-jobs.png)

## 17. Portal settings

![Portal settings](screenshots/24-portal-settings.png)

Here you manage:

* **Portal users:** *admin* can change anything; *viewer* is read-only;
* your own password;
* the portal's SSH public key;
* the **Audit log** of every change, deploy and command.

## 18. SMTP settings for applications

| Setting | Value |
|---|---|
| Host | the user's hostname (e.g. `mta1.example.com`), or its IP |
| Port | 587 (recommended), 25, or any port you enabled (e.g. 2525) |
| Encryption | **STARTTLS** (not SSL/465, not None) |
| Authentication | on, **AUTH PLAIN** |
| Username / password | from **SMTP Users → Credentials** |

PHPMailer:

```php
$mail->isSMTP();
$mail->Host       = 'mta1.example.com';
$mail->Port       = 587;
$mail->SMTPSecure = PHPMailer::ENCRYPTION_STARTTLS;
$mail->SMTPAuth   = true;
$mail->AuthType   = 'PLAIN';
$mail->Username   = 'ip-203-0-113-10';
$mail->Password   = '...';
```

## 19. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `550 5.7.1 relaying not permitted` | The client did not log in. Use Encryption = STARTTLS and turn authentication on. Without TLS, KumoMTA does not offer AUTH. |
| `535` authentication failed | Wrong password, or the user was reset. Copy the current one from **Credentials**. |
| Certificate "untrusted" / UntrustedRoot | The client is testing by IP (the certificate is for the hostname), or the client's CA bundle is old. Use the hostname, update `ca-certificates`, or run **Get certificate**. |
| `551 Administrator bounced` | A DELETE / ALL QUEUE DELETE rule is still active. Open **Monitor → Monitoring** and click **CANCEL** in the red panel. |
| Deploy says *port already used* | Another program (postfix, exim) holds the port. Stop it, or choose another port. |
| *start request repeated too quickly* / restart hangs | Use **KUMO Force restart**. |
| Changes do not seem to apply | Run **Config check**. If it reports *files differ*, Deploy. |
| Page shows an old version | Press Ctrl+Shift+R. If the banner says the service runs an old version: `systemctl restart kumoportal`. |
| Mail never leaves on port 25 | Your provider blocks outbound port 25. Test with `nc -vz gmail-smtp-in.l.google.com 25`. |
