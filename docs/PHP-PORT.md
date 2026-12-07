# php-port: KumoPortal backend in PHP (+ a small Rust agent)

This branch rebuilds the **backend** of KumoPortal in PHP 8. The goal is the **exact same result** as the Python version: the same screens, the same API and the same generated KumoMTA files. A small **Rust** program takes over the one job PHP is bad at, which is running long, root-level tasks.

The Python version on `main` stays the production version until this branch passes every check below.

## Why this shape

| Need | Problem in plain PHP | Solution |
|---|---|---|
| Same UI | none | **Reuse `kumoportal/static/` unchanged.** The PHP backend serves the same JSON API |
| Same KumoMTA files | PHP and Python format strings differently | `php/src/Generator.php` is a line-by-line port, checked **byte-for-byte** by `php/tests/parity.py` |
| Deploy / restart / certificate (30 s – 10 min, needs root) | PHP-FPM requests time out and run as `www-data` | **`kumoagent` (Rust, root, systemd)** runs the jobs. PHP only drops a script into a spool folder and reads the output file |
| Same bash scripts | none | The scripts in `scripts.py` are plain bash text, so they are copied into `php/src/Scripts.php` as-is |
| Same database | none | PHP uses the same SQLite schema (`/var/lib/kumoportal/portal.db`). Switching between Python and PHP needs no migration |

```
Browser (same app.js) ──HTTPS──> nginx/Apache + PHP-FPM (www-data)
                                   php/public/index.php  → Router → Api
                                   Generator.php (validate + render policy)
                                   Store.php (SQLite, same schema)
                                   Jobs.php  ── writes ──> /var/lib/kumoportal/agent/queue/<id>.sh
                                                         ▲
kumoagent (Rust, root) ── runs bash, streams ──> agent/out/<id>.log, <id>.exit
```

### Why Rust for the agent

* It runs as **root**, so it must be small, simple and memory-safe. It is about 200 lines, uses only the standard library and has no crates.
* It is one static binary (~370 KB) with nothing to install and no interpreter.
* Built-in safety:
  * it only accepts job files owned by the portal user;
  * job ids must be digits only;
  * it runs at most 4 jobs in parallel;
  * timeouts and cancel kill the whole process group.

## Status

| Part | File | Status |
|---|---|---|
| Config validation + policy rendering | `php/src/Generator.php` | ✅ done. **8/8 parity fixtures byte-identical** (`python3 php/tests/parity.py`) |
| Job runner | `agent/` (Rust) | ✅ done and tested: success, exit code, timeout (124), cancel (130), invalid ids ignored |
| systemd unit for the agent | `agent/kumoagent.service` | ✅ |
| Store (SQLite, same schema) | `php/src/Store.php` | ⏳ next |
| Auth (login, sessions, CSRF header, roles) | `php/src/Auth.php` | ⏳ |
| Router + API endpoints (same URLs and JSON as `app.py`) | `php/public/index.php`, `php/src/Api.php` | ⏳ |
| SecretBox (same encrypted format `v1:` so stored passwords keep working) | `php/src/SecretBox.php` | ⏳ |
| Bash scripts (deploy, force restart, config check, port check, …) | `php/src/Scripts.php` | ⏳ copy from `scripts.py` |
| Log reader (`maillog`) | `agent` subcommand `kumoagent maillog` (Rust) | ⏳. Faster than Python on big log days |
| Installer (nginx/Apache vhost, PHP-FPM pool, agent service) | `deploy/install-php.sh` | ⏳ |
| API parity test (same requests to both backends, compare JSON) | `php/tests/api_parity.py` | ⏳ |

## Phases

1. **Core (done):** Generator + agent + parity test.
2. **API:** Store, Auth, SecretBox, Router and the endpoints for login, servers, config, preview, deploy and jobs. After this, the UI works for the main flow.
3. **Operations:** every other endpoint (monitor, queue actions, SMTP users, DKIM, certificates, port check, config check, force restart, log cleanup).
4. **Logs in Rust:** `kumoagent maillog` replaces `remote/maillog.py`.
5. **Switch:** `install-php.sh`, run both versions side by side on another port, compare, then switch.

## Rules for this branch

* Any change to `generator.py` on `main` must be ported to `Generator.php` in the same PR, with `php/tests/parity.py` passing.
* Keep the API URLs and JSON shapes identical, because the UI is shared.
* PHP 8.1+ only, with no Composer packages in the core (PDO SQLite, OpenSSL and sodium are built in).
* Rust is standard library only (`cargo build --release --offline` must work).

## Build and test

```bash
python3 php/tests/parity.py                    # PHP vs Python generator, must print 8/8 identical
cd agent && cargo build --release --offline    # → agent/target/release/kumoagent
sudo install -m 0755 agent/target/release/kumoagent /usr/local/bin/
sudo install -m 0644 agent/kumoagent.service /etc/systemd/system/ && sudo systemctl enable --now kumoagent
```
