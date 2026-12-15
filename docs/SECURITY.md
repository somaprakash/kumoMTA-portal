# Security hardening

A mail server with a web panel that can run commands as root is an attractive target. Follow this page once after installing, then run the **Security check** every week.

## 1. Run the security check

From the portal, open **Console → Security check**. From the server, run:

```bash
sudo bash /opt/kumoportal/kumoportal/remote/security-check.sh
```

It is **read-only** and prints `PASS / WARN / FAIL`, with the exact command to fix each problem. It checks:

| Area | What is checked |
|---|---|
| Updates | pending **security** updates, unattended-upgrades on, reboot required |
| OpenSSH | package version against the patched versions for **CVE-2024-6387 "regreSSHion"** (unauthenticated remote root) and **CVE-2025-26465 / CVE-2025-26466** (MitM / pre-auth DoS); newer openssh package available |
| SSH config | password login, root login, MaxAuthTries, X11 forwarding |
| Brute force | fail2ban running |
| Firewall | ufw/firewalld active, portal 8090 open to everyone, KumoMTA API 8000 / TSA 8008 / MySQL 3306 listening publicly |
| KumoMTA | `init.lua` permissions, open-relay `relay_hosts`, DKIM key permissions |
| Portal | data folder 700, `secret.key` 600, service runs as the unprivileged `kumoportal` user |

## 2. OpenSSH: avoid the known CVEs

OpenSSH is the most attacked service on any server. The serious bugs of the last years:

| CVE | What it allows | Patched package (Ubuntu) |
|---|---|---|
| **CVE-2024-6387** "regreSSHion" | remote code execution as **root** with no login (race condition in sshd) | 22.04: `1:8.9p1-3ubuntu0.10` · 24.04: `1:9.6p1-3ubuntu13.3` · 20.04: not affected |
| **CVE-2025-26465** | man-in-the-middle against the ssh **client** when `VerifyHostKeyDNS` is on | 22.04: `1:8.9p1-3ubuntu0.11` · 24.04: `1:9.6p1-3ubuntu13.8` · 20.04: `1:8.2p1-4ubuntu0.12` |
| **CVE-2025-26466** | pre-auth CPU/memory denial of service | 24.04: `1:9.6p1-3ubuntu13.8` · 22.04: not affected |

Sources: [Ubuntu CVE-2024-6387](https://ubuntu.com/security/CVE-2024-6387), [Ubuntu CVE-2025-26465](https://ubuntu.com/security/CVE-2025-26465), [Ubuntu CVE-2025-26466](https://ubuntu.com/security/CVE-2025-26466), [OpenSSH 9.9p2 release notes](https://www.openssh.com/txt/release-9.9p2).

Ubuntu **backports** fixes, so the upstream version number (8.9p1) stays the same while the package revision changes. Always compare the **package** version, not `ssh -V`:

```bash
dpkg-query -W openssh-server                 # e.g. 1:8.9p1-3ubuntu0.13  → OK on 22.04
sudo apt update && sudo apt install --only-upgrade -y openssh-server openssh-client
```

New CVEs appear every year. **Automatic security updates** are the real protection:

```bash
sudo apt install -y unattended-upgrades && sudo dpkg-reconfigure -plow unattended-upgrades
```

## 3. Harden SSH (5 minutes)

**First** make sure your SSH key works in a second terminal, so you do not lock yourself out. Then create `/etc/ssh/sshd_config.d/99-hardening.conf`:

```
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
MaxAuthTries 3
LoginGraceTime 30
X11Forwarding no
AllowTcpForwarding no
```

```bash
sudo sshd -t && sudo systemctl reload ssh     # test the config, then apply
sudo apt install -y fail2ban && sudo systemctl enable --now fail2ban
```

Optional:

* move SSH to another port (fewer bot logs, not real security);
* allow SSH only from your office or VPN IP with `ufw allow from <IP> to any port 22`.

## 4. Firewall

```bash
sudo ufw default deny incoming
sudo ufw allow OpenSSH                              # or: ufw allow from <YOUR-IP> to any port 22
sudo ufw allow 25/tcp
sudo ufw allow 587/tcp                              # and 2525 if you enabled it
sudo ufw allow 80,443/tcp   # portal (Apache, /kumoportal/) - use HTTPS and a strong admin password
sudo ufw allow 80/tcp                               # only needed while Let's Encrypt runs
sudo ufw enable
```

Never open **8000** (KumoMTA HTTP API: anyone could inject mail) or **8008** (TSA).

## 5. Portal

* Use strong admin passwords and give **admin** only to people you would trust with root, because the Console runs commands as root. Everyone else gets **viewer**.
* Keep the portal behind the firewall or a VPN. If it must be public, put it behind nginx with a real certificate and HTTP basic auth or an IP allow-list.
* Back up `/var/lib/kumoportal` (it contains `secret.key`). Anyone with that folder can read the stored SMTP passwords, so keep backups private.
* Review **Portal settings → Audit log** from time to time.

## 6. Mail-specific

* **Never** add `0.0.0.0/0` or a public range to *Relay hosts*. That makes an open relay, and you will be blacklisted within hours. Run **Overview → Test all ports**: it warns when relaying without login is possible.
* One SMTP user per application or customer. **Reset** a user immediately if its password leaks.
* Rotate DKIM keys yearly: add a new selector, publish it, deploy, then remove the old one.
* Watch the Live monitor for sudden volume. A leaked SMTP password shows up as a spike.

## 7. Checklist

| ✓ | Item |
|---|---|
| ☐ | `apt upgrade` done, unattended-upgrades on |
| ☐ | openssh-server at or above the patched version (security check PASS) |
| ☐ | SSH: keys only, root without password, fail2ban running |
| ☐ | ufw active: 22 (restricted), 25, 587 open; 80/443 for the portal (HTTPS); 8000/8008 closed |
| ☐ | Relay hosts = `127.0.0.1` only; "Test all ports" shows no open-relay warning |
| ☐ | Strong admin passwords, viewers for everyone else |
| ☐ | Daily backup of `/var/lib/kumoportal` (see [SERVER-FILES-AND-CRON.md](SERVER-FILES-AND-CRON.md)) |
| ☐ | Weekly security check (cron) reviewed |
