# Give the web server user READ access to KumoMTA's logs and sources.toml (live_logView, portal).
#   Ubuntu/Debian: www-data   |   Rocky/Alma 8-9: apache (+ SELinux label)
# Safe to run again and again; also covers log files created later (default ACL).
KP_WU=""; for u in www-data apache; do id "$u" >/dev/null 2>&1 && { KP_WU=$u; break; }; done
if [ -n "$KP_WU" ]; then
  command -v setfacl >/dev/null 2>&1 || { apt-get install -y -qq acl >/dev/null 2>&1 || dnf install -y -q acl >/dev/null 2>&1; }
  if [ ! -d /var/log/kumomta ] && id kumod >/dev/null 2>&1; then mkdir -p /var/log/kumomta && chown kumod:kumod /var/log/kumomta; fi
  if [ -d /var/log/kumomta ]; then
    setfacl -R -m "u:$KP_WU:rX" /var/log/kumomta 2>/dev/null
    setfacl -d -m "u:$KP_WU:rX" /var/log/kumomta 2>/dev/null
    for d in /opt/kumomta /opt/kumomta/etc /opt/kumomta/etc/policy; do [ -d "$d" ] && setfacl -m "u:$KP_WU:rX" "$d" 2>/dev/null; done
    [ -f /opt/kumomta/etc/policy/sources.toml ] && setfacl -m "u:$KP_WU:r" /opt/kumomta/etc/policy/sources.toml 2>/dev/null
    if command -v selinuxenabled >/dev/null 2>&1 && selinuxenabled; then
      command -v semanage >/dev/null 2>&1 || dnf install -y -q policycoreutils-python-utils >/dev/null 2>&1
      for p in /var/log/kumomta /opt/kumomta/etc/policy; do
        semanage fcontext -a -t httpd_sys_content_t "$p(/.*)?" 2>/dev/null || semanage fcontext -m -t httpd_sys_content_t "$p(/.*)?" 2>/dev/null
        restorecon -R "$p" 2>/dev/null
      done
      setsebool -P httpd_can_network_connect 1 2>/dev/null   # live queue tables: PHP -> KumoMTA API 127.0.0.1:8000
    fi
    echo "==> Log read access for the web server ($KP_WU, live_logView): OK"
  fi
fi
