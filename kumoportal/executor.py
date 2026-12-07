"""Command execution on a KumoMTA host, either locally or over SSH.

Scripts are shipped to the target over stdin into a temp file and then executed
with stdin redirected from /dev/null. That avoids shell-quoting problems and
prevents programs like apt from swallowing the rest of the script.
"""
import os
import shlex
import subprocess
import threading
import time

MAX_OUTPUT = 2 * 1024 * 1024  # keep at most 2 MB of output per job

# Remote bootstrap: save the script from stdin, run it, clean up, keep exit code.
_BOOTSTRAP = (
    't=$(mktemp /tmp/kumoportal.XXXXXX) && cat > "$t" && '
    '{RUNNER} "$t" </dev/null 2>&1; rc=$?; rm -f "$t"; exit $rc'
)


class Executor:
    def __init__(self, server: dict, data_dir: str):
        self.server = server
        self.data_dir = data_dir

    def _runner(self):
        if self.server.get("use_sudo"):
            return "sudo -n bash"
        return "bash"

    def argv(self):
        boot = _BOOTSTRAP.replace("{RUNNER}", self._runner())
        if self.server.get("mode") == "local":
            return ["bash", "-c", boot]
        host = self.server["host"]
        user = self.server.get("username") or "root"
        argv = [
            "ssh", "-T",
            "-p", str(int(self.server.get("port") or 22)),
            "-o", "BatchMode=yes",
            "-o", "StrictHostKeyChecking=accept-new",
            "-o", f"UserKnownHostsFile={os.path.join(self.data_dir, 'known_hosts')}",
            "-o", "ConnectTimeout=15",
            "-o", "ServerAliveInterval=20",
            "-o", "ServerAliveCountMax=6",
        ]
        key = self.server.get("key_path") or os.path.join(self.data_dir, "ssh", "id_ed25519")
        if key and os.path.exists(key):
            argv += ["-i", key, "-o", "IdentitiesOnly=yes"]
        argv += [f"{user}@{host}", boot]
        return argv

    def start(self, script: str):
        """Start the script; returns a Popen with merged stdout/stderr."""
        proc = subprocess.Popen(
            self.argv(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, start_new_session=True)
        try:
            proc.stdin.write(script.encode())
            proc.stdin.close()
        except BrokenPipeError:
            pass
        return proc

    def run(self, script: str, timeout=60):
        """Run synchronously; returns (exit_code, output_text)."""
        try:
            proc = subprocess.Popen(self.argv(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, start_new_session=True)
        except FileNotFoundError as e:
            return 127, f"executor error: {e} (is openssh-client installed on the portal host?)"
        try:
            out, _ = proc.communicate(input=script.encode(), timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            out, _ = proc.communicate()
            return 124, (out or b"").decode(errors="replace") + "\n[timed out]"
        return proc.returncode, (out or b"").decode(errors="replace")


class JobManager:
    """Runs scripts in background threads and keeps live output for polling."""

    def __init__(self, store, data_dir):
        self.store = store
        self.data_dir = data_dir
        self.live = {}  # job_id -> {"buf": bytearray, "proc": Popen|None}
        self.lock = threading.Lock()
        # Anything still "running" from a previous process is dead now.
        store.x("UPDATE jobs SET status='lost' WHERE status IN ('queued','running')")
        store.x("DELETE FROM jobs WHERE created < ?", (time.time() - 30 * 86400,))  # keep 30 days of job output

    def submit(self, server, kind, title, script, user, timeout=3600, on_done=None, stored_script=None):
        """stored_script: what to save in the DB instead of the real script (to keep secrets out)."""
        job_id = self.store.x(
            "INSERT INTO jobs(server_id,kind,title,script,status,created,created_by) VALUES(?,?,?,?,?,?,?)",
            (server["id"] if server else None, kind, title, stored_script if stored_script is not None else script,
             "running", time.time(), user))
        with self.lock:
            self.live[job_id] = {"buf": bytearray(), "proc": None}
        t = threading.Thread(target=self._run, args=(job_id, server, script, timeout, on_done), daemon=True)
        t.start()
        return job_id

    def _append(self, job_id, data: bytes):
        with self.lock:
            buf = self.live[job_id]["buf"]
            if len(buf) < MAX_OUTPUT:
                buf.extend(data[: MAX_OUTPUT - len(buf)])

    def _run(self, job_id, server, script, timeout, on_done):
        code = None
        status = "failed"
        try:
            proc = Executor(server, self.data_dir).start(script)
            with self.lock:
                self.live[job_id]["proc"] = proc
            timer = threading.Timer(timeout, proc.kill)
            timer.start()
            try:
                for chunk in iter(lambda: proc.stdout.read1(4096), b""):
                    self._append(job_id, chunk)
                code = proc.wait()
            finally:
                timer.cancel()
            status = "success" if code == 0 else "failed"
        except Exception as e:  # noqa: BLE001
            self._append(job_id, f"\n[portal error] {e}\n".encode())
        output = self.output(job_id)
        if on_done:
            try:
                extra = on_done(code, output)
                if extra:
                    self._append(job_id, extra.encode())
                    output = self.output(job_id)
            except Exception as e:  # noqa: BLE001
                self._append(job_id, f"\n[post-processing error] {e}\n".encode())
                output = self.output(job_id)
        self.store.x("UPDATE jobs SET status=?, exit_code=?, output=?, finished=? WHERE id=?",
                     (status, code, output, time.time(), job_id))
        with self.lock:
            self.live.pop(job_id, None)

    def output(self, job_id):
        with self.lock:
            j = self.live.get(job_id)
            if j is not None:
                return j["buf"].decode(errors="replace")
        row = self.store.one("SELECT output FROM jobs WHERE id=?", (job_id,))
        return row["output"] if row else ""

    def cancel(self, job_id):
        with self.lock:
            j = self.live.get(job_id)
            proc = j and j["proc"]
        if proc:
            proc.kill()
            return True
        return False


def q(value) -> str:
    """Shell-quote helper used by script builders."""
    return shlex.quote(str(value))
