#!/usr/bin/env bash
# Install and configure PostgreSQL for chessmoments.com on hetz-stock (Ubuntu 26.04), as root:
#
#   sudo bash ops/postgres/install.sh            # localhost only (enough: Hyperdrive comes in through the tunnel)
#   sudo TAILSCALE_IP=100.77.91.56 bash ops/postgres/install.sh
#                                                 # also let cm_owner in from the Mac mini over Tailscale
#                                                 # (TAILNET_CLIENTS, default its address 100.120.87.91);
#                                                 # remembered for later runs, TAILSCALE_IP=off removes it
#
# Safe to run again (after editing the files next to it, or to repair a drifted setup): it reloads the
# settings and restarts Postgres only when a changed setting needs it. It never prints a password and
# never changes one that exists. What it does:
#   1. installs Ubuntu's postgresql-18 (one cluster, "main", locale C.UTF-8 from PostgreSQL's builtin
#      provider, like Neon's databases: no glibc collation changes on OS upgrades);
#   2. installs postgresql.conf (conf.d/50-chessmoments.conf), the listen addresses (60-listen.conf),
#      pg_hba.conf and pg_ident.conf (the original Debian files are kept as *.orig);
#   3. adds systemd drop-ins: postgresql@.service (OOM policy, restart) and system-postgresql.slice (CPU
#      priority over the engine and renders, no swap);
#   4. creates the roles cm_owner (owns the database; imports) and cm_web (Hyperdrive), with random
#      passwords kept in /etc/cm-db/<role>.password (root only), and the database cm_games with pg_trgm
#      (a deleted password file gets a new password: README "Secrets" rotates cm_web's without an outage);
#   5. once the tables exist (after migrate-from-neon.sh): the site's own schema scripts (scripts/*.pg.sql,
#      idempotent: a rerun applies their additions), scripts/db/grants.sql and the games indexes
#      (scripts/twic/indexes.pg.sql; a busy games table only warns);
#   6. installs the backup, health-check and monthly restore-drill timers (cm-db-backup, cm-db-check,
#      cm-db-restore-test) and the restore command cm-db-restore.
# Postgres listens on localhost (and the Tailscale IP when given): there is no firewall on this box,
# so it must never listen on 0.0.0.0. Hyperdrive reaches it through the Cloudflare Tunnel (tunnel.sh).
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
KIT=$(cd "$HERE/../.." && pwd)            # repo root (or the unpacked kit): needs ops/postgres and scripts/db
DB=cm_games
CLUSTER=${CLUSTER:-main}
# The version of the cluster on 5432 (so reruns after a major upgrade pick the new one), else Ubuntu 26.04's.
PGMAJOR=${PGMAJOR:-$( (pg_lsclusters -h 2>/dev/null || true) | awk -v c="$CLUSTER" '$2 == c && $3 == 5432 { print $1; exit }')}
PGMAJOR=${PGMAJOR:-18}
ETC=/etc/cm-db
BACKUP_DIR=${BACKUP_DIR:-/var/backups/cm-db}
LIB=/usr/local/lib/cm-db                             # what cm-db-restore needs from the kit (schema, grants)
# The Tailscale settings of an earlier run, unless given again.
saved_ip='' saved_clients=''
if [ -f "$ETC/install.env" ]; then
  saved_ip=$(sed -n 's/^TAILSCALE_IP=//p' "$ETC/install.env")
  saved_clients=$(sed -n 's/^TAILNET_CLIENTS=//p' "$ETC/install.env")
fi
TAILSCALE_IP=${TAILSCALE_IP-$saved_ip}
[ "$TAILSCALE_IP" = off ] && TAILSCALE_IP=
TAILNET_CLIENTS=${TAILNET_CLIENTS:-${saved_clients:-100.120.87.91}}   # tailnet addresses allowed in as cm_owner

