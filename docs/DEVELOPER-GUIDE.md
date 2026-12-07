# KumoPortal developer guide

This guide is for developers who want to work on KumoPortal: how the code is organised, how to run it locally, how to add a feature, how to test it, and how changes get from a laptop to the production server.

---

## 1. Design rules (read first)

1. **No dependencies.** Python 3.8+ standard library only. The browser side is vanilla JS with no build step and no CDN. A server needs nothing but `python3`.
2. **Keep what works.** Change only the code a fix needs, and don't rewrite working parts.
3. **The live config is sacred.** Anything that changes KumoMTA must validate first, back up, and roll back on failure (see `scripts.deploy`).
4. **Secrets never leave the server in clear text.** They never go into Git, the job history, screenshots or logs.
5. **No real data in the repo.** Use `203.0.113.0/24` (documentation IPs), `example.com`, and demo passwords in tests, docs and screenshots.
6. **Version in two places.** `VERSION` in `kumoportal/app.py` and `UI_VERSION` in `kumoportal/static/app.js` must always match. The UI shows a banner when they differ.

## 2. Code map

```
kumoportal/
  __main__.py        python3 -m kumoportal → app.main()
  app.py             HTTP server (ThreadingHTTPServer), JSON API, auth, routing, all endpoints
  store.py           SQLite: users, sessions, servers (config JSON), versions, jobs, audit
  executor.py        runs bash locally or over SSH; JobManager = background jobs with live output
  generator.py       config model: normalize() validates; render_*() write init.lua + TOML files
  scripts.py         bash scripts sent to the server: install, deploy, force_restart, config_check,
                     port_check, letsencrypt, log_retention, monitor, queue_action, test_send, …
  secretbox.py       encrypt/decrypt SMTP passwords (HMAC-SHA256 stream + tag, key in data dir)
  remote/maillog.py  runs ON the KumoMTA server: reads zstd logs, returns JSON (stats + rows)
  static/
    index.html       shell page
    app.js           whole UI: router, h() element builder, every tab/page
    style.css        styles (PMTA-like ribbon, tables, badges)
deploy/
  install.sh         installs/updates the service (/opt/kumoportal, /var/lib/kumoportal)
  kumoportal.service systemd unit
tests/test_portal.py unit tests (python3 -m unittest)
docs/                guides, screenshots, PDF
```

## 3. How a request flows

```
Browser (app.js)  --fetch /api/...  (header X-Requested-With: kumoportal) -->  app.py Handler
   app.py route  --> validates input, loads server row from store.py
                 --> generator.normalize(config)            (pure Python, no I/O)
                 --> scripts.<something>(...)  -> bash text
                 --> JobManager.submit(server, kind, title, script)
                        executor: bash -c  (local)  or  ssh host bash  (remote), sudo if set
                        output streamed into the jobs table
Browser opens openJob(id) -> polls /api/jobs/{id}?offset=n -> shows live output
```

* **Config** lives as JSON in `servers.config`. The UI edits a copy and sends it back with `PUT /api/servers/{id}/config`. On the way in it goes through `merge_secrets` → `_encrypt_new_passwords` → `normalize`. On the way out, `public_config` hides the secrets.
* **Deploy:** `generator.render_all(cfg)` returns `{path: content}` for the six policy files. `scripts.deploy()` wraps them in a safe script: lock → pre-flight → staging validation → restart decision → backup → install → wait for the ports → rollback on failure → `DEPLOY_OK`.
* **Remote helpers** such as `remote/maillog.py` are embedded into the script (base64) and run with `python3` on the server, so nothing has to be installed there.

## 4. Run it locally

```bash
git clone https://github.com/<owner>/kumoMTA-portal.git && cd kumoMTA-portal
python3 -m kumoportal --data /tmp/kp-dev --reset-admin-password 'DevPass123!'
python3 -m kumoportal --data /tmp/kp-dev --host 127.0.0.1 --port 8090
# open http://127.0.0.1:8090  (add --self-signed for HTTPS)
```

To try the UI without a real KumoMTA, add a server in **local** mode and put small stub programs earlier in `PATH`: fake `systemctl`, `ss`, `ip`, and `/opt/kumomta/sbin/kumod`/`kcli` that print sample output. Deploy, monitor, force restart and config check then run end to end. Never test against the production server from a development branch.

## 5. Adding a feature: worked example

Say you want a new one-click server check called "Disk report".

