# Fixes applied (PHP version, branch `php-ported-version`)

Each row links to its GitHub issue (closed, with the fix described there). This page lists the problems found while running KumoPortal on a live server, and what the portal now does about each one. All IPs and domains here are examples.

## 2.0.0 — 2026-12-15

| # | Problem seen | Cause | Fix in the portal | What you do |
|---|---|---|---|---|
| [#1](https://github.com/somaprakash/kumoMTA-portal/issues/1) | Port check on 587 failed with `SSL: WRONG_VERSION_NUMBER`, and the journal showed `KeySource failed to load ... /etc/letsencrypt/live/<domain>/privkey.pem: Permission denied`. | `/etc/letsencrypt/live` is readable only by root. KumoMTA runs as `kumod`, so it could not load the TLS key and STARTTLS failed. | **Deploy** detects certificate paths under `/etc/letsencrypt/`. It then: <ul><li>copies the certificate to `/opt/kumomta/etc/tls/<domain>.crt` and `.key`, owned by `kumod` (key mode 600);</li><li>switches the paths in the portal;</li><li>installs `/etc/letsencrypt/renewal-hooks/deploy/kumomta-<domain>.sh` so the copy is refreshed and KumoMTA restarted after every renewal.</li></ul> **Config check** shows `NO-READ` when kumod cannot read the key or certificate. **Let's Encrypt** (SMTP Users) always writes the copy kumod can read. | Click **Deploy**. |
| [#2](https://github.com/somaprakash/kumoMTA-portal/issues/2) | Port check reported an open relay on port 25. | `relay_hosts` contained a whole range (`x.x.x.0/24`). Every machine in that range may relay mail through the server. | **Deploy** and **Config check** print a WARNING for any `relay_hosts` entry wider than one IP (`127.x` is ignored). The portal does not change it for you, because you choose which IPs may relay. | In **Listeners & settings**, replace the range with your own IPs as `/32`, then **Deploy**. |
| [#3](https://github.com/somaprakash/kumoMTA-portal/issues/3) | Let's Encrypt standalone could not use port 80 while Apache was running. | certbot `--standalone` needs port 80 free. | Requesting a certificate stops Apache / httpd / nginx with certbot pre/post hooks and starts it again afterwards. Renewals use the same hooks. | Nothing. |
| [#4](https://github.com/somaprakash/kumoMTA-portal/issues/4) | The portal at `http://<ip>:8090` did not open from outside. | The IP was not on any network interface, and the portal needed its own port. | The portal is served by **Apache at `/kumoportal/` on 80/443**, so no port 8090 is needed. The new **IP tunnel** tab adds IPs to a device and keeps them after reboot (`kumoportal-ips.service`). | Use `http(s)://<server>/kumoportal/`. Add missing IPs in **IP tunnel**. |
| [#5](https://github.com/somaprakash/kumoMTA-portal/issues/5) | Ports had to be opened one by one with ufw commands. | No firewall setup in the portal. | New **Firewall** tab. In one click it: <ul><li>opens SSH (port detected on the server, always first);</li><li>opens the SMTP listener ports, 80 and 443, plus any extra ports you type;</li><li>blocks all other incoming traffic and enables ufw (installed if missing) or uses firewalld if it is active.</li></ul> KumoMTA API 8000 and TSA 8008 stay closed from outside. | Server → **Firewall** → **Set up firewall**. |
| [#6](https://github.com/somaprakash/kumoMTA-portal/issues/6) | The Firewall tab could fail to load ("Could not read the firewall") when the `ss` command was missing. | The status script returned the last command's error code. | The status script now always ends cleanly. | Nothing. |
| [#7](https://github.com/somaprakash/kumoMTA-portal/issues/7) | The journal showed `kumo-tsa-daemon` on 8008 refusing connections. | The TSA daemon was not enabled. | **Install** enables it, and **Service status** lists it. | `systemctl enable --now kumo-tsa-daemon` if it is still off. |
| [#8](https://github.com/somaprakash/kumoMTA-portal/issues/8) | live_logView showed `Cannot read /var/log/kumomta - give the web server read access`. | Apache runs PHP as `www-data`, but `/var/log/kumomta` belongs to `kumod`. `install.sh` gave read access only if the log folder already existed during install, so a folder created later (or an older KumoMTA install) stayed unreadable. | <ul><li>`install.sh` creates `/var/log/kumomta` (owned by kumod) if it is missing, applies the read-only ACL, and then checks that `www-data` can really read it.</li><li>**Install** and **Deploy** in the portal apply the same ACL every time (and install the `acl` package if missing), so it fixes itself.</li><li>The live_logView error now says exactly what is wrong (folder missing vs no permission) and prints the command to fix it.</li></ul> | Click **Deploy** in the portal, or run `sudo bash install.sh` again. Manual fix: `sudo setfacl -R -m u:www-data:rX /var/log/kumomta && sudo setfacl -d -m u:www-data:rX /var/log/kumomta` |

## How to update a server

```bash
cd kumoMTA-portal            # your clone of branch php-ported-version
git pull
sudo bash install.sh
```

Then press **Ctrl+Shift+R** in the browser. Use **Firewall → Set up firewall**, then **Deploy**, then **Config check**.
