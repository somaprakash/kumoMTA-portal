# KumoPortal: a web control panel for KumoMTA

KumoPortal is a PowerMTA-style management UI for [KumoMTA](https://docs.kumomta.com/). You manage sending IPs, IP pools, tenant routing, DKIM, inbound domains and traffic shaping in a browser. The portal turns those settings into KumoMTA policy files and pushes them to your servers over SSH. It also has a console for running commands on those servers.

* **No dependencies.** It needs only Python 3.8 or newer from the standard library, plus the `ssh`, `ssh-keygen` and `openssl` commands that come with Linux. There is no pip install and no build step.
* **Several servers.** You can manage any number of KumoMTA hosts over SSH. The portal can also manage the machine it runs on ("local" mode).
* **Safe deploys.** Before each deploy the portal backs up the policy files, then checks the new config with `kumod --validate`. If that check fails, or KumoMTA does not come back up after the restart, the old files are put back automatically. Every deploy is kept as a version you can roll back to.

## PowerMTA → KumoMTA mapping

| PowerMTA | KumoPortal / KumoMTA | Generated file |
|---|---|---|
| `<virtual-mta>` + `smtp-source-host` | **IPs** tab (egress source: IP + EHLO domain) | `sources.toml` |
| `<virtual-mta-pool>` | **Pools** tab (weighted IP pool) | `sources.toml` |
| `x-virtual-mta` header | **Tenants** (`X-Tenant: name` → pool) | `queues.toml` |
| `<domain>` blocks (max-smtp-out, max-msg-rate) | **Traffic shaping** tab (per domain, optionally per IP) | `shaping.toml` |
| `<domain-key>` | **DKIM** tab (generates the key on the server and shows the DNS record) | `dkim_data.toml` + keys |
| `<smtp-listener>`, `<source>` relay rules | **Listeners & settings** | `init.lua` |
| Bounce / FBL domains | **Domains** tab | `listener_domains.toml` |
| `pmta show queues`, `pmta reload`, etc. | **Console** quick commands (`kcli`, `systemctl`, logs) | n/a |

The generated `init.lua` uses KumoMTA's own `policy-extras` helpers: sources, queue, dkim_sign, listener_domains and shaping, with TSA automation optional. If you need full control, paste your own policy into **Listeners & settings → Custom init.lua**. The TOML files are still generated, so your policy can keep using them.

## Quick start (try it out)

```bash
unzip kumoportal.zip && cd kumoportal
python3 -m kumoportal --port 8090 --self-signed
# The first run prints the admin password and saves it to ~/.kumoportal/initial_admin_password.txt
```

Open `https://<portal-host>:8090` and log in as `admin`.

## Production install (systemd)

```bash
sudo apt install -y python3 openssh-client openssl        # or: dnf install python3 openssh-clients openssl
sudo ./deploy/install.sh                                  # manage remote servers over SSH
sudo LOCAL_SUDO=1 ./deploy/install.sh                     # also manage KumoMTA on this same machine
```

This installs the portal into `/opt/kumoportal` and keeps its data in `/var/lib/kumoportal`. That data is the SQLite database, the portal's SSH key and the TLS certificate. The service runs as the `kumoportal` user on port 8090 with a self-signed certificate. To use a real certificate, edit `ExecStart` in the unit file and pass `--cert /path/fullchain.pem --key /path/privkey.pem`. You can also bind the portal to `127.0.0.1` and put nginx or Caddy in front of it.

Lost the admin password? Reset it with:
`sudo -u kumoportal python3 -m kumoportal --data /var/lib/kumoportal --reset-admin-password 'NewPass123!'` (run it from `/opt/kumoportal`).

## Connecting a KumoMTA server

1. In the portal, open **Portal settings** and copy the portal's SSH public key.
2. On the KumoMTA server, add that key to `~/.ssh/authorized_keys` for the SSH user:
   ```bash
   mkdir -p ~/.ssh && echo 'ssh-ed25519 AAAA… kumoportal' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
   ```
   Use `root`, or a user with passwordless sudo and tick **Use sudo** for the server.
3. Go to **Servers → Add server**, then click **Test connection**.
4. If KumoMTA isn't installed yet, go to **Overview → Install / upgrade**. This adds the official repo for Ubuntu 20/22/24, Rocky/RHEL/Alma 8–9 or Amazon Linux 2/2023, then installs and enables `kumomta` and, optionally, `kumo-tsa-daemon`.

Commands are sent over SSH with `BatchMode` (key authentication only). The first time the portal connects to a host, it stores that host's key in `<data>/known_hosts`. Any later change to the host key is rejected.

## Typical workflow

1. **IPs:** use *Discover IPs on server* to import the addresses bound to the host, or use *Bulk add* (`IP ehlo-domain name`, one per line). Set an EHLO domain that matches each IP's PTR record. After saving, click *Check rDNS* to see PTR and FCrDNS status.
2. **Pools & Tenants:** group the IPs into weighted pools. Pick a default pool. Map tenants to pools, then send mail with the header `X-Tenant: <tenant>`.
3. **DKIM:** generate a key for each sending domain and publish the TXT record the portal shows you.
4. **Traffic shaping:** set limits per destination, with presets for gmail, yahoo and outlook. Choose a *Source IP* to add warm-up limits for a single IP.
5. Click **Save config**, then go to **Deploy**. Review the diff against the last successful deploy, then click *Deploy to server*.
6. **Overview → Send a test message**, then check the delivery with **Console → Latest delivery log lines**.

## SMTP users (PowerMTA `<smtp-user>` equivalent)

On the **SMTP Users** tab, apps such as PHPMailer log in with a username and password on port 587. Each user sends through its own IP pool.

* KumoMTA supports **AUTH PLAIN over STARTTLS only**. AUTH LOGIN is not supported, so set `$mail->AuthType = 'PLAIN'` in PHPMailer.
* Port 587 has no IP-based relay, so every client on it must log in. Port 25 keeps its "Relay hosts" behaviour. Don't add an authenticating app's IP to Relay hosts, or it will never be asked to log in.
* **Header override:** if a user has this ticked, they can send one message through another pool by adding `X-Tenant: <tenant or pool name>`. If it's not ticked, the user is locked to its own pool.
* Passwords are stored as salted SHA-256 hashes, both in the portal and in `init.lua`, which is installed with mode 0640. Copy a generated password before you save, because it can't be shown again.
* **TLS:** leave the certificate empty to use KumoMTA's automatic self-signed certificate. Apps must then allow self-signed certificates, and the PHPMailer snippet in the tab shows how. To get a trusted certificate, click **Get certificate**. This uses Let's Encrypt and needs the hostname's A record pointing at the server and port 80 open. Then deploy.
* Use **Test a login** to check a user from the server itself. The password isn't saved in the job history.

## Monitor (PowerMTA-style console)

The **Monitor** tab works like the PowerMTA management console:

* **Dashboard** is the accounting log for a chosen date, read from KumoMTA's logs in `/var/log/kumomta`. It shows the IP used, the sender, the recipient, the result (relayed / delayed / failed) and the remote server's reply. You can filter by provider, search, and mask recipients.
* **Monitoring** shows server status, top queues (`kcli queue-summary`) and the list of paused queues.
* **IP & Domain stats** shows how many mails each IP delivered, deferred and failed that day, plus totals per sending domain and per recipient domain.
* The ribbon buttons map to KumoMTA commands:

  | Button | KumoMTA command |
  |---|---|
  | PAUSE | `kcli suspend` (24h) |
  | RESUME | cancels the suspension through the admin API |
  | DELETE | `kcli bounce` for a domain, tenant or campaign |
  | ALL QUEUE DELETE | `kcli bounce --everything` |
  | RESTART | restarts KumoMTA |
  | SHOW TOP QUEUES | `kcli queue-summary` |

The server needs `python3` and `zstd`. Both are present on standard installs.

## One SMTP user per IP (sending from a MySQL credentials table)

Go to **SMTP Users → ⚡ One user per IP**. For every IP, this creates a pool that contains only that IP, plus a login locked to it, e.g. `ip-203-0-113-10`. Then download the CSV, or copy the MySQL SQL (`smtp_servers` table) and the PHPMailer example. Your app chooses the outgoing IP by logging in with that IP's user. Copy the passwords before saving, because they can't be shown again. Then Deploy.

## Automatic rDNS

On the **IPs** tab, **Detect rDNS & save** looks up the PTR record for every IP and checks it is forward-confirmed (FCrDNS). For IPs in **Auto** mode, it sets the EHLO to the PTR name, then saves. This runs automatically for IPs added with Discover or Bulk add. Typing an EHLO yourself switches that IP to **Manual**.

## Roles, security and audit

* There are two roles. **admin** can change anything and run commands. **viewer** is read-only, but can still run status and log commands.
* Passwords are stored as PBKDF2-SHA256 hashes. Sessions use an HttpOnly, SameSite=Strict cookie, plus a custom-header CSRF check. Repeated failed logins from the same IP are blocked for a while.
* Every change, deploy and console command is written to the **Audit log** (Portal settings).
* The console runs any shell command on the target host as the configured user. Give admin accounts only to people you would trust with root on your MTAs. Keep the portal behind TLS and a firewall or VPN where you can.

## Layout

```
kumoportal/
  app.py        HTTP server, JSON API, auth, routing
  store.py      SQLite (users, sessions, servers, versions, jobs, audit)
  executor.py   local/SSH execution + background job runner with live output
  generator.py  config model validation + TOML/Lua rendering
  scripts.py    install / deploy (backup → validate → restart → auto-rollback) / DKIM / actions
  static/       single-page UI (vanilla JS, no CDN)
deploy/         systemd unit + install script
tests/          python3 -m unittest discover -s tests   (needs Python 3.11+ for tomllib)
```

## API (JSON; the UI uses the same endpoints)

`POST /api/login` · `GET/POST /api/servers` · `GET/PUT/DELETE /api/servers/{id}` · `POST /api/servers/{id}/test` ·
`GET /api/servers/{id}/ips` · `POST /api/servers/{id}/ptr` · `GET/PUT /api/servers/{id}/config` · `POST /api/servers/{id}/preview` ·
`POST /api/servers/{id}/deploy` · `GET /api/servers/{id}/versions` · `POST /api/servers/{id}/versions/{v}/rollback` ·
`POST /api/servers/{id}/install` · `POST /api/servers/{id}/actions/{name}` · `POST /api/servers/{id}/exec` ·
`POST /api/servers/{id}/dkim/generate` · `POST /api/servers/{id}/test-send` · `GET /api/jobs[/{id}?offset=n]`

Every request except GET must send the header `X-Requested-With: kumoportal`.

## Notes

* The portal owns the six policy files it writes under `/opt/kumomta/etc/policy/`. If you edit those files by hand on the server, the next deploy overwrites them. A backup of each previous set is kept in `/opt/kumomta/etc/policy-backups/` (the last 20).
* Adding an IP in the portal doesn't bind it to a network interface. The IP must already be configured on the host. The Console has a snippet for a temporary `ip addr add`.
* Check that outbound port 25 is open on your provider. Use the Console snippet *Port 25 egress test*.
