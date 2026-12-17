#!/usr/bin/env bash
# One-time setup of RSSListener on an Oracle Cloud "Always Free" server running Ubuntu.
# Safe to run again: it keeps your settings and data and only changes what you ask for.
#
#   sudo ./deploy/oracle/setup.sh                         # HTTPS on <your-ip>.sslip.io (no domain needed)
#   sudo ./deploy/oracle/setup.sh --domain rss.example.com
#   sudo ./deploy/oracle/setup.sh --email-domain in.example.com   # receive newsletters by email
#   sudo ./deploy/oracle/setup.sh --browser                # also read JavaScript-heavy sites
#
# See deploy/oracle/README.md for the whole guide.
set -euo pipefail

HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
ENV_FILE="$REPO/.env"
CTL="$HERE/rsslistener"

DOMAIN_ARG="" EMAIL_DOMAIN="" BROWSER="" ADMIN_EMAIL="" SKIP_ADMIN=""
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN_ARG="${2:?--domain needs a value}"; shift 2 ;;
    --email-domain) EMAIL_DOMAIN="${2:?--email-domain needs a value}"; shift 2 ;;
    --browser) BROWSER="true"; shift ;;
    --no-browser) BROWSER="false"; shift ;;
    --admin) ADMIN_EMAIL="${2:?--admin needs an email address}"; shift 2 ;;
    --no-admin) SKIP_ADMIN=1; shift ;;
    -h | --help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 1 ;;
  esac
done