1. **Script** (`scripts.py`): add a function that returns bash. Start with `PREAMBLE` if it needs root. Use `q()` to quote every value that comes from a user. Print a clear success marker (for example `DISK_OK`).
2. **Endpoint** (`app.py`, inside `routes()`):
   ```python
   @r("POST", S + "/disk-report", role="admin")
   def disk_report(req, user, sid):
       s = self._server(sid)
       jid = self.jobs.submit(s, "disk", "Disk report", scripts.disk_report(), user["username"], timeout=120)
       self.store.audit(user["username"], "disk_report", {"server": s["name"]})
       return {"job_id": jid}
   ```
   If the script contains a password, pass `stored_script="(redacted)"`.
3. **UI** (`static/app.js`): add a button that calls `api('POST', \`/api/servers/${id}/disk-report\`, {})` and then `openJob(r.job_id, (job, fullText) => …)` to show and parse the result.
4. **Test** (`tests/test_portal.py`): at least check that the script passes `bash -n` and contains its success marker.
5. **Version and changelog:** bump `VERSION` and `UI_VERSION`, and add an entry at the top of `CHANGELOG.md`.

UI helpers you will use:

| Helper | Use |
|---|---|
| `h(tag, attrs, ...children)` | builds DOM elements (no framework) |
| `api(method, url, body)` | fetch with JSON and the CSRF header; throws on error |
| `act(fn)` | runs an async call and shows any error as a toast |
| `openJob(id, onDone)` | live job output dialog. `onDone(job, fullText)` runs when it finishes |
| `S.cfg`, `markDirty()`, `renderTab()` | current server config, mark it unsaved, redraw the tab |
| `isAdmin()` | hides admin-only buttons from viewers |

## 6. Tests and checks before every push

```bash
python3 -m unittest discover -s tests -q        # must print OK (Python 3.11+ needed for tomllib tests)
node --check kumoportal/static/app.js           # JS syntax (if node is installed)
python3 -c "import kumoportal.app"              # import check
grep -rIn "<real IP prefix>\|<real domain>" .   # must find nothing
```

For UI changes, click through the changed screen in a browser, or use a Playwright script against a local portal. Look at the browser console: there must be no errors.

## 7. Git workflow for the team

```
main  ──●───────●──────────●───   (always deployable; tagged releases v1.4.3, v1.4.4 …)
         \     /  \        /
feature/x ●──●     fix/y ●
```

1. **Get access:** the repo owner adds you under **Settings → Collaborators** (private repo).
2. **Branch** from the latest `main`:
   ```bash
   git checkout main && git pull
   git checkout -b feature/short-name        # or fix/short-name
   ```
3. **Commit small and clear:**
   ```bash
   git add -A && git commit -m "Monitor: add disk report button"
   ```
4. **Push and open a Pull Request:**
   ```bash
   git push -u origin feature/short-name
   ```
   On GitHub, choose **Compare & pull request**. In the PR, say what changed, how you tested it, and include a screenshot for UI changes (demo data only).
5. **Review:** at least one other person approves. The tests must pass.
6. **Merge** with *Squash and merge*, then delete the branch.
7. **Release** (maintainer):
   ```bash
   git checkout main && git pull
   # VERSION / UI_VERSION / CHANGELOG already bumped in the PR
   git tag v1.4.4 && git push origin v1.4.4
   ```
8. **Update the server:**
   ```bash
   cd /root/kumoportal && git pull && sudo LOCAL_SUDO=1 ./deploy/install.sh
   ```
   Then press Ctrl+Shift+R in the browser. The installer prints the running version.

Recommended repo settings: protect `main` (require a PR and one approval, no force pushes), keep the repo **private**, and turn on Dependabot/secret scanning alerts.

## 8. Versioning

`MAJOR.MINOR.PATCH`:

* **PATCH** (1.4.2 → 1.4.3): fixes and small UI additions.
* **MINOR** (1.4 → 1.5): new pages or features. Existing configs keep working.
* **MAJOR**: a change that needs manual steps on servers. Describe the steps in the CHANGELOG.

## 9. Security checklist for reviewers

* Every user value that ends up in bash goes through `q()`, or travels base64-encoded inside a quoted heredoc.
* New state-changing endpoints use `role="admin"` and write an audit entry.
* No password or token appears in `jobs.script`. Use `stored_script` for those.
* Nothing in the change opens a relay: relaying stays limited to logged-in users and `relay_hosts`.
* There are no new third-party downloads, CDNs or pip packages.
