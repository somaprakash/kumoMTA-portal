# Changelog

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
