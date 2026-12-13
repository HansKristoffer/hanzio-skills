#!/usr/bin/env bash
# Turn a Postgres URL kept in a private file into a read-only one, without
# printing it, and prove the database refuses writes on it.
#
# Usage: read-only-url.sh <url-file> [--no-probe]
#
# Reads the URL from <url-file>, writes <url-file>.ro (mode 600) with
# default_transaction_read_only=on added through the `options` parameter, which
# libpq (psql) and node-postgres both pass to the server. Prints only the file path.
# The probe uses python3 and psql. It accepts only SQLSTATE 25006 from CREATE TEMP TABLE.
#
# Exit codes:
#   0  <url-file>.ro is written and, with the probe, Postgres refused the write
#   1  the probe write succeeded: this URL is NOT read-only, do not use it
#   2  usage error, an unreadable file, a URL that is not postgres://, or one that already sets options
#   3  the probe did not prove read-only mode (the .ro file is written but unproven)
set -euo pipefail

if [ "$#" -ne 1 ] && ! { [ "$#" -eq 2 ] && [ "$2" = --no-probe ]; }; then
  echo 'usage: read-only-url.sh <url-file> [--no-probe]' >&2
  exit 2
fi
file=$1

if [ ! -f "$file" ] || [ ! -r "$file" ]; then
  echo 'cannot read URL file' >&2
  exit 2
fi
[ ! -d "$file.ro" ] || { echo 'output path is a directory' >&2; exit 2; }
url=$(head -n 1 < "$file" | tr -d '\r\n')

case $url in
  postgres://* | postgresql://*) ;;
  *) echo "not a postgres:// URL" >&2; exit 2 ;;
esac
case $url in
  *'#'*) echo 'URL fragments are unsupported' >&2; exit 2 ;;
  *'?options='* | *'&options='*) echo 'the URL already sets options' >&2; exit 2 ;;
esac

case $url in
  *\? | *\?*\&) url="${url}options=-c%20default_transaction_read_only%3Don" ;;
  *\?*) url="$url&options=-c%20default_transaction_read_only%3Don" ;;
  *) url="$url?options=-c%20default_transaction_read_only%3Don" ;;
esac

umask 077
# Rename a fresh private file so an older output cannot retain wider permissions.
tmp=$(mktemp -d "$file.tmp.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
printf '%s\n' "$url" > "$tmp/url"
mv "$tmp/url" "$file.ro"
echo "wrote $file.ro"

[ "${2:-}" = --no-probe ] && exit 0
command -v psql > /dev/null || { echo "psql is not installed; the read-only URL is unproven" >&2; exit 3; }

# libpq reads a service file without exposing credentials in the process list.
# Reject ambiguous input instead of probing a different database.
if ! python3 -I - "$file.ro" > "$tmp/service" <<'PY'
import re
import sys
from urllib.parse import unquote, urlsplit

try:
    url = urlsplit(open(sys.argv[1], encoding="utf-8").read().strip())
    if url.port == 0:
        sys.exit(1)
    fields = {"host": url.hostname, "port": str(url.port or ""), "user": url.username,
              "password": url.password, "dbname": url.path[1:]}
    fields = {key: value for key, value in fields.items() if value}
    for pair in url.query.split("&"):
        key, _, value = pair.partition("=")
        if not re.fullmatch("[a-z_]+", key) or key == "service" or key in fields:
            sys.exit(1)
        fields[key] = value
    print("[probe]")
    for key, raw in fields.items():
        value = unquote(raw, errors="strict")
        if not value.isprintable() or value != value.strip() or (key == "host" and "," in value):
            sys.exit(1)
        print(f"{key}={value}")
except (ValueError, OSError):
    sys.exit(1)
PY
then
  echo "cannot prepare a private psql connection; read-only is unproven" >&2
  exit 3
fi

# psql reports SQLSTATE after the statement even when its localized message varies.
if ! state=$(PGSERVICEFILE="$tmp/service" PGSERVICE=probe psql -X -w -qAt 2>/dev/null <<'SQL'
CREATE TEMP TABLE _read_only_probe (a int);
\echo :SQLSTATE
SQL
); then
  echo "psql could not run the probe; read-only is unproven" >&2
  exit 3
fi
case $state in
  25006) echo "probe: Postgres refused the write (read-only transaction)" ;;
  00000) echo "the probe write SUCCEEDED: this connection is not read-only" >&2; exit 1 ;;
  *) echo "the probe did not confirm a read-only transaction" >&2; exit 3 ;;
esac
