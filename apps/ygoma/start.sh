#!/bin/sh
# Migrates the databases, then becomes the server.

if [ "$MIGRATE_ON_START" != "false" ]; then
  migration=""
  stopped=""
  stop() {
    stopped=1
    [ -z "$migration" ] || kill -TERM "$migration" 2> /dev/null
  }
  # PID 1 ignores the signals it does not trap.
  trap stop TERM INT

  node build/server/migrate.js &
  migration=$!
  # A signal before `migration` was set has stopped nothing yet.
  [ -z "$stopped" ] || stop
  wait "$migration"
  status=$?
  # A signal ends the first wait early, with the migration still running.
  [ -z "$stopped" ] || wait "$migration"
  trap - TERM INT

  if [ -n "$stopped" ]; then
    echo "Stopped while migrating: the server was not started." >&2
    exit 143
  fi

  if [ "$status" -ne 0 ]; then
    echo "The migration failed: the server was not started." >&2
    exit 1
  fi
fi

exec node_modules/.bin/react-router-serve build/server/index.js
