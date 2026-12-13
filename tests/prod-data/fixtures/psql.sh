#!/usr/bin/env bash
printf '%s\n' "$@" > "$ARGS"
case $RESULT in
  connection) echo 'could not reach read-only.internal; password=s3cret' >&2; exit 2 ;;
  writable) echo 00000 ;;
  denied) echo 42501 ;;
  readonly) echo 25006 ;;
  encoded)
    grep -Fxq 'password=a@b+c=d' "$PGSERVICEFILE" || exit 2
    grep -Fxq 'options=-c default_transaction_read_only=on' "$PGSERVICEFILE" || exit 2
    grep -Fxq 'sslmode=require' "$PGSERVICEFILE" || exit 2
    echo 25006 ;;
esac