step() { printf '\n\033[1;31m==>\033[0m \033[1m%s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() { printf '\nError: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run this with sudo: sudo $0 $*"
# shellcheck disable=SC1091
. /etc/os-release
[ "${ID:-}" = "ubuntu" ] || die "this script is for Ubuntu (you have ${PRETTY_NAME:-an unknown system}). Create the server with an Ubuntu image."
OWNER="${SUDO_USER:-ubuntu}"
OWNER_HOME="$(getent passwd "$OWNER" | cut -d: -f6)"

set_env() { # set_env KEY VALUE → write KEY=VALUE into .env, replacing an earlier value
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  grep -v "^$key=" "$ENV_FILE" > "$tmp" || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  cat "$tmp" > "$ENV_FILE"
  rm -f "$tmp"
}
get_env() { sed -n "s/^$1=//p" "$ENV_FILE" 2>/dev/null | tail -n 1 | sed -e 's/^"//' -e 's/"$//'; }

# ─── 1. Memory ────────────────────────────────────────────────────────────────
mem_mb=$(( $(sed -n 's/^MemTotal: *\([0-9]*\).*/\1/p' /proc/meminfo) / 1024 ))
if [ "$mem_mb" -lt 3000 ] && [ -z "$(swapon --show --noheadings)" ]; then
  step "Adding 2 GB of swap (this server has ${mem_mb} MB of memory)"
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# ─── 2. Docker ────────────────────────────────────────────────────────────────
if ! docker compose version >/dev/null 2>&1; then
  step "Installing Docker"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -yq ca-certificates curl openssl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get install -yq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker >/dev/null 2>&1
usermod -aG docker "$OWNER"

# ─── 3. Server firewall ───────────────────────────────────────────────────────
# Oracle's Ubuntu images block every incoming port except SSH. Open web (and mail if used).
ports="80 443"
[ -n "$EMAIL_DOMAIN" ] || [ "$(get_env SMTP_PUBLISH)" = "25" ] && ports="$ports 25"
step "Opening ports $ports in the server firewall"
rules=/etc/iptables/rules.v4
for p in $ports; do
  for proto in tcp $([ "$p" = 443 ] && echo udp); do
    if ! iptables -C INPUT -p "$proto" --dport "$p" -m state --state NEW -j ACCEPT 2>/dev/null; then
      pos=$(iptables -L INPUT --line-numbers -n | awk '$2=="REJECT"{print $1; exit}')
      if [ -n "$pos" ]; then
        iptables -I INPUT "$pos" -p "$proto" --dport "$p" -m state --state NEW -j ACCEPT
      fi
    fi
    line="-A INPUT -p $proto -m state --state NEW -m $proto --dport $p -j ACCEPT"
    if [ -f "$rules" ] && ! grep -qxF -- "$line" "$rules"; then
      # Save it for restarts: put it just before the "reject everything else" line.
      awk -v add="$line" '!done && /^-A INPUT .*-j REJECT/ {print add; done=1} {print}' "$rules" > "$rules.new"
      cat "$rules.new" > "$rules" && rm -f "$rules.new"
    fi
  done
done

# ─── 4. Settings (.env) ───────────────────────────────────────────────────────
first_install=""
if [ ! -f "$ENV_FILE" ]; then
  first_install=1
  step "Creating settings in $ENV_FILE"
  umask 077
  cat > "$ENV_FILE" <<EOF
# RSSListener settings, created by deploy/oracle/setup.sh on $(date -u +%Y-%m-%d).
# Keep this file private. After a change, run: deploy/oracle/rsslistener start
# All other settings are explained in .env.example.
SECRET_KEY=$(openssl rand -hex 32)
REGISTRATION=closed
SMTP_URL=file
ALLOW_PRIVATE_NETWORKS=false
SMTP_PUBLISH=127.0.0.1:2525
WITH_BROWSER=false
BROWSER_RENDERING=false
EOF
  umask 022
fi
chown "$OWNER":"$OWNER" "$ENV_FILE"
chmod 600 "$ENV_FILE"

domain="$DOMAIN_ARG"
[ -n "$domain" ] || domain="$(get_env DOMAIN)"
if [ -z "$domain" ]; then
  step "Finding this server's public address"
  ip="$(curl -4 -fsS --max-time 10 https://api.ipify.org || curl -4 -fsS --max-time 10 https://ifconfig.me || true)"
  [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "could not find the public IP address. Run again with --domain YOUR.DOMAIN"
  domain="${ip//./-}.sslip.io"
  note "No domain given, so using $domain (it always points to $ip)."
fi
previous="$(get_env DOMAIN)"
set_env DOMAIN "$domain"
set_env PUBLIC_URL "https://$domain"
# Values that setup.sh filled in from the old address follow the new one; your own values stay.
mail_from="$(get_env MAIL_FROM)"
if [ -z "$mail_from" ] || [ "$mail_from" = "RSSListener <rsslistener@$previous>" ]; then
  set_env MAIL_FROM "\"RSSListener <rsslistener@$domain>\""
fi
if [ -n "$EMAIL_DOMAIN" ]; then
  set_env INBOUND_DOMAIN "$EMAIL_DOMAIN"
  set_env SMTP_PUBLISH 25
elif [ -z "$(get_env INBOUND_DOMAIN)" ] || [ "$(get_env INBOUND_DOMAIN)" = "$previous" ]; then
  set_env INBOUND_DOMAIN "$domain"
fi
if [ -n "$BROWSER" ]; then
  set_env WITH_BROWSER "$BROWSER"
  set_env BROWSER_RENDERING "$BROWSER"
fi

# ─── 5. Start ─────────────────────────────────────────────────────────────────
step "Starting RSSListener"
sudo -u "$OWNER" -g docker -H "$CTL" start

# ─── 6. Daily backup ──────────────────────────────────────────────────────────
step "Turning on a daily backup (kept in $OWNER_HOME/rsslistener-backups)"
cat > /etc/systemd/system/rsslistener-backup.service <<EOF
[Unit]
Description=RSSListener daily backup
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
User=$OWNER
Group=docker
Environment=HOME=$OWNER_HOME
Environment=BACKUP_DIR=$OWNER_HOME/rsslistener-backups
ExecStart=$CTL backup
EOF
cat > /etc/systemd/system/rsslistener-backup.timer <<'EOF'
[Unit]
Description=RSSListener daily backup

[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=30m
Persistent=true

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now rsslistener-backup.timer >/dev/null 2>&1

# ─── 7. HTTPS check ───────────────────────────────────────────────────────────
step "Waiting for the HTTPS certificate (up to 2 minutes)"
https_ok=""
for _ in $(seq 1 24); do
  if curl -fsS --max-time 5 --resolve "$domain:443:127.0.0.1" "https://$domain/healthz" >/dev/null 2>&1; then
    https_ok=1
    break
  fi
  sleep 5
done

# ─── 8. Admin account ─────────────────────────────────────────────────────────
users="$(sudo -u "$OWNER" -g docker -H "$CTL" cli users:count 2>/dev/null | tr -dc '0-9' || true)"
if [ -z "$SKIP_ADMIN" ] && [ "${users:-0}" = "0" ]; then
  step "Creating your admin account"
  if [ -z "$ADMIN_EMAIL" ] && [ -t 0 ]; then read -r -p "    Your email address (used to sign in): " ADMIN_EMAIL; fi
  if [ -n "$ADMIN_EMAIL" ]; then
    sudo -u "$OWNER" -g docker -H "$CTL" admin "$ADMIN_EMAIL"
  else
    note "Skipped. Create it later with: deploy/oracle/rsslistener admin you@example.com"
  fi
fi

# ─── Done ─────────────────────────────────────────────────────────────────────
echo
if [ -n "$https_ok" ]; then
  step "Done. RSSListener is live at https://$domain"
else
  step "RSSListener is running, but HTTPS is not ready yet"
  note "The usual reason: ports 80 and 443 are not open in Oracle Cloud's network settings."
  note "Open them as shown in deploy/oracle/README.md (step 3), wait a minute, then open https://$domain"
  note "To see what is happening: deploy/oracle/rsslistener logs caddy"
fi
[ -z "$first_install" ] || note "Nobody else can sign up. Add people with: deploy/oracle/rsslistener add-user their@email"
if [ "$(get_env SMTP_PUBLISH)" = "25" ]; then
  note "Newsletters: add an MX record for $(get_env INBOUND_DOMAIN) pointing to $domain (see the README)."
fi
note "Everyday commands: deploy/oracle/rsslistener help"
note "Log out and back in once so you can run them without sudo."
