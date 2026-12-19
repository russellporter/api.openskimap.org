#!/bin/sh
if [ "$NODE_ENV" = "production" ]; then
  exec node dist/scripts/import_locations.js "$@"
else
  exec node src/scripts/import_locations.ts "$@"
fi
