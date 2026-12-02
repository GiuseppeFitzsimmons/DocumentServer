#!/usr/bin/env python3
"""
EuroBureau Deploy Helper
A Tkinter-based GUI for running deployment commands over SSH.
"""

import tkinter as tk
from tkinter import ttk, messagebox, simpledialog
import shlex
import paramiko
import threading
import subprocess
import os
import re
import sys
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import slot_rotation  # noqa: E402

# Regex to strip ANSI escape sequences
ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]|\x1b[#=<>]")

# === Configuration ===

ENVIRONMENTS = {
    "dev-proxy": {
        "host": "149.245.209.171",
        "user": "root",
        "label": "Dev Proxy",
    },
    "dev-app-a": {
        "host": "149.245.209.169",
        "user": "root",
        "label": "Dev App A",
    },
    "dev-app-b": {
        "host": "149.245.209.167",
        "user": "root",
        "label": "Dev App B",
    },
    "dev-app-c": {
        "host": "157.173.36.215",
        "user": "root",
        "label": "Dev App C",
    },
    "dev-db": {
        "host": "149.245.209.168",
        "user": "root",
        "label": "Dev DB",
    },
    "prod-proxy": {
        "host": "149.245.209.187",
        "user": "root",
        "label": "Prod Proxy",
    },
    "prod-app-a": {
        "host": "149.245.209.185",
        "user": "root",
        "label": "Prod App A",
    },
    "prod-app-b": {
        "host": "149.245.209.186",
        "user": "root",
        "label": "Prod App B",
    },
    "prod-app-c": {
        "host": "62.129.141.120",
        "user": "root",
        "label": "Prod App C",
    },
    "prod-db": {
        "host": "149.245.209.184",
        "user": "root",
        "label": "Prod DB",
    },
}

# Multi-server topology for rolling deploys
MULTI_SERVER = {
    "dev": {
        "proxy": "dev-proxy",
        "apps": ["dev-app-a", "dev-app-b"],
        "db": "dev-db",
        "private_ips": {
            "dev-app-a": "10.0.1.11",
            "dev-app-b": "10.0.1.12",
            "dev-app-c": "10.0.1.13",
        },
        # Slot rotation only. Blue-Green keeps using "apps" (exactly two boxes).
        "slot_apps": ["dev-app-a", "dev-app-b", "dev-app-c"],
        "slots_conf_src": "deploy/nginx/nginx-proxy-dev-slots.conf",
        "slots_install": "deploy/scripts/install-dev-slots-proxy.sh",
        "compose_file": "docker-compose.multi.yml",
        "nginx_upstream": "app_backends",
        "nginx_conf": "/etc/nginx/sites-available/eo.conf",
        "tfvars": "infra/dev/terraform.tfvars",
        # App boxes resolve the public hostname to the proxy's private address (see
        # extra_hosts in docker-compose.multi.yml).
        "public_host": "dev.eurobureau.eu",
        "proxy_private_ip": "10.0.1.1",
    },
    "prod": {
        "proxy": "prod-proxy",
        "apps": ["prod-app-a", "prod-app-b"],
        "db": "prod-db",
        "private_ips": {
            "prod-app-a": "10.0.0.11",
            "prod-app-b": "10.0.0.12",
            "prod-app-c": "10.0.0.13",
        },
        # Slot rotation only. Blue-Green keeps using "apps" (exactly two boxes).
        "slot_apps": ["prod-app-a", "prod-app-b", "prod-app-c"],
        "slots_conf_src": "deploy/nginx/nginx-proxy-prod-slots.conf",
        "slots_install": "deploy/scripts/install-prod-slots-proxy.sh",
        "compose_file": "docker-compose.multi.yml",
        "nginx_upstream": "app_backends",
        "nginx_conf": "/etc/nginx/sites-available/eurobureau.conf",
        "tfvars": "infra/prod/terraform.tfvars",
        # App boxes resolve the public hostname to the proxy's private address (see
        # extra_hosts in docker-compose.multi.yml).
        "public_host": "eurobureau.eu",
        "proxy_private_ip": "10.0.0.2",
    },
}

# Commands are lists of (description, shell_command) tuples.
# They run sequentially in a single SSH session.
ACTIONS = {
    "Blue-Green (Dev)": {
        "targets": ["dev-proxy", "dev-app-a", "dev-app-b", "dev-db", "prod-proxy", "prod-app-a", "prod-app-b", "prod-db"],
        "special": "bluegreen_deploy",
        "environment": "dev",
    },
    "Blue-Green (Prod)": {
        "targets": ["dev-proxy", "dev-app-a", "dev-app-b", "dev-db", "prod-proxy", "prod-app-a", "prod-app-b", "prod-db"],
        "special": "bluegreen_deploy",
        "environment": "prod",
    },
    "Blue-Green no cache (Dev)": {
        "targets": ["dev-proxy", "dev-app-a", "dev-app-b", "dev-db", "prod-proxy", "prod-app-a", "prod-app-b", "prod-db"],
        "special": "bluegreen_deploy",
        "environment": "dev",
        "no_cache": True,
    },
    "Blue-Green no cache (Prod)": {
        "targets": ["dev-proxy", "dev-app-a", "dev-app-b", "dev-db", "prod-proxy", "prod-app-a", "prod-app-b", "prod-db"],
        "special": "bluegreen_deploy",
        "environment": "prod",
        "no_cache": True,
    },
    "Rotate slots (Dev)": {
        "targets": ["dev-proxy", "dev-app-a", "dev-app-b", "dev-app-c", "dev-db"],
        "special": "slot_rotation",
        "environment": "dev",
    },
    "Rotate slots no cache (Dev)": {
        "targets": ["dev-proxy", "dev-app-a", "dev-app-b", "dev-app-c", "dev-db"],
        "special": "slot_rotation",
        "environment": "dev",
        "no_cache": True,
    },
    "Rotate slots (Prod)": {
        "targets": ["prod-proxy", "prod-app-a", "prod-app-b", "prod-app-c", "prod-db"],
        "special": "slot_rotation",
        "environment": "prod",
    },
    "Rotate slots no cache (Prod)": {
        "targets": ["prod-proxy", "prod-app-a", "prod-app-b", "prod-app-c", "prod-db"],
        "special": "slot_rotation",
        "environment": "prod",
        "no_cache": True,
    },
    "Update Fonts (Dev)": {
        "targets": ["dev-app-a", "dev-app-b"],
        "commands": [
            "cd /opt/euro-office/repo/fonts && git checkout main && git pull",
            "cd /opt/euro-office/repo/deploy && docker compose -f docker-compose.multi.yml build --no-cache documentserver",
            "cd /opt/euro-office/repo/deploy && docker compose -f docker-compose.multi.yml up -d documentserver",
            # Restart the portal so it re-reads fonts/fonts.json (the portal font
            # catalog). The fonts dir is bind-mounted, so no rebuild is needed —
            # just a restart to reload the manifest at startup.
            "cd /opt/euro-office/repo/deploy && docker compose -f docker-compose.multi.yml restart portal",
        ],
    },
    "Update Fonts (Prod)": {
        "targets": ["prod-app-a", "prod-app-b"],
        "commands": [
            "cd /opt/euro-office/repo/fonts && git checkout main && git pull",
            "cd /opt/euro-office/repo/deploy && docker compose -f docker-compose.multi.yml build --no-cache documentserver",
            "cd /opt/euro-office/repo/deploy && docker compose -f docker-compose.multi.yml up -d documentserver",
            # Restart the portal so it re-reads fonts/fonts.json (the portal font
            # catalog). The fonts dir is bind-mounted, so no rebuild is needed —
            # just a restart to reload the manifest at startup.
            "cd /opt/euro-office/repo/deploy && docker compose -f docker-compose.multi.yml restart portal",
        ],
    },
    "View Logs": {
        "targets": ["dev-app-a", "dev-app-b", "dev-app-c", "prod-app-a", "prod-app-b", "prod-app-c"],
        "special": "stream_logs",
        "command": "cd /opt/euro-office/repo/deploy && docker compose -f docker-compose.multi.yml logs portal -t --tail 100 -f",
    },
    "Update Proxy Config (Prod)": {
        "targets": ["prod-proxy"],
        "special": "proxy_update",
        "nginx_conf": "deploy/nginx/nginx-proxy-prod.conf",
        "nginx_dest": "/etc/nginx/sites-available/eurobureau.conf",
        "certbot_domain": "eurobureau.eu",
    },
    "Update Proxy Config (Dev)": {
        "targets": ["dev-proxy"],
        "special": "proxy_update",
        "nginx_conf": "deploy/nginx/nginx-proxy-dev.conf",
        "nginx_dest": "/etc/nginx/sites-available/eo.conf",
        "certbot_domain": "dev.eurobureau.eu",
    },
    "Database Shell": {
        "targets": ["dev-db", "prod-db"],
        "special": "db_shell",
    },
    "Beta Signups": {
        "targets": ["dev-app-a", "dev-app-b", "prod-app-a", "prod-app-b"],
        "special": "beta_signups",
    },
    "Membership": {
        "targets": ["dev-app-a", "dev-app-b", "prod-app-a", "prod-app-b"],
        "special": "membership",
    },
    "Update DB Jobs (Dev)": {
        "targets": ["dev-db"],
        "special": "db_jobs",
        "environment": "dev",
    },
    "Update DB Jobs (Prod)": {
        "targets": ["prod-db"],
        "special": "db_jobs",
        "environment": "prod",
    },
    "Build Web Apps": {
        "targets": ["dev-proxy", "dev-app-a", "dev-app-b", "dev-db", "prod", "prod-proxy"],
        "special": "local_command",
        "command": "./tools/build-web-apps.sh",
    },
}

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read_tfvars(rel_path):
    """Parse a terraform.tfvars file into a dict of KEY -> string value.

    Only handles the simple `key = "value"` / `key = value` lines this repo
    uses; comments (#) and blank lines are skipped. Used to source secrets the
    deploy helper injects into a box's .env without SSHing by hand.
    """
    values = {}
    path = os.path.join(REPO_ROOT, rel_path)
    try:
        with open(path, "r") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, _, raw = line.partition("=")
                key = key.strip()
                raw = raw.strip().strip('"')
                values[key] = raw
    except FileNotFoundError:
        pass
    return values


def env_upsert_cmd(env_path, pairs):
    """Build a shell command that sets each KEY=value in env_path, replacing an
    existing line or appending if absent. Values are single-quote-escaped so
    arbitrary secrets are safe. `pairs` is a list of (key, value) tuples."""
    parts = []
    for key, value in pairs:
        safe = value.replace("'", "'\\''")
        # Remove any existing line for this key, then append the fresh one.
        parts.append(
            f"grep -v '^{key}=' {env_path} > {env_path}.tmp 2>/dev/null; "
            f"mv {env_path}.tmp {env_path}; "
            f"printf '%s\\n' '{key}={safe}' >> {env_path}"
        )
    return " && ".join(parts)


class DeployHelper:
    def __init__(self, root):
        self.root = root
        self.root.title("EuroBureau Deploy Helper")
        self.root.geometry("900x620")
        self.root.minsize(700, 500)

        self.running = False
        self.current_thread = None

        self._build_ui()

    def _build_ui(self):
        # Top frame: environment + action selection
        top_frame = ttk.Frame(self.root, padding=10)
        top_frame.pack(fill=tk.X)

        ttk.Label(top_frame, text="Environment:").pack(side=tk.LEFT, padx=(0, 5))
        self.env_var = tk.StringVar(value="dev-proxy")
        env_menu = ttk.Combobox(
            top_frame,
            textvariable=self.env_var,
            values=list(ENVIRONMENTS.keys()),
            state="readonly",
            width=12,
        )
        env_menu.pack(side=tk.LEFT, padx=(0, 15))
        env_menu.bind("<<ComboboxSelected>>", self._on_env_change)

        ttk.Label(top_frame, text="Action:").pack(side=tk.LEFT, padx=(0, 5))
        self.action_var = tk.StringVar(value=list(ACTIONS.keys())[0])
        self.action_menu = ttk.Combobox(
            top_frame,
            textvariable=self.action_var,
            values=self._get_available_actions(),
            state="readonly",
            width=20,
        )
        self.action_menu.pack(side=tk.LEFT, padx=(0, 15))

        self.run_btn = ttk.Button(top_frame, text="Run", command=self._run_action)
        self.run_btn.pack(side=tk.LEFT, padx=(0, 5))

        self.stop_btn = ttk.Button(
            top_frame, text="Stop", command=self._stop_action, state=tk.DISABLED
        )
        self.stop_btn.pack(side=tk.LEFT, padx=(0, 5))

        self.clear_btn = ttk.Button(
            top_frame, text="Clear", command=self._clear_output
        )
        self.clear_btn.pack(side=tk.RIGHT)

        # Status bar
        status_frame = ttk.Frame(self.root, padding=(10, 0))
        status_frame.pack(fill=tk.X)
        self.status_var = tk.StringVar(value="Ready")
        self.status_label = ttk.Label(
            status_frame, textvariable=self.status_var, foreground="gray"
        )
        self.status_label.pack(side=tk.LEFT)

        # Console output
        console_frame = ttk.Frame(self.root, padding=10)
        console_frame.pack(fill=tk.BOTH, expand=True)

        self.console = tk.Text(
            console_frame,
            bg="#1e1e1e",
            fg="#d4d4d4",
            font=("Consolas", 10),
            wrap=tk.WORD,
            state=tk.DISABLED,
            insertbackground="#d4d4d4",
        )
        scrollbar = ttk.Scrollbar(console_frame, command=self.console.yview)
        self.console.configure(yscrollcommand=scrollbar.set)

        self.console.pack(side=tk.LEFT, fill=tk.BOTH, expand=True)
        scrollbar.pack(side=tk.RIGHT, fill=tk.Y)

        # Text tags for coloring
        self.console.tag_configure("info", foreground="#569cd6")
        self.console.tag_configure("success", foreground="#6a9955")
        self.console.tag_configure("error", foreground="#f44747")
        self.console.tag_configure("command", foreground="#dcdcaa")
        self.console.tag_configure("timestamp", foreground="#808080")

    def _get_available_actions(self):
        env = self.env_var.get()
        return [name for name, cfg in ACTIONS.items() if env in cfg["targets"]]

    def _on_env_change(self, event=None):
        available = self._get_available_actions()
        self.action_menu.configure(values=available)
        if self.action_var.get() not in available:
            self.action_var.set(available[0] if available else "")

    def _log(self, text, tag=None):
        """Append text to console (thread-safe via .after)."""
        def _append():
            self.console.configure(state=tk.NORMAL)
            if tag:
                self.console.insert(tk.END, text, tag)
            else:
                self.console.insert(tk.END, text)
            self.console.see(tk.END)
            self.console.configure(state=tk.DISABLED)

        self.root.after(0, _append)

    def _log_stream(self, raw_data, tag=None):
        """
        Append streaming data to console, handling:
        - ANSI escape stripping
        - Carriage return (\\r) overwrites the last line (progress bars)
        """
        clean = ANSI_ESCAPE.sub("", raw_data)

        # Normalize \r\n to \n, then handle standalone \r
        clean = clean.replace("\r\n", "\n")

        def _append():
            self.console.configure(state=tk.NORMAL)

            # Process character by character logic for \r
            # Split on \n first to get real lines
            lines = clean.split("\n")

            for line_idx, line in enumerate(lines):
                if line_idx > 0:
                    # This came after a \n, so start a new line
                    self.console.insert(tk.END, "\n")

                if "\r" in line:
                    # Multiple \r-separated segments: only show the last one
                    # (earlier segments were "overwritten" by later ones)
                    segments = line.split("\r")
                    final = segments[-1]
                    if final:
                        if tag:
                            self.console.insert(tk.END, final, tag)
                        else:
                            self.console.insert(tk.END, final)
                else:
                    if line:
                        if tag:
                            self.console.insert(tk.END, line, tag)
                        else:
                            self.console.insert(tk.END, line)

            self.console.see(tk.END)
            self.console.configure(state=tk.DISABLED)

        self.root.after(0, _append)

    def _log_header(self, text):
        ts = datetime.now().strftime("%H:%M:%S")
        self._log(f"[{ts}] ", "timestamp")
        self._log(f"{text}\n", "info")

    def _log_cmd(self, cmd):
        self._log(f"$ {cmd}\n", "command")

    def _set_status(self, text, color="gray"):
        def _update():
            self.status_var.set(text)
            self.status_label.configure(foreground=color)

        self.root.after(0, _update)

    def _set_running(self, running):
        self.running = running

        def _update():
            if running:
                self.run_btn.configure(state=tk.DISABLED)
                self.stop_btn.configure(state=tk.NORMAL)
            else:
                self.run_btn.configure(state=tk.NORMAL)
                self.stop_btn.configure(state=tk.DISABLED)

        self.root.after(0, _update)

    def _clear_output(self):
        self.console.configure(state=tk.NORMAL)
        self.console.delete("1.0", tk.END)
        self.console.configure(state=tk.DISABLED)

    def _run_action(self):
        env_key = self.env_var.get()
        action_name = self.action_var.get()

        if not env_key or not action_name:
            messagebox.showwarning("Missing selection", "Select an environment and action.")
            return

        action = ACTIONS[action_name]
        env = ENVIRONMENTS[env_key]

        self._set_running(True)
        self._log_header(f"Running '{action_name}' on {env['label']} ({env['host']})")

        if action.get("special") == "proxy_update":
            self.current_thread = threading.Thread(
                target=self._run_proxy_update, args=(env, action.get("nginx_conf"), action.get("nginx_dest"), action.get("certbot_domain")), daemon=True
            )
        elif action.get("special") == "stream_logs":
            self.current_thread = threading.Thread(
                target=self._run_stream_command,
                args=(env, action["command"]),
                daemon=True,
            )
        elif action.get("special") == "db_shell":
            self.current_thread = threading.Thread(
                target=self._run_db_shell, args=(env,), daemon=True
            )
        elif action.get("special") == "beta_signups":
            # Prompt for the sub-command (and email) on the UI thread BEFORE
            # spawning the worker — Tk dialogs must run on the main thread.
            choice = self._prompt_beta_action()
            if not choice:
                self._log("Beta signups: cancelled.\n", "info")
                self._set_running(False)
                return
            self.current_thread = threading.Thread(
                target=self._run_beta_signups, args=(env, choice), daemon=True
            )
        elif action.get("special") == "membership":
            choice = self._prompt_membership_action()
            if not choice:
                self._log("Membership: cancelled.\n", "info")
                self._set_running(False)
                return
            self.current_thread = threading.Thread(
                target=self._run_membership, args=(env, choice), daemon=True
            )
        elif action.get("special") == "local_command":
            self.current_thread = threading.Thread(
                target=self._run_local_command, args=(action["command"],), daemon=True
            )
        elif action.get("special") == "db_jobs":
            self.current_thread = threading.Thread(
                target=self._run_db_jobs, args=(env, action["environment"]), daemon=True
            )
        elif action.get("special") == "slot_rotation":
            self.current_thread = threading.Thread(
                target=self._run_slot_rotation, args=(action["environment"], action.get("no_cache", False)), daemon=True
            )
        elif action.get("special") == "bluegreen_deploy":
            self.current_thread = threading.Thread(
                target=self._run_bluegreen_deploy, args=(action["environment"], action.get("no_cache", False)), daemon=True
            )
        else:
            self.current_thread = threading.Thread(
                target=self._run_ssh_commands,
                args=(env, action["commands"]),
                daemon=True,
            )
        self.current_thread.start()

    def _stop_action(self):
        self.running = False
        self._set_status("Stopping...", "orange")

    def _get_ssh_client(self, env):
        """Create and connect an SSH client using local keys."""
        client = paramiko.SSHClient()
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        client.connect(
            hostname=env["host"],
            username=env["user"],
            look_for_keys=True,
            allow_agent=True,
            timeout=10,
        )
        return client

    def _run_ssh_commands(self, env, commands):
        """Execute a list of commands over SSH, streaming output."""
        try:
            self._set_status(f"Connecting to {env['host']}...", "orange")
            client = self._get_ssh_client(env)
            self._set_status(f"Connected to {env['host']}", "green")

            for cmd in commands:
                if not self.running:
                    self._log("\n⚠ Stopped by user.\n", "error")
                    break

                self._log_cmd(cmd)
                stdin, stdout, stderr = client.exec_command(cmd, get_pty=True)

                # Stream stdout
                for line in iter(stdout.readline, ""):
                    if not self.running:
                        break
                    self._log_stream(line)

                # Capture stderr
                err = stderr.read().decode()
                if err.strip():
                    self._log_stream(err, "error")

                exit_code = stdout.channel.recv_exit_status()
                if exit_code != 0:
                    self._log(f"\n✗ Command exited with code {exit_code}\n", "error")
                    self._set_status("Failed", "red")
                    break
                else:
                    self._log(f"✓ Done\n", "success")

            else:
                self._log("\n✓ All commands completed successfully.\n", "success")
                self._set_status("Done", "green")

            client.close()

        except Exception as e:
            self._log(f"\n✗ Error: {e}\n", "error")
            self._set_status("Error", "red")
        finally:
            self._set_running(False)

    def _run_proxy_update(self, env, nginx_conf_rel=None, nginx_dest=None, certbot_domain=None):
        """Handle proxy config update: SCP files, reload nginx, re-install certbot SSL."""
        try:
            self._set_status("Uploading config files...", "orange")

            nginx_src = os.path.join(REPO_ROOT, nginx_conf_rel) if nginx_conf_rel else os.path.join(REPO_ROOT, "deploy", "nginx", "nginx.conf")
            dest_path = nginx_dest or "/etc/nginx/sites-available/eurobureau.conf"
            refresh_script_src = os.path.join(REPO_ROOT, "deploy", "scripts", "refresh-cidrs-nginx.sh")
            host = env["host"]
            user = env["user"]

            client = self._get_ssh_client(env)
            with open(nginx_src) as fh:
                new_text = fh.read()
            _in, _out, _err = client.exec_command(f"cat {dest_path} 2>/dev/null")
            live_text = _out.read().decode()
            if "upstream ds_docs" in live_text and "upstream ds_docs" not in new_text:
                self._log("✗ The live proxy config uses slots (ds_docs). Uploading this file would replace it "
                          "with the plain two-box config. Stopping.\n", "error")
                self._set_status("Refused - proxy uses slots", "red")
                client.close()
                return
            sftp = client.open_sftp()

            # SCP nginx.conf
            self._log_cmd(
                f"scp {nginx_src} {user}@{host}:{dest_path}"
            )
            sftp.put(nginx_src, dest_path)
            self._log("✓ Uploaded nginx.conf\n", "success")

            # SCP refresh-cidrs-nginx.sh
            self._log_cmd(
                f"scp {refresh_script_src} {user}@{host}:/usr/local/bin/refresh-cidrs-nginx.sh"
            )
            sftp.put(refresh_script_src, "/usr/local/bin/refresh-cidrs-nginx.sh")
            self._log("✓ Uploaded refresh-cidrs-nginx.sh\n", "success")

            sftp.close()

            # Make script executable and run it (creates /etc/nginx/geo-whitelist.conf)
            if self.running:
                self._log_cmd("chmod +x /usr/local/bin/refresh-cidrs-nginx.sh && /usr/local/bin/refresh-cidrs-nginx.sh")
                stdin, stdout, stderr = client.exec_command(
                    "chmod +x /usr/local/bin/refresh-cidrs-nginx.sh && /usr/local/bin/refresh-cidrs-nginx.sh",
                    get_pty=True
                )
                for line in iter(stdout.readline, ""):
                    if not self.running:
                        break
                    self._log_stream(line)
                err = stderr.read().decode()
                if err.strip():
                    self._log_stream(err, "error")

                exit_code = stdout.channel.recv_exit_status()
                if exit_code == 0:
                    self._log("✓ Geo-whitelist refreshed and nginx reloaded\n", "success")
                    self._set_status("Done", "green")
                else:
                    self._log(f"\n✗ Refresh script failed (code {exit_code})\n", "error")
                    # Try a plain nginx reload in case the whitelist already exists
                    self._log_cmd("nginx -t && nginx -s reload")
                    stdin, stdout, stderr = client.exec_command(
                        "nginx -t && nginx -s reload", get_pty=True
                    )
                    for line in iter(stdout.readline, ""):
                        self._log_stream(line)
                    reload_exit = stdout.channel.recv_exit_status()
                    if reload_exit == 0:
                        self._log("\n✓ Nginx reloaded (whitelist script failed but config is valid).\n", "success")
                        self._set_status("Done (with warnings)", "orange")
                    else:
                        self._log(f"\n✗ Nginx reload also failed (code {reload_exit})\n", "error")
                        self._set_status("Failed", "red")

            # Re-install certbot SSL certificate for the domain
            if self.running and certbot_domain:
                self._log(f"\n→ Re-installing certbot SSL for {certbot_domain}...\n", "info")
                certbot_cmd = f"certbot --nginx -d {certbot_domain} --non-interactive --agree-tos --redirect"
                self._log_cmd(certbot_cmd)
                stdin, stdout, stderr = client.exec_command(certbot_cmd, get_pty=True)
                for line in iter(stdout.readline, ""):
                    if not self.running:
                        break
                    self._log_stream(line)
                err = stderr.read().decode()
                if err.strip():
                    self._log_stream(err, "error")
                certbot_exit = stdout.channel.recv_exit_status()
                if certbot_exit == 0:
                    self._log("✓ Certbot SSL installed\n", "success")
                else:
                    self._log(f"\n✗ Certbot failed (code {certbot_exit})\n", "error")
                    self._set_status("Done (SSL failed)", "orange")

            client.close()

        except Exception as e:
            self._log(f"\n✗ Error: {e}\n", "error")
            self._set_status("Error", "red")
        finally:
            self._set_running(False)

    def _run_stream_command(self, env, command):
        """Run a long-lived streaming command (like log tailing). Stops on user cancel."""
        try:
            self._set_status(f"Connecting to {env['host']}...", "orange")
            client = self._get_ssh_client(env)
            self._set_status(f"Streaming logs from {env['host']}...", "green")

            self._log_cmd(command)
            transport = client.get_transport()
            channel = transport.open_session()
            channel.get_pty()
            channel.exec_command(command)

            # Read output in a loop until stopped
            while self.running:
                if channel.recv_ready():
                    data = channel.recv(4096).decode("utf-8", errors="replace")
                    if data:
                        self._log_stream(data)
                elif channel.exit_status_ready():
                    # Command ended on its own
                    break
                else:
                    # Small sleep to avoid busy-waiting
                    import time
                    time.sleep(0.1)

            # Drain any remaining output
            while channel.recv_ready():
                data = channel.recv(4096).decode("utf-8", errors="replace")
                if data:
                    self._log_stream(data)

            channel.close()
            client.close()

            if not self.running:
                self._log("\n⚠ Stream stopped by user.\n", "info")
            self._set_status("Done", "green")

        except Exception as e:
            self._log(f"\n✗ Error: {e}\n", "error")
            self._set_status("Error", "red")
        finally:
            self._set_running(False)

    def _prompt_beta_action(self):
        """
        Modal dialog to choose a beta-signups sub-command. Returns a dict like
        {"cmd": "list", "all": bool} or {"cmd": "approve"/"reject", "email": str},
        or None if cancelled. Must be called on the UI thread.
        """
        dlg = tk.Toplevel(self.root)
        dlg.title("Beta Signups")
        dlg.transient(self.root)
        dlg.grab_set()
        dlg.resizable(False, False)

        result = {"value": None}

        frm = ttk.Frame(dlg, padding=16)
        frm.pack(fill=tk.BOTH, expand=True)

        ttk.Label(frm, text="Action:").grid(row=0, column=0, sticky=tk.W, pady=(0, 8))
        cmd_var = tk.StringVar(value="list")
        cmd_menu = ttk.Combobox(
            frm, textvariable=cmd_var, state="readonly", width=24,
            values=["list (pending)", "list (all)", "approve", "reject"],
        )
        cmd_menu.grid(row=0, column=1, sticky=tk.W, pady=(0, 8))

        ttk.Label(frm, text="Email:").grid(row=1, column=0, sticky=tk.W)
        email_var = tk.StringVar()
        email_entry = ttk.Entry(frm, textvariable=email_var, width=26)
        email_entry.grid(row=1, column=1, sticky=tk.W)

        hint = ttk.Label(frm, text="(email required for approve / reject)", foreground="gray")
        hint.grid(row=2, column=1, sticky=tk.W, pady=(2, 10))

        def _on_cmd_change(_e=None):
            needs_email = cmd_var.get() in ("approve", "reject")
            email_entry.configure(state=(tk.NORMAL if needs_email else tk.DISABLED))
        cmd_menu.bind("<<ComboboxSelected>>", _on_cmd_change)
        _on_cmd_change()

        btns = ttk.Frame(frm)
        btns.grid(row=3, column=0, columnspan=2, sticky=tk.E, pady=(8, 0))

        def _ok():
            sel = cmd_var.get()
            if sel == "list (pending)":
                result["value"] = {"cmd": "list", "all": False}
            elif sel == "list (all)":
                result["value"] = {"cmd": "list", "all": True}
            else:
                email = email_var.get().strip()
                if not email or "@" not in email:
                    messagebox.showwarning("Email required", "Enter a valid email for approve/reject.", parent=dlg)
                    return
                result["value"] = {"cmd": sel, "email": email}
            dlg.destroy()

        def _cancel():
            result["value"] = None
            dlg.destroy()

        ttk.Button(btns, text="Cancel", command=_cancel).pack(side=tk.RIGHT, padx=(6, 0))
        ttk.Button(btns, text="Run", command=_ok).pack(side=tk.RIGHT)

        dlg.bind("<Return>", lambda _e: _ok())
        dlg.bind("<Escape>", lambda _e: _cancel())
        cmd_menu.focus_set()

        self.root.wait_window(dlg)
        return result["value"]

    def _run_beta_signups(self, env, choice):
        """Run a beta-signups CLI command inside the portal container on an app server."""
        try:
            compose = "docker-compose.multi.yml"
            base = f"cd /opt/euro-office/repo/deploy && docker compose -f {compose} exec -T portal node"

            if choice["cmd"] == "list":
                args = "dist/beta/list.js" + (" --all" if choice.get("all") else "")
            elif choice["cmd"] == "approve":
                args = f"dist/beta/approve.js {shlex.quote(choice['email'])}"
            elif choice["cmd"] == "reject":
                args = f"dist/beta/reject.js {shlex.quote(choice['email'])}"
            else:
                self._log(f"Unknown beta command: {choice}\n", "error")
                self._set_status("Failed", "red")
                return

            command = f"{base} {args}"

            self._set_status("Running beta command...", "orange")
            self._log_header(f"Beta signups on {env['label']} ({env['host']})")
            self._log_cmd(command)

            client = self._get_ssh_client(env)
            stdin, stdout, stderr = client.exec_command(command)
            for line in iter(stdout.readline, ""):
                if not self.running:
                    break
                self._log_stream(line)
            err = stderr.read().decode()
            if err:
                self._log_stream(err)
            exit_code = stdout.channel.recv_exit_status()
            client.close()

            if exit_code == 0:
                self._log("\n✓ Done.\n", "success")
                self._set_status("Done", "green")
            else:
                self._log(f"\n✗ Exited with code {exit_code}\n", "error")
                self._set_status("Failed", "red")

        except Exception as e:
            self._log(f"\n✗ Error: {e}\n", "error")
            self._set_status("Error", "red")
        finally:
            self._set_running(False)

    # Plan keys must match platform/src/membership/plans.ts (PLANS keys).
    MEMBERSHIP_PLANS = ["free", "storage_100"]

    def _prompt_membership_action(self):
        """
        Modal dialog to set a user's membership plan. Returns
        {"email": str, "plan": str} or None if cancelled. UI-thread only.
        """
        dlg = tk.Toplevel(self.root)
        dlg.title("Set Membership")
        dlg.transient(self.root)
        dlg.grab_set()
        dlg.resizable(False, False)

        result = {"value": None}

        frm = ttk.Frame(dlg, padding=16)
        frm.pack(fill=tk.BOTH, expand=True)

        ttk.Label(frm, text="Email:").grid(row=0, column=0, sticky=tk.W, pady=(0, 8))
        email_var = tk.StringVar()
        email_entry = ttk.Entry(frm, textvariable=email_var, width=28)
        email_entry.grid(row=0, column=1, sticky=tk.W, pady=(0, 8))

        ttk.Label(frm, text="Plan:").grid(row=1, column=0, sticky=tk.W)
        plan_var = tk.StringVar(value=self.MEMBERSHIP_PLANS[0])
        plan_menu = ttk.Combobox(
            frm, textvariable=plan_var, state="readonly", width=25,
            values=self.MEMBERSHIP_PLANS,
        )
        plan_menu.grid(row=1, column=1, sticky=tk.W)

        btns = ttk.Frame(frm)
        btns.grid(row=2, column=0, columnspan=2, sticky=tk.E, pady=(14, 0))

        def _ok():
            email = email_var.get().strip()
            if not email or "@" not in email:
                messagebox.showwarning("Email required", "Enter a valid email.", parent=dlg)
                return
            result["value"] = {"email": email, "plan": plan_var.get()}
            dlg.destroy()

        def _cancel():
            result["value"] = None
            dlg.destroy()

        ttk.Button(btns, text="Cancel", command=_cancel).pack(side=tk.RIGHT, padx=(6, 0))
        ttk.Button(btns, text="Run", command=_ok).pack(side=tk.RIGHT)

        dlg.bind("<Return>", lambda _e: _ok())
        dlg.bind("<Escape>", lambda _e: _cancel())
        email_entry.focus_set()

        self.root.wait_window(dlg)
        return result["value"]

    def _run_membership(self, env, choice):
        """Set a user's membership plan via the portal container on an app server."""
        try:
            compose = "docker-compose.multi.yml"
            command = (
                f"cd /opt/euro-office/repo/deploy && docker compose -f {compose} exec -T portal "
                f"node dist/membership/set-cli.js {shlex.quote(choice['email'])} {shlex.quote(choice['plan'])}"
            )

            self._set_status("Setting membership...", "orange")
            self._log_header(f"Membership on {env['label']} ({env['host']})")
            self._log_cmd(command)

            client = self._get_ssh_client(env)
            stdin, stdout, stderr = client.exec_command(command)
            for line in iter(stdout.readline, ""):
                if not self.running:
                    break
                self._log_stream(line)
            err = stderr.read().decode()
            if err:
                self._log_stream(err)
            exit_code = stdout.channel.recv_exit_status()
            client.close()

            if exit_code == 0:
                self._log("\n✓ Done.\n", "success")
                self._set_status("Done", "green")
            else:
                self._log(f"\n✗ Exited with code {exit_code}\n", "error")
                self._set_status("Failed", "red")

        except Exception as e:
            self._log(f"\n✗ Error: {e}\n", "error")
            self._set_status("Error", "red")
        finally:
            self._set_running(False)

    def _run_db_shell(self, env):
        """Open an interactive psql session on the DB server."""
        try:
            host = env["host"]
            user = env["user"]

            # For multi-server: connect to psql directly on the DB server
            # For prod (single server): use docker exec
            if "db" in env.get("label", "").lower():
                cmd = f"ssh -t {user}@{host} 'sudo -u postgres psql portal'"
            else:
                cmd = f"ssh -t {user}@{host} 'cd /opt/euro-office/repo/deploy && docker compose exec postgres psql -U portal portal'"

            self._log_header(f"Opening database shell on {env['label']}")
            self._log_cmd(cmd)
            self._log("Launching in external terminal...\n", "info")

            terminals = [
                ["x-terminal-emulator", "-e"],
                ["gnome-terminal", "--"],
                ["konsole", "-e"],
                ["xfce4-terminal", "-e"],
                ["xterm", "-e"],
            ]

            launched = False
            for term_cmd in terminals:
                try:
                    subprocess.Popen(term_cmd + ["bash", "-c", cmd])
                    launched = True
                    self._log(f"✓ Opened in {term_cmd[0]}\n", "success")
                    break
                except FileNotFoundError:
                    continue

            if not launched:
                self._log("Could not find a terminal emulator. Run manually:\n", "error")
                self._log(f"  {cmd}\n", "command")

            self._set_status("Done", "green")

        except Exception as e:
            self._log(f"\n✗ Error: {e}\n", "error")
            self._set_status("Error", "red")
        finally:
            self._set_running(False)

    def _run_local_command(self, command):
        """Run a local command and stream its output."""
        try:
            self._set_status("Running local command...", "orange")
            self._log_cmd(command)

            process = subprocess.Popen(
                command,
                shell=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                cwd=REPO_ROOT,
                text=True,
            )

            for line in iter(process.stdout.readline, ""):
                if not self.running:
                    process.terminate()
                    self._log("\n⚠ Stopped by user.\n", "error")
                    break
                self._log(line)

            process.wait()
            if process.returncode == 0:
                self._log("\n✓ Done.\n", "success")
                self._set_status("Done", "green")
            else:
                self._log(f"\n✗ Exited with code {process.returncode}\n", "error")
                self._set_status("Failed", "red")

        except Exception as e:
            self._log(f"\n✗ Error: {e}\n", "error")
            self._set_status("Error", "red")
        finally:
            self._set_running(False)

    def _run_db_jobs(self, env, environment):
        """
        (Re)install the scheduled jobs on the DB server by running the local
        setup-db-jobs.sh script. This rebuilds platform/dist locally, uploads it
        to the DB host, installs deps, and rewrites the cron files.

        Needed because the blue-green deploy only touches the app/proxy servers —
        it never updates the DB VPS, so the nightly backup job would otherwise run
        stale code (or not at all) after a deploy.
        """
        try:
            script = os.path.join(REPO_ROOT, "deploy", "scripts", "setup-db-jobs.sh")
            command = f'bash "{script}" {env["host"]} {environment}'

            self._set_status(f"Updating DB jobs on {env['label']}...", "orange")
            self._log_header(f"Updating scheduled jobs on {env['label']} ({env['host']})")
            self._log_cmd(command)

            process = subprocess.Popen(
                command,
                shell=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                cwd=REPO_ROOT,
                text=True,
            )

            for line in iter(process.stdout.readline, ""):
                if not self.running:
                    process.terminate()
                    self._log("\n⚠ Stopped by user.\n", "error")
                    break
                self._log_stream(line)

            process.wait()
            if process.returncode == 0:
                self._log("\n✓ DB jobs updated.\n", "success")
                self._set_status("Done", "green")
            else:
                self._log(f"\n✗ Exited with code {process.returncode}\n", "error")
                self._set_status("Failed", "red")

        except Exception as e:
            self._log(f"\n✗ Error: {e}\n", "error")
            self._set_status("Error", "red")
        finally:
            self._set_running(False)

    def _run_upgrade_commands(self, client, commands):
        """Run upgrade commands in order and stop at the first failure.
        Returns the failing command string, or None if all succeeded (or the run was cancelled)."""
        for cmd in commands:
            if not self.running:
                return None
            self._log_cmd(cmd)
            stdin, stdout, stderr = client.exec_command(cmd)
            for line in iter(stdout.readline, ""):
                if not self.running:
                    break
                self._log_stream(line)
            exit_code = stdout.channel.recv_exit_status()
            if exit_code != 0:
                self._log(f"  ✗ Command failed (code {exit_code}): {cmd[:100]}\n", "error")
                return cmd
        return None

    def _prune_images(self, env):
        """Drop unused images once a box has a verified-good stack. Never fatal."""
        try:
            client = self._get_ssh_client(env)
            cmd = "docker image prune -a -f"
            self._log_cmd(cmd)
            stdin, stdout, stderr = client.exec_command(cmd)
            for line in iter(stdout.readline, ""):
                self._log_stream(line)
            stdout.channel.recv_exit_status()
            client.close()
        except Exception as e:
            self._log(f"  (image prune skipped: {e})\n", "info")

    @staticmethod
    def _peer_urls(topology, env_key):
        """DS_PEER_URLS for the box `env_key`: every app box's DocumentServer, in a stable order.

        The box's OWN entry is the local DocumentServer (http://documentserver:8000), not its
        private address: a portal container reaches its own box's private IP from Docker's
        bridge network, which the box firewall (port 80 from the private network only) drops,
        so each such call sat in a 10 s timeout. Other boxes are reached by private address.
        """
        urls = []
        for key in topology.get("slot_apps", topology["apps"]):
            if key == env_key:
                urls.append("http://documentserver:8000")
            else:
                urls.append(f"http://{topology['private_ips'][key]}")
        return ",".join(urls)

    def _upgrade_commands(self, topology, environment, compose_file, no_cache=False, env_key=None):
        """The ordered shell commands that bring one app box to the latest code and images.
        Shared by Blue-Green and slot rotation so both deploy identically.
        `env_key` names the box being upgraded (its own DS_PEER_URLS entry is local)."""
        build_cmd = (
            f"cd /opt/euro-office/repo/deploy && docker compose -f {compose_file} build --no-cache && "
            f"docker compose -f {compose_file} up -d"
        ) if no_cache else (
            f"cd /opt/euro-office/repo/deploy && docker compose -f {compose_file} down && "
            f"docker compose -f {compose_file} up -d --build"
        )
        # Secrets the running box's .env can't learn from a git pull (cloud-
        # init only writes .env on first boot). Source them from the local,
        # gitignored tfvars and upsert into the box's .env before the portal
        # is recreated, so no manual SSH editing is needed.
        box_env = "/opt/euro-office/repo/deploy/.env"
        tfvars = read_tfvars(topology.get("tfvars", "")) if topology.get("tfvars") else {}
        # Public origin for links in emails (referral invites etc). Differs
        # per environment; PLATFORM_BASE_URL is the internal origin and is
        # useless in an email, so we set this explicitly.
        public_base_url = "https://dev.eurobureau.eu" if environment == "dev" else "https://eurobureau.eu"
        secret_pairs = [
            ("PAYHIP_API_KEY", tfvars.get("payhip_api_key", "")),
            ("PAYHIP_STORAGE_PRODUCTS", tfvars.get("payhip_storage_products", "")),
            ("PUBLIC_BASE_URL", public_base_url),
            # Every app box's DocumentServer over the private network, so the portal
            # can reach the box holding a document (force-save, drop, forgotten-copy
            # recovery). Derived from the topology, so adding a box needs no .env edit.
            ("DS_PEER_URLS", self._peer_urls(topology, env_key)),
            # Server-side traffic to the public hostname goes to the proxy over the private
            # network (extra_hosts in docker-compose.multi.yml).
            ("PUBLIC_HOST", topology["public_host"]),
            ("PROXY_PRIVATE_IP", topology["proxy_private_ip"]),
        ]

        commands = [
            "cd /opt/euro-office/repo && git fetch && git checkout main && git pull && git submodule update --init fonts",
            # Inject deploy-time secrets into the box .env (idempotent upsert).
            env_upsert_cmd(box_env, secret_pairs),
            # Reclaim disk BEFORE pulling the ~10GB DS image. Weeks of
            # --no-cache builds pile up build cache (that filled the 40GB
            # disk mid-deploy once). `builder prune -a` clears ALL unused
            # build cache; `image prune -a` clears images not used by a
            # RUNNING container. Safe on the idle server (not serving
            # traffic); never touches layers of running containers.
            "docker builder prune -a -f && docker image prune -a -f",
            # Force-pull the DS image. `up -d` does NOT re-pull a tag that
            # already exists locally, so a new :latest digest would be
            # ignored and the box keeps serving the stale image (this bit us:
            # the logo fix shipped to GHCR but dev kept the old image). An
            # explicit pull fetches the new digest before recreate.
            f"cd /opt/euro-office/repo/deploy && docker compose -f {compose_file} pull documentserver",
            build_cmd,
            # Explicitly recreate documentserver onto the freshly-pulled
            # image. `up -d` usually detects the changed image ID and
            # recreates, but we force it so a stale container can never
            # survive a new image digest (the exact failure we hit: new
            # image on GHCR, box kept serving the old container).
            f"cd /opt/euro-office/repo/deploy && docker compose -f {compose_file} up -d --force-recreate documentserver",
            # Always force-recreate nginx so it re-resolves the portal/
            # documentserver container IPs. Docker reuses freed IPs on
            # recreate, and nginx caches upstream IPs at startup — if nginx
            # isn't recreated (the --no-cache path uses `up -d`, which leaves
            # unchanged containers running), it can keep a stale IP where
            # "portal" now points at the documentserver container, serving
            # the DS welcome page at "/". The re-resolving nginx config makes
            # this self-healing, but we still recreate to load config changes
            # and as a guaranteed reset.
            f"cd /opt/euro-office/repo/deploy && docker compose -f {compose_file} up -d --force-recreate nginx",
        ]
        return commands

    # ------------------------------------------------------------------
    # Slot rotation (design: .kiro/steering/n-slot-routing.md)
    # ------------------------------------------------------------------
    EDITOR_GATE = "/etc/nginx/eo-editor-gate"

    def _exec(self, env, cmd, stream=False):
        """Run one command over SSH. Returns (exit_code, stdout, stderr)."""
        client = self._get_ssh_client(env)
        try:
            self._log_cmd(cmd)
            stdin, stdout, stderr = client.exec_command(cmd)
            out = ""
            for line in iter(stdout.readline, ""):
                out += line
                if stream:
                    self._log_stream(line)
            err = stderr.read().decode()
            return stdout.channel.recv_exit_status(), out, err
        finally:
            client.close()

    def _upload(self, env, remote_path, content):
        client = self._get_ssh_client(env)
        try:
            sftp = client.open_sftp()
            with sftp.open(remote_path, "w") as f:
                f.write(content)
            sftp.close()
        finally:
            client.close()

    def _wait_fonts_settled(self, env, compose_file, timeout_s=900, sleep=5):
        """Wait until the box's DocumentServer has finished its startup font step.

        With GENERATE_FONTS=true the DS image regenerates the font index after start
        and then restarts docservice and the converter. The healthcheck passes before
        that, so without this wait a box joins a slot and drops every editor on it a
        few minutes later. deploy/scripts/ds-fonts-settled.sh (run inside the
        container) decides; it is piped in, so no copy on the box is needed.
        """
        import time
        script_path = os.path.join(REPO_ROOT, "deploy", "scripts", "ds-fonts-settled.sh")
        with open(script_path) as fh:
            script = fh.read()
        cmd = (f"cd /opt/euro-office/repo/deploy && "
               f"docker compose -f {compose_file} exec -T documentserver sh -s")
        deadline = time.time() + timeout_s
        last = ""
        while time.time() < deadline:
            if not self.running:
                return False
            client = self._get_ssh_client(env)
            try:
                stdin, stdout, stderr = client.exec_command(cmd)
                stdin.write(script)
                stdin.channel.shutdown_write()
                out = stdout.read().decode().strip()
                code = stdout.channel.recv_exit_status()
            except Exception as e:
                out, code = f"check failed: {e}", 1
            finally:
                client.close()
            if out != last:
                self._log(f"    {out}\n")
                last = out
            if code == 0:
                return True
            time.sleep(sleep)
        self._log(f"  ✗ {env['label']}: DocumentServer font step did not finish within "
                  f"{timeout_s // 60} min\n", "error")
        return False

    def _wait_box_ready(self, env, compose_file, sleep=2):
        """DS and portal healthy on one box. Returns True when both are."""
        import time
        base = f"cd /opt/euro-office/repo/deploy && docker compose -f {compose_file} exec -T "
        portal_probe = (
            "node -e \"fetch('http://localhost:3000/health')"
            ".then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""
        )
        checks = [
            ("document server", 60, base + "documentserver curl -sf http://localhost:80/healthcheck"),
            ("portal", 30, base + "portal " + portal_probe),
        ]
        for name, tries, cmd in checks:
            ok = False
            for _ in range(tries):
                if not self.running:
                    return False
                time.sleep(sleep)
                try:
                    if self._exec(env, cmd)[0] == 0:
                        ok = True
                        break
                except Exception:
                    pass
            if not ok:
                self._log(f"  ✗ {name} on {env['label']} not healthy in time\n", "error")
                return False
        return True

    def _migrate_box(self, env, compose_file, sleep=2):
        import time
        cmd = (f"cd /opt/euro-office/repo/deploy && "
               f"docker compose -f {compose_file} exec -T portal node dist/db/migrate.js")
        for _ in range(30):
            if not self.running:
                return False
            code, out, err = self._exec(env, cmd, stream=True)
            if code == 0:
                return True
            text = out + err
            if "is not running" in text or "No such service" in text or 'service "portal"' in text:
                time.sleep(sleep)
                continue
            self._log(err, "error")
            return False
        return False

    def _upgrade_box(self, env, topology, environment, compose_file, no_cache):
        """Upgrade one box and require DS + portal to come up healthy. True on success."""
        client = self._get_ssh_client(env)
        try:
            env_key = next((k for k, v in ENVIRONMENTS.items() if v is env), None)
            failed = self._run_upgrade_commands(
                client, self._upgrade_commands(topology, environment, compose_file, no_cache, env_key=env_key))
        finally:
            client.close()
        if failed:
            self._log(f"  ✗ Upgrade of {env['label']} failed.\n", "error")
            return False
        if not self._wait_box_ready(env, compose_file):
            return False
        self._log(f"  Waiting for {env['label']} DocumentServer to finish its font step...\n", "info")
        if not self._wait_fonts_settled(env, compose_file):
            return False
        if not self._wait_box_ready(env, compose_file):
            return False
        self._prune_images(env)
        return True

    def _drain_box(self, runner_env, target_ip, compose_file, timeout_s=120):
        """Save and close every document open on the box at target_ip.

        Runs the portal drain CLI on runner_env (the freshly upgraded spare) with the
        portal pointed at the TARGET box's DocumentServer over the private network.
        Tracked sessions live in shared Redis and saves go through the shared database,
        so any box can drive the drain. The box being replaced therefore does not need
        the new code, which is what makes the very first rotation possible.
        """
        code, out, err = self._exec(
            runner_env,
            f"cd /opt/euro-office/repo/deploy && docker compose -f {compose_file} exec -T "
            f"-e DS_INTERNAL_URL=http://{target_ip} portal "
            f"node dist/ds/drain-cli.js drain {timeout_s}",
        )
        for line in err.strip().splitlines()[-10:]:
            self._log(f"    {line}\n")
        last = out.strip().splitlines()[-1] if out.strip() else "(no output)"
        self._log(f"    drain result: {last}\n")
        return code == 0

    def _set_gate(self, proxy_env, on):
        cmd = f"touch {self.EDITOR_GATE}" if on else f"rm -f {self.EDITOR_GATE}"
        return self._exec(proxy_env, cmd)[0] == 0

    def _install_slots(self, proxy_env, nginx_conf, new_conf, backup):
        """Write the new proxy config, validate, reload. Restores the old one on any failure."""
        self._upload(proxy_env, "/tmp/eo-slots.new", new_conf)
        steps = f"cp {nginx_conf} {backup} && cp /tmp/eo-slots.new {nginx_conf} && nginx -t && nginx -s reload"
        code, out, err = self._exec(proxy_env, steps)
        if code != 0:
            self._log(err or out, "error")
            self._exec(proxy_env, f"[ -f {backup} ] && cp {backup} {nginx_conf} && nginx -t && nginx -s reload")
            return False
        return True

    def _run_slot_rotation(self, environment, no_cache=False):
        """
        Rotate N active slots onto freshly upgraded boxes, one slot at a time.

        Upgrade an idle box, then for each slot: hold editor page loads, drain the
        slot's current box (force-save, drop editors, wait for the closing saves), swap
        the upgraded box into the slot, release the hold, upgrade the old box, which
        becomes the next idle box. Nothing is changed in the proxy until the old box
        has been drained, so no document is ever left on a box that stops serving it.
        """
        try:
            topology = MULTI_SERVER.get(environment)
            if not topology or "slot_apps" not in topology:
                self._log(f"No slot topology defined for '{environment}'\n", "error")
                self._set_status("Failed", "red")
                return
            proxy_env = ENVIRONMENTS[topology["proxy"]]
            compose_file = topology["compose_file"]
            ips = topology["private_ips"]
            key_by_ip = {ips[k]: k for k in topology["slot_apps"]}
            nginx_conf = topology["nginx_conf"]
            backup = "/root/eo.conf.pre-rotate"
            unset = [k for k in topology["slot_apps"] if not ENVIRONMENTS[k]["host"]]
            if unset:
                self._log(f"  ✗ No public IP set for {unset} in ENVIRONMENTS. Set it first.\n", "error")
                self._set_status("Failed - host not set", "red")
                return

            self._set_status("Slot rotation in progress...", "orange")
            self._log_header(f"Slot rotation on {environment}")

            code, conf, err = self._exec(proxy_env, f"cat {nginx_conf}")
            if code != 0:
                self._log(f"  ✗ Cannot read {nginx_conf}: {err}\n", "error")
                self._set_status("Failed - proxy unreadable", "red")
                return
            if "eo-editor-gate" not in conf:
                self._log("  ✗ The proxy does not have the slots config with the rotation hold. "
                          f"Install {topology['slots_conf_src']} with {topology['slots_install']} first.\n", "error")
                self._set_status("Failed - proxy config out of date", "red")
                return
            try:
                slots = slot_rotation.parse_slots(conf)
            except slot_rotation.SlotConfigError as e:
                self._log(f"  ✗ {e}\n", "error")
                self._set_status("Failed - proxy slots unreadable", "red")
                return
            unknown = [ip for ip in slots if ip not in key_by_ip]
            if unknown:
                self._log(f"  ✗ Slot boxes {unknown} are not in the configured host list.\n", "error")
                self._set_status("Failed - unknown slot box", "red")
                return
            all_ips = [ips[k] for k in topology["slot_apps"]]
            idle = slot_rotation.idle_boxes(slots, all_ips)
            if not idle:
                self._log("  ✗ No idle box to rotate onto. Every box is already in a slot.\n", "error")
                self._set_status("Failed - no idle box", "red")
                return

            def label(ip):
                return ENVIRONMENTS[key_by_ip[ip]]["label"]

            self._log(f"  Slots: {[label(s) for s in slots]}\n", "info")
            self._log(f"  Idle:  {[label(s) for s in idle]}\n", "info")

            # Upgrade the first idle box, check it, run migrations once (shared database).
            spare = idle[0]
            spare_env = ENVIRONMENTS[key_by_ip[spare]]
            self._log(f"\n→ Upgrading idle box {label(spare)}...\n", "info")
            if not self._upgrade_box(spare_env, topology, environment, compose_file, no_cache):
                self._set_status("Failed - idle upgrade error", "red")
                return
            self._log(f"\n→ Running DB migrations on {label(spare)}...\n", "info")
            if not self._migrate_box(spare_env, compose_file):
                self._log("  ✗ Migrations failed. Nothing was changed on the proxy.\n", "error")
                self._set_status("Failed - migration error", "red")
                return
            self._log("  ✓ Migrations complete\n", "success")

            for index in range(len(slots)):
                if not self.running:
                    return
                old = slots[index]
                old_env = ENVIRONMENTS[key_by_ip[old]]
                self._log(f"\n=== Slot {index + 1}: {label(old)} -> {label(spare)} ===\n", "info")

                # 1. Hold editor page loads so no editor opens on the box being replaced.
                if not self._set_gate(proxy_env, True):
                    self._log("  ✗ Could not set the rotation hold. Stopping.\n", "error")
                    self._set_status("Failed - proxy hold", "red")
                    return

                # 2. Drain the old box while the slot still points at it. Run it twice:
                #    the second pass catches anyone who connected during the first.
                self._log(f"→ Draining {label(old)} from {label(spare)} (save, drop editors, wait for closing saves)...\n", "info")
                drained = (self._drain_box(spare_env, old, compose_file)
                           and self._drain_box(spare_env, old, compose_file))
                if not drained:
                    self._set_gate(proxy_env, False)
                    self._log(f"  ✗ Drain of {label(old)} did not finish cleanly. The slot was NOT swapped; "
                              f"traffic still goes to {label(old)}. Users may need to reload.\n", "error")
                    self._set_status("Failed - drain", "red")
                    return

                # 3. Swap the upgraded box into the slot.
                new_slots = slot_rotation.replace_slot(slots, index, spare)
                try:
                    new_conf = slot_rotation.render(conf, new_slots)
                except slot_rotation.SlotConfigError as e:
                    self._set_gate(proxy_env, False)
                    self._log(f"  ✗ {e}\n", "error")
                    self._set_status("Failed - proxy config", "red")
                    return
                self._log(f"→ Swapping slot {index + 1} to {label(spare)}...\n", "info")
                if not self._install_slots(proxy_env, nginx_conf, new_conf, backup):
                    self._set_gate(proxy_env, False)
                    self._log("  ✗ Proxy rejected the new config and was restored.\n", "error")
                    self._set_status("Failed - swap", "red")
                    return
                slots, conf = new_slots, new_conf

                # 4. Release the hold: reloaded editors now open on the new box.
                self._set_gate(proxy_env, False)
                self._log(f"  ✓ Slot {index + 1} is now {label(spare)}\n", "success")

                # 5. Upgrade the old box; it is the spare for the next slot.
                self._log(f"\n→ Upgrading {label(old)}...\n", "info")
                if not self._upgrade_box(old_env, topology, environment, compose_file, no_cache):
                    self._log(f"  ✗ {label(old)} failed to upgrade. Slot {index + 1} is serving from "
                              f"{label(slots[index])}; the remaining slots were not rotated.\n", "error")
                    self._set_status("Failed - old box upgrade", "red")
                    return
                spare = old
                spare_env = old_env

            self._log("\n✓ Slot rotation complete\n", "success")
            self._log(f"  Slots: {[label(s) for s in slots]}\n", "info")
            self._log(f"  Idle:  {[label(s) for s in slot_rotation.idle_boxes(slots, all_ips)]}\n", "info")
            self._set_status("Done", "green")
        except Exception as e:
            try:
                self._set_gate(ENVIRONMENTS[MULTI_SERVER[environment]["proxy"]], False)
            except Exception:
                pass
            self._log(f"\n✗ Error: {e}\n", "error")
            self._set_status("Error", "red")
        finally:
            self._set_running(False)

    def _run_bluegreen_deploy(self, environment, no_cache=False):
        """
        Blue-green deploy:
        1. Determine which server is currently active (receiving traffic)
        2. Upgrade the IDLE server
        3. Force-save on the ACTIVE server
        4. Flip proxy to the freshly-upgraded idle server
        5. Upgrade the now-idle former-active server
        Result: both servers upgraded, zero data loss, minimal disruption.
        """
        import time

        try:
            topology = MULTI_SERVER.get(environment)
            if not topology:
                self._log(f"No multi-server topology defined for '{environment}'\n", "error")
                self._set_status("Failed", "red")
                return

            proxy_env = ENVIRONMENTS[topology["proxy"]]
            app_keys = topology["apps"]
            compose_file = topology["compose_file"]
            private_ips = topology["private_ips"]
            nginx_conf = topology["nginx_conf"]

            self._set_status("Blue-green deploy in progress...", "orange")
            self._log_header(f"Blue-green deploy to {environment}")

            # Determine which server is currently active by checking nginx config
            self._log("→ Detecting active server...\n", "info")
            client = self._get_ssh_client(proxy_env)
            stdin, stdout, stderr = client.exec_command(f"cat {nginx_conf}")
            nginx_content = stdout.read().decode()
            client.close()

            if "upstream ds_docs" in nginx_content:
                self._log("  ✗ The proxy uses the slots config (ds_docs). Blue-Green would break it. "
                          "Use 'Rotate slots' instead.\n", "error")
                self._set_status("Failed - proxy uses slots", "red")
                return

            # Find which servers are NOT commented out
            active_key = None
            idle_key = None
            for app_key in app_keys:
                ip = private_ips[app_key]
                # If the line is commented, this server is idle
                if f"# server {ip}" in nginx_content:
                    idle_key = app_key
                else:
                    active_key = app_key

            # If both are active (first deploy or normal state), 
            # comment out B to establish blue-green baseline
            if idle_key is None:
                self._log("  Both servers active — establishing blue-green baseline...\n", "info")
                idle_key = app_keys[1]
                active_key = app_keys[0]
                # Comment out idle server in nginx
                idle_ip_init = private_ips[idle_key]
                client = self._get_ssh_client(proxy_env)
                stdin, stdout, stderr = client.exec_command(
                    f"sed -i 's|server {idle_ip_init}:80;|# server {idle_ip_init}:80; # draining|' "
                    f"{nginx_conf} && nginx -s reload"
                )
                stdout.channel.recv_exit_status()
                client.close()
                self._log(f"  ✓ Baseline set: {ENVIRONMENTS[active_key]['label']} active, {ENVIRONMENTS[idle_key]['label']} idle\n", "success")

            active_env = ENVIRONMENTS[active_key]
            idle_env = ENVIRONMENTS[idle_key]
            active_ip = private_ips[active_key]
            idle_ip = private_ips[idle_key]

            self._log(f"  Active: {active_env['label']} ({active_ip})\n", "info")
            self._log(f"  Idle:   {idle_env['label']} ({idle_ip})\n", "info")

            if not self.running:
                return

            # Step 1: Upgrade the idle server
            self._log(f"\n→ Upgrading idle server ({idle_env['label']})...\n", "info")
            client = self._get_ssh_client(idle_env)
            commands = self._upgrade_commands(topology, environment, compose_file, no_cache, env_key=idle_key)
            failed_cmd = self._run_upgrade_commands(client, commands)
            client.close()
            if failed_cmd:
                self._log(
                    f"  ✗ Upgrade of {idle_env['label']} failed. Stopping before any traffic change; "
                    f"{active_env['label']} (active) is untouched.\n", "error")
                self._set_status("Failed - idle upgrade error", "red")
                return
            self._log(f"  ✓ {idle_env['label']} upgraded\n", "success")

            if not self.running:
                return

            # Step 2: Wait for idle server health check
            self._log(f"\n→ Waiting for {idle_env['label']} health check...\n", "info")
            healthy = False
            for attempt in range(60):
                time.sleep(2)
                try:
                    client = self._get_ssh_client(idle_env)
                    stdin, stdout, stderr = client.exec_command(
                        f"cd /opt/euro-office/repo/deploy && "
                        f"docker compose -f {compose_file} exec -T documentserver "
                        f"curl -sf http://localhost:80/healthcheck"
                    )
                    exit_code = stdout.channel.recv_exit_status()
                    client.close()
                    if exit_code == 0:
                        healthy = True
                        break
                except Exception:
                    pass
            if not healthy:
                self._log("  ✗ Health check failed after 120s!\n", "error")
                self._set_status("Failed - idle server unhealthy", "red")
                return
            self._log("  ✓ Health check passed\n", "success")

            # Step 2a: The portal must be healthy too. The DS check above says nothing
            # about the portal, and users are flipped onto this box next.
            self._log(f"\n→ Waiting for portal health on {idle_env['label']}...\n", "info")
            portal_ok = False
            for attempt in range(30):
                if not self.running:
                    return
                time.sleep(2)
                try:
                    client = self._get_ssh_client(idle_env)
                    stdin, stdout, stderr = client.exec_command(
                        f"cd /opt/euro-office/repo/deploy && "
                        f"docker compose -f {compose_file} exec -T portal "
                        f"node -e \"fetch('http://localhost:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""
                    )
                    exit_code = stdout.channel.recv_exit_status()
                    client.close()
                    if exit_code == 0:
                        portal_ok = True
                        break
                except Exception:
                    pass
            if not portal_ok:
                self._log("  ✗ Portal health check failed after 60s! Not flipping traffic.\n", "error")
                self._set_status("Failed - portal unhealthy", "red")
                return
            self._log("  ✓ Portal healthy\n", "success")

            # The font step restarts DS a few minutes after start; flipping traffic
            # before it would drop every user a few minutes later.
            self._log(f"\n→ Waiting for {idle_env['label']} DocumentServer to finish its font step...\n", "info")
            if not self._wait_fonts_settled(idle_env, compose_file):
                self._set_status("Failed - font step did not finish", "red")
                return
            if not self._wait_box_ready(idle_env, compose_file):
                self._log("  ✗ Not healthy after the font step. Not flipping traffic.\n", "error")
                self._set_status("Failed - unhealthy after font step", "red")
                return
            self._log("  ✓ Font step finished, box healthy\n", "success")

            # Only now that the new stack is confirmed healthy is it safe to drop old
            # images. Pruning earlier meant a failed build also deleted the last
            # working image.
            self._prune_images(idle_env)

            if not self.running:
                return

            # Step 2b: Run DB migrations on the idle box BEFORE flipping traffic.
            # Runs here (not in the upgrade command list) for two reasons:
            #   1. The portal container is confirmed up by now, so `exec` won't
            #      race a not-yet-started portal (the old bug: migrate ran last,
            #      sometimes before the portal was ready, and failed silently).
            #   2. A migration failure MUST abort the deploy — we return before
            #      the proxy flip, so traffic keeps hitting the old (good) box
            #      instead of flipping to a box whose schema didn't update.
            # Migrations are idempotent, so re-running on each deploy is safe.
            self._log(f"\n→ Running DB migrations on {idle_env['label']}...\n", "info")
            migrate_ok = False
            for attempt in range(30):  # wait up to ~60s for the portal to accept exec
                if not self.running:
                    return
                client = self._get_ssh_client(idle_env)
                stdin, stdout, stderr = client.exec_command(
                    f"cd /opt/euro-office/repo/deploy && "
                    f"docker compose -f {compose_file} exec -T portal node dist/db/migrate.js"
                )
                out = ""
                for line in iter(stdout.readline, ""):
                    out += line
                    self._log_stream(line)
                err = stderr.read().decode()
                exit_code = stdout.channel.recv_exit_status()
                client.close()
                if exit_code == 0:
                    migrate_ok = True
                    break
                # Portal may not be accepting exec yet; retry a few times before
                # treating it as a real migration failure.
                if "is not running" in (out + err) or "No such service" in (out + err) or "service \"portal\"" in (out + err):
                    time.sleep(2)
                    continue
                # A genuine migration error (bad SQL, DB unreachable): stop here.
                self._log(err, "error")
                break
            if not migrate_ok:
                self._log("  ✗ Migrations failed — aborting before flip. Active server unchanged.\n", "error")
                self._set_status("Failed - migration error", "red")
                return
            self._log("  ✓ Migrations complete\n", "success")

            if not self.running:
                return

            # Step 3: Force-save BEFORE flipping (callback URL still resolves to this server)
            self._log(f"\n→ Force-saving documents on {active_env['label']} (pre-flip)...\n", "info")
            client = self._get_ssh_client(active_env)
            stdin, stdout, stderr = client.exec_command(
                "curl -s -X POST 'http://localhost:80/api/internal/forcesave?strategy=both&concurrency=10'"
            )
            result = stdout.read().decode()
            stdout.channel.recv_exit_status()
            client.close()
            self._log(f"  Response: {result}\n")
            self._log("  ✓ Force save complete\n", "success")

            if not self.running:
                return

            # Step 4: Flip proxy — now safe because all edits are persisted
            self._log(f"\n→ Flipping proxy: {active_env['label']} → {idle_env['label']}...\n", "info")
            client = self._get_ssh_client(proxy_env)
            # Ensure idle is uncommented and active is commented
            flip_cmd = (
                f"sed -i "
                f"'s|server {idle_ip}:80;|server {idle_ip}:80;|; "
                f"s|# server {idle_ip}:80; # draining|server {idle_ip}:80;|; "
                f"s|server {active_ip}:80;|# server {active_ip}:80; # draining|' "
                f"{nginx_conf} && nginx -s reload"
            )
            stdin, stdout, stderr = client.exec_command(flip_cmd)
            stdout.channel.recv_exit_status()
            client.close()
            self._log(f"  ✓ Traffic now going to {idle_env['label']}\n", "success")

            if not self.running:
                return

            # Stop nginx on old active server to kill WebSocket connections (prevents further edits)
            self._log(f"\n→ Stopping nginx on {active_env['label']} (disconnecting users)...\n", "info")
            client = self._get_ssh_client(active_env)
            stdin, stdout, stderr = client.exec_command(
                f"cd /opt/euro-office/repo/deploy && docker compose -f {compose_file} stop nginx"
            )
            stdout.channel.recv_exit_status()
            client.close()
            self._log("  ✓ Users disconnected\n", "success")

            # Second forcesave — DS flushes when websockets disconnect, hit portal directly
            # self._log(f"\n→ Final force-save on {active_env['label']} (post-disconnect)...\n", "info")
            # client = self._get_ssh_client(active_env)
            # stdin, stdout, stderr = client.exec_command(
            #     f"cd /opt/euro-office/repo/deploy && "
            #     f"docker compose -f {compose_file} exec -T portal "
            #     f"node -e \"fetch('http://localhost:3000/api/internal/forcesave?strategy=both&concurrency=10', {{method:'POST'}}).then(r=>r.json()).then(d=>console.log(JSON.stringify(d))).catch(e=>console.error(e))\""
            # )
            # result2 = stdout.read().decode()
            # stdout.channel.recv_exit_status()
            # client.close()
            # self._log(f"  Response: {result2}\n")
            # self._log("  ✓ Final force save complete\n", "success")

            if not self.running:
                return

            # Step 5: Upgrade the former-active (now idle) server
            self._log(f"\n→ Upgrading {active_env['label']} (now idle)...\n", "info")
            client = self._get_ssh_client(active_env)
            # Rebuilt for THIS box: its own DS_PEER_URLS entry is its local DocumentServer.
            commands = self._upgrade_commands(topology, environment, compose_file, no_cache, env_key=active_key)
            failed_cmd = self._run_upgrade_commands(client, commands)
            client.close()
            if failed_cmd:
                self._log(
                    f"  ✗ Upgrade of {active_env['label']} failed. Traffic is already on "
                    f"{idle_env['label']} and unaffected; {active_env['label']} needs a re-deploy.\n", "error")
                self._set_status("Failed - second box upgrade error", "red")
                return
            self._prune_images(active_env)
            self._log(f"  ✓ {active_env['label']} upgraded (remains idle until next deploy)\n", "success")

            self._log(f"\n✓ Blue-green deploy complete!\n", "success")
            self._log(f"  Active: {idle_env['label']}\n", "info")
            self._log(f"  Idle:   {active_env['label']} (will become active on next deploy)\n", "info")
            self._set_status("Done", "green")

        except Exception as e:
            self._log(f"\n✗ Error: {e}\n", "error")
            self._set_status("Error", "red")
        finally:
            self._set_running(False)

def main():
    root = tk.Tk()
    app = DeployHelper(root)
    root.mainloop()


if __name__ == "__main__":
    main()
