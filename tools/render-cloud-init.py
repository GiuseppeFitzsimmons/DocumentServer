#!/usr/bin/env python3
"""Render the Euronodes cloud-init templates into pasteable files.

Usage:
    python3 tools/render-cloud-init.py dev          # renders db, app-a, app-b, proxy
    python3 tools/render-cloud-init.py prod
    python3 tools/render-cloud-init.py dev app-a    # one role only

Values come from infra/<env>/terraform.tfvars (same keys the deploy helper reads).
Output goes to infra/euronodes/rendered/<env>/ which is gitignored, because the
rendered files contain secrets. Paste the file contents into the "user data" /
cloud-init field when creating the VPS. Nothing is printed except file paths.
"""
import base64
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEMPLATES = os.path.join(ROOT, "infra", "euronodes")

# Private VLAN layout. Mirrors the addresses already used by deploy-helper.py.
ENVS = {
    "dev": {
        "cidr": "10.0.1.0/24", "prefix": "24",
        "db": "10.0.1.10", "app-a": "10.0.1.11", "app-b": "10.0.1.12", "app-c": "10.0.1.13",
        "proxy": "10.0.1.1",
        "default_domain": "dev.eurobureau.eu",
    },
    "prod": {
        "cidr": "10.0.0.0/24", "prefix": "24",
        "db": "10.0.0.10", "app-a": "10.0.0.11", "app-b": "10.0.0.12", "app-c": "10.0.0.13", "proxy": "10.0.0.2",
        "default_domain": "eurobureau.eu",
    },
}

# role -> template file
ROLE_TEMPLATE = {
    "db": "cloud-init-db.yaml",
    "app-a": "cloud-init-app.yaml",
    "app-b": "cloud-init-app.yaml",
    "app-c": "cloud-init-app.yaml",
    "proxy": "cloud-init-proxy.yaml",
}

# (env, role) -> template override, for roles that differ per environment.
ENV_TEMPLATE_OVERRIDES = {
    ("prod", "proxy"): "cloud-init-proxy-prod.yaml",
}

SECRET_KEYS = {"jwt_secret", "db_password", "session_secret", "s3_access_key", "s3_secret_key",
               "smtp_pass", "payhip_api_key"}


def read_tfvars(path):
    values = {}
    try:
        with open(path) as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, _, raw = line.partition("=")
                values[key.strip()] = raw.strip().strip('"')
    except FileNotFoundError:
        sys.exit(f"Missing {path}")
    return values


def build_vars(env, role):
    cfg = ENVS[env]
    tf = read_tfvars(os.path.join(ROOT, "infra", env, "terraform.tfvars"))
    v = {
        "domain": tf.get("dev_domain") or tf.get("domain") or cfg["default_domain"],
        "repo_url": tf.get("repo_url", "https://github.com/GiuseppeFitzsimmons/DocumentServer.git"),
        "jwt_secret": tf.get("jwt_secret", ""),
        "db_password": tf.get("db_password", ""),
        "session_secret": tf.get("session_secret", ""),
        "s3_endpoint": tf.get("ovh_s3_endpoint", ""),
        "s3_bucket": tf.get("ovh_s3_bucket", ""),
        "s3_access_key": tf.get("ovh_s3_access_key", ""),
        "s3_secret_key": tf.get("ovh_s3_secret_key", ""),
        "s3_region": tf.get("ovh_s3_region", "par"),
        "smtp_host": tf.get("smtp_host", ""),
        "smtp_port": tf.get("smtp_port", "587"),
        "smtp_user": tf.get("smtp_user", ""),
        "smtp_pass": tf.get("smtp_pass", ""),
        "payhip_api_key": tf.get("payhip_api_key", ""),
        "payhip_storage_products": tf.get("payhip_storage_products", ""),
        "vlan_ip": cfg[role],
        "vlan_prefix": cfg["prefix"],
        "vlan_cidr": cfg["cidr"],
        "db_host": cfg["db"],
        "redis_host": cfg["db"],
        "app_a_ip": cfg["app-a"],
        "app_b_ip": cfg["app-b"],
    }
    # Inlined so the proxy needs no repo checkout. Only used by templates that reference it.
    refresh_script = os.path.join(ROOT, "deploy", "scripts", "refresh-cidrs-nginx.sh")
    with open(refresh_script, "rb") as fh:
        v["refresh_cidrs_b64"] = base64.b64encode(fh.read()).decode()
    for key in ("jwt_secret", "db_password", "session_secret"):
        if not v[key]:
            sys.exit(f"{key} is empty in infra/{env}/terraform.tfvars")
    return v


def render(template_text, variables, name):
    missing = set()

    def sub(match):
        key = match.group(1)
        if key not in variables:
            missing.add(key)
            return match.group(0)
        return variables[key]

    out = re.sub(r"\$\{(\w+)\}", sub, template_text)
    if missing:
        sys.exit(f"{name}: no value for {sorted(missing)}")
    return out


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in ENVS:
        sys.exit(__doc__)
    env = sys.argv[1]
    roles = sys.argv[2:] or [r for r in ROLE_TEMPLATE if r in ENVS[env]]
    out_dir = os.path.join(TEMPLATES, "rendered", env)
    os.makedirs(out_dir, exist_ok=True)

    for role in roles:
        if role not in ROLE_TEMPLATE or role not in ENVS[env]:
            sys.exit(f"Unknown role {role}. Choose from {list(ROLE_TEMPLATE)}")
        template = ENV_TEMPLATE_OVERRIDES.get((env, role), ROLE_TEMPLATE[role])
        with open(os.path.join(TEMPLATES, template)) as fh:
            text = fh.read()
        rendered = render(text, build_vars(env, role), template)
        dest = os.path.join(out_dir, f"{env}-{role}.yaml")
        with open(dest, "w") as fh:
            fh.write(rendered)
        os.chmod(dest, 0o600)
        print(os.path.relpath(dest, ROOT))


if __name__ == "__main__":
    main()