say() { printf '\n== %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root (sudo)"
for f in db/grants.sql analysis.pg.sql annotation.pg.sql uploads.pg.sql moments.pg.sql twic/indexes.pg.sql; do
  [ -f "$KIT/scripts/$f" ] || die "scripts/$f not found next to the kit ($KIT)"
done
if [ -n "$TAILSCALE_IP" ]; then
  [[ $TAILSCALE_IP =~ ^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || die "TAILSCALE_IP must be a 100.64.0.0/10 address"
  for c in $TAILNET_CLIENTS; do
    [[ $c =~ ^100\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || die "TAILNET_CLIENTS: $c is not a Tailscale IPv4 address"
  done
fi
systemd() { [ -d /run/systemd/system ]; }   # false in containers without systemd (tests)
install -d -m 700 "$ETC"
printf 'TAILSCALE_IP=%s\nTAILNET_CLIENTS=%s\n' "$TAILSCALE_IP" "$TAILNET_CLIENTS" > "$ETC/install.env"

say "1. packages"
# Never set up an older version next to a newer live one (e.g. PGMAJOR=18 left over after an upgrade to 19).
live=$( (pg_lsclusters -h 2>/dev/null || true) | awk '$3 == 5432 { print $1; exit }')
[ -n "${PGPORT:-}" ] || [ -z "$live" ] || [ "${live%%.*}" -le "${PGMAJOR%%.*}" ] \
  || die "the cluster on port 5432 is PostgreSQL $live, newer than $PGMAJOR: run install.sh without PGMAJOR (or PGMAJOR=$live)"
# The cluster the package creates gets this locale (else the shell's, which may be anything).
install -d -m 755 /etc/postgresql-common/createcluster.d
# Exactly this version, whatever else may be installed (an older one would not know the builtin locale).
PGVER=${PGVER:-$PGMAJOR}
initdb="--locale=C.UTF-8 --encoding=UTF8"
[ "${PGVER%%.*}" -ge 17 ] && initdb="--locale-provider=builtin --builtin-locale=C.UTF-8 $initdb"
printf "# written by ops/postgres/install.sh\ninitdb_options = '%s'\n" "$initdb" > /etc/postgresql-common/createcluster.d/50-chessmoments.conf
if [ ! -x "/usr/lib/postgresql/$PGVER/bin/postgres" ]; then
  apt-get update -q
  LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive apt-get install -y -q "postgresql-$PGVER"
fi
CONF=/etc/postgresql/$PGVER/$CLUSTER
if ! pg_lsclusters -h "$PGVER" "$CLUSTER" >/dev/null 2>&1; then
  LC_ALL=C.UTF-8 pg_createcluster "$PGVER" "$CLUSTER" ${PGPORT:+--port "$PGPORT"}
fi
PORT=$(pg_conftool -s "$PGVER" "$CLUSTER" show port)
echo "PostgreSQL $PGVER, cluster $CLUSTER, port $PORT"
# The other scripts, the timers and the VPC service (README step 6) expect 5432 (PGPORT only for tests).
if [ "$PORT" != 5432 ] && [ -z "${PGPORT:-}" ]; then
  other=$(pg_lsclusters -h | awk '$3 == 5432 { print $1 " " $2; exit }')
  # A new major version next to the live one: the package made an empty cluster (README "Updates").
  if [ -n "$other" ] && runuser -u postgres -- psql -X -At -p 5432 -d postgres -c "SELECT 1 FROM pg_database WHERE datname = '$DB'" 2>/dev/null | grep -qx 1; then
    die "PostgreSQL $PGVER/$CLUSTER got port $PORT: the live database is in ${other/ //} on 5432. To move it to $PGVER
  (README \"Updates\", in maintenance), remove the cluster the postgresql-$PGVER package made, if it is empty (it has no $DB):
    sudo pg_dropcluster --stop $PGVER $CLUSTER
    sudo pg_upgradecluster --no-start ${other}
  then run install.sh again (sudo PGMAJOR=$PGVER bash $HERE/install.sh). Never drop ${other/ //}: it holds $DB."
  fi
  die "PostgreSQL $PGVER/$CLUSTER got port $PORT, because ${other:+${other/ //}, }another cluster, has 5432 (pg_lsclusters).
  If that one holds nothing you need, remove it (pg_dropcluster --stop <its version> <its name>); or swap the ports,
  $PGVER/$CLUSTER stopped first:
    systemctl stop postgresql@$PGVER-$CLUSTER; pg_conftool $PGVER $CLUSTER set port 5432
    pg_conftool <its version> <its name> set port $PORT; systemctl restart postgresql@<its version>-<its name>
  (and point what uses it at port $PORT). Then run install.sh again."
fi
psql_su() { runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 -p "$PORT" "$@"; }
wait_ready() {
  # (as postgres, which may log in: any other user would leave a FATAL line in the log)
  for _ in $(seq 1 30); do runuser -u postgres -- pg_isready -q -p "$PORT" && return 0; sleep 1; done
  die "PostgreSQL did not come up: journalctl -u postgresql@$PGVER-$CLUSTER"
}

say "2. configuration"
install -d -m 755 -o postgres -g postgres "$CONF/conf.d"
install -m 644 -o postgres -g postgres "$HERE/postgresql.conf" "$CONF/conf.d/50-chessmoments.conf"
listen=localhost
[ -n "$TAILSCALE_IP" ] && listen="localhost,$TAILSCALE_IP"
printf "# written by ops/postgres/install.sh\nlisten_addresses = '%s'\n" "$listen" > "$CONF/conf.d/60-listen.conf"
# The conf.d files are the only configuration: no ALTER SYSTEM overrides (PostgreSQL 17+).
if [ "${PGVER%%.*}" -ge 17 ]; then printf "# written by ops/postgres/install.sh\nallow_alter_system = off\n" > "$CONF/conf.d/55-no-alter-system.conf"; fi
# The Origin CA certificate (README step 4), once there is one: kept outside the cluster, so it survives
# a new major version.
PGVER=$PGVER CLUSTER=$CLUSTER bash "$HERE/tls.sh" --conf
chown postgres:postgres "$CONF"/conf.d/*.conf
for f in pg_hba.conf pg_ident.conf; do
  [ -f "$CONF/$f.orig" ] || cp -p "$CONF/$f" "$CONF/$f.orig"
done
tailnet='# (no Tailscale access: run install.sh with TAILSCALE_IP=... to allow cm_owner from the Mac mini)'
if [ -n "$TAILSCALE_IP" ]; then
  tailnet='# The owner role from named tailnet machines (imports and psql from the Mac mini), TLS + password.'
  for c in $TAILNET_CLIENTS; do
    tailnet+=$(printf '\nhostssl cm_games        cm_owner        %-23s scram-sha-256' "$c/32")
  done
fi
awk -v t="$tailnet" '{ if ($0 == "@TAILNET@") print t; else print }' "$HERE/pg_hba.conf" > "$CONF/pg_hba.conf.new"
install -m 640 -o postgres -g postgres "$CONF/pg_hba.conf.new" "$CONF/pg_hba.conf"
rm -f "$CONF/pg_hba.conf.new"
# root runs imports and maintenance as cm_owner over the local socket (peer authentication, map "cm").
printf '# written by ops/postgres/install.sh\n# MAPNAME  SYSTEM-USERNAME  PG-USERNAME\ncm         root             cm_owner\n' > "$CONF/pg_ident.conf"
chown postgres:postgres "$CONF/pg_ident.conf"; chmod 640 "$CONF/pg_ident.conf"
if [ -n "$TAILSCALE_IP" ]; then
  # Postgres may start before tailscaled brings 100.x up; allow binding to it anyway.
  # (Ordering Postgres after tailscale-online.target instead could keep the database down for good when
  # Tailscale can't connect.)
  printf '# written by ops/postgres/install.sh: Postgres listens on the Tailscale IP\nnet.ipv4.ip_nonlocal_bind = 1\n' > /etc/sysctl.d/60-cm-db.conf
  sysctl -q -p /etc/sysctl.d/60-cm-db.conf
fi

say "3. systemd drop-in, (re)start"
# A reload applies most settings without dropping connections; a restart (a few seconds of errors for the
# site) happens only when the drop-in changed or a setting needs it (listen_addresses, shared_buffers, ...).
unit=postgresql@$PGVER-$CLUSTER
restart() {
  echo "restarting PostgreSQL ($1): connections drop for a few seconds"
  if systemd; then systemctl restart "$unit"; else pg_ctlcluster "$PGVER" "$CLUSTER" restart; fi
  wait_ready
}
if systemd; then
  dropin=/etc/systemd/system/postgresql@.service.d/50-chessmoments.conf
  changed=0; cmp -s "$HERE/postgresql.service.d.conf" "$dropin" || changed=1
  install -d -m 755 "$(dirname "$dropin")" /etc/systemd/system/system-postgresql.slice.d
  install -m 644 "$HERE/postgresql.service.d.conf" "$dropin"
  install -m 644 "$HERE/postgresql-slice.conf" /etc/systemd/system/system-postgresql.slice.d/50-chessmoments.conf
  systemctl daemon-reload
  systemctl enable -q "$unit"
  if ! systemctl is-active -q "$unit"; then systemctl start "$unit"; wait_ready
  elif [ "$changed" = 1 ]; then restart "the systemd drop-in changed"
  else systemctl reload "$unit"; wait_ready
  fi
else
  echo "(no systemd: pg_ctlcluster)"
  pg_ctlcluster "$PGVER" "$CLUSTER" reload 2>/dev/null || pg_ctlcluster "$PGVER" "$CLUSTER" start
  wait_ready
fi
sleep 2   # the reload is asynchronous
pending=$(psql_su -d postgres -Atc "SELECT string_agg(name, ', ' ORDER BY name) FROM pg_settings WHERE pending_restart")
[ -z "$pending" ] || restart "needed for $pending"
if systemd; then
  slice=$(systemctl show -p Slice --value "$unit")
  [ "$slice" = system-postgresql.slice ] || echo "warning: $unit runs in $slice, not system-postgresql.slice: its CPU weight doesn't apply"
fi
# Nothing may listen beyond localhost and the Tailscale IP.
if command -v ss >/dev/null; then
  bad=$(ss -Hltn "sport = :$PORT" | awk '{print $4}' | grep -vE "^(127\.0\.0\.1|\[::1\]|${TAILSCALE_IP:-none}):$PORT$" || true)
  [ -z "$bad" ] || die "PostgreSQL listens on $bad: fix listen_addresses before going on"
fi

say "4. roles and database"
for role in cm_owner cm_web; do
  if [ ! -s "$ETC/$role.password" ]; then
    # With a newline, so `sudo cat` doesn't run the prompt into it (reading it back with $(cat) drops it).
    (umask 077; printf '%s\n' "$(openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 40)" > "$ETC/$role.password")
  fi
  chmod 600 "$ETC/$role.password"
done
# Passwords go in through stdin (never on a command line); they are alphanumeric, so quoting is safe.
{
  # Nothing of this session reaches the log, not even a failing statement (it holds passwords).
  echo "SET log_statement = 'none'; SET log_min_duration_statement = -1; SET log_min_error_statement = panic;"
  for role in cm_owner cm_web; do
    pw=$(cat "$ETC/$role.password")
    echo "SELECT format('CREATE ROLE %I LOGIN', '$role') WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$role') \\gexec"
    echo "ALTER ROLE $role WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '$pw';"
  done
  # The site's role: bounded connections (Hyperdrive's origin limit of 20 is a soft cap) and runaway protection.
  echo "ALTER ROLE cm_web CONNECTION LIMIT 40;"
  echo "ALTER ROLE cm_web SET statement_timeout = '30s';"
  echo "ALTER ROLE cm_web SET lock_timeout = '20s';"
  echo "ALTER ROLE cm_web SET idle_in_transaction_session_timeout = '60s';"
  # Imports send megabytes of game data per statement: keep them out of the slow-query and error log
  # (adm-readable; TWIC data must not end up in bulk anywhere but the database and the private backups).
  echo "ALTER ROLE cm_owner SET log_min_duration_statement = -1;"
  echo "ALTER ROLE cm_owner SET log_min_error_statement = panic;"
  # (restores run as cm_owner too: a failing COPY's error would quote the row, e-mail addresses and all)
  echo "ALTER ROLE cm_owner SET log_min_messages = fatal;"
  # Explicit encoding and locale (C.UTF-8 from the builtin provider, as on Neon), whatever the cluster default is.
  provider=; [ "${PGVER%%.*}" -ge 17 ] && provider="LOCALE_PROVIDER builtin BUILTIN_LOCALE ''C.UTF-8'' "
  echo "SELECT 'CREATE DATABASE $DB OWNER cm_owner TEMPLATE template0 ENCODING ''UTF8'' ${provider}LOCALE ''C.UTF-8''' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '$DB') \\gexec"
  echo "REVOKE ALL ON DATABASE $DB FROM PUBLIC;"
  echo "GRANT CONNECT, TEMPORARY ON DATABASE $DB TO cm_owner;"
  echo "GRANT CONNECT ON DATABASE $DB TO cm_web;"
} | psql_su -d postgres
psql_su -d "$DB" <<'SQL'
ALTER SCHEMA public OWNER TO cm_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
-- pg_trgm is a trusted extension: created as cm_owner, it belongs to cm_owner like everything restored later.
SET ROLE cm_owner;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
SQL

say "5. schema updates and grants"
migrated=0
if [ "$(psql_su -d "$DB" -Atc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('games', 'uploads', 'game_analysis')")" = 3 ]; then
  # As cm_owner (root's peer map), which owns everything; root reads the files (the kit may be in a 0750 home).
  # Without the "already exists, skipping" notices of a rerun. A table someone holds (the nightly dump, an
  # import) is not waited for: a queued schema change would hold up the site's queries behind it.
  migrated=1
  for f in scripts/analysis.pg.sql scripts/annotation.pg.sql scripts/uploads.pg.sql scripts/moments.pg.sql scripts/db/grants.sql; do
    PGOPTIONS='-c client_min_messages=warning -c lock_timeout=10s' psql -X -q -v ON_ERROR_STOP=1 -p "$PORT" -d "dbname=$DB user=cm_owner" -f "$KIT/$f" \
      || die "$f failed (the error is above). If it says \"lock timeout\", a table is busy (the nightly backup from 03:20 UTC,
  an import or a restore holds it): run install.sh again in a few minutes."
  done
  echo "applied scripts/analysis.pg.sql, annotation.pg.sql, uploads.pg.sql, moments.pg.sql and scripts/db/grants.sql"
  # The games indexes (CREATE INDEX IF NOT EXISTS; the TWIC importer runs the same file), so a new index arrives
  # with a kit update. Building one blocks writes to its table (not reads) for a few minutes. A busy games table
  # (an import's swap, an upload publish, the nightly dump) doesn't fail the run: it says to rerun later.
  if PGOPTIONS='-c client_min_messages=warning -c lock_timeout=10s' psql -X -q -v ON_ERROR_STOP=1 -p "$PORT" -d "dbname=$DB user=cm_owner" \
      -f "$KIT/scripts/twic/indexes.pg.sql"; then
    echo "applied scripts/twic/indexes.pg.sql"
  else
    echo "warning: scripts/twic/indexes.pg.sql did not apply (the error is above; \"lock timeout\" means the games table is busy): rerun install.sh later"
  fi
else
  echo "no tables yet: migrate-from-neon.sh applies them after the restore"
fi

say "6. backups, health checks, restore drill"
[ -d "$BACKUP_DIR" ] || install -d -m 700 "$BACKUP_DIR"   # (a rerun keeps BACKUP_GROUP's access)
install -m 755 "$HERE/backup.sh" /usr/local/sbin/cm-db-backup
install -m 755 "$HERE/check.sh" /usr/local/sbin/cm-db-check
install -m 755 "$HERE/restore.sh" /usr/local/sbin/cm-db-restore
install -D -m 644 "$KIT/scripts/db/grants.sql" "$LIB/grants.sql"
for f in analysis annotation uploads; do install -m 644 "$KIT/scripts/$f.pg.sql" "$LIB/$f.pg.sql"; done
[ -f "$ETC/backup.env" ] || install -m 600 "$HERE/backup.env.example" "$ETC/backup.env"
if systemd; then
  for u in cm-db-backup.service cm-db-backup.timer cm-db-backup-small.service cm-db-backup-small.timer \
           cm-db-check.service cm-db-check.timer cm-db-restore-test.service cm-db-restore-test.timer; do
    install -m 644 "$HERE/systemd/$u" "/etc/systemd/system/$u"
  done
  systemctl daemon-reload
  systemctl enable -q --now cm-db-backup.timer cm-db-backup-small.timer cm-db-check.timer cm-db-restore-test.timer
fi

say "done"
cat <<EOF
PostgreSQL $PGVER listens on: $listen (port $PORT).
Passwords (root only): $ETC/cm_owner.password, $ETC/cm_web.password. Show one with: sudo cat $ETC/cm_web.password
EOF
[ "$migrated" = 1 ] || cat <<EOF
Next (README.md step 2): put the Neon connection string in $ETC/neon.env, then run
  sudo bash $HERE/migrate-from-neon.sh
EOF
