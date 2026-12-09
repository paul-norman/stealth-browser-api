#!/bin/sh
set -e

# Clear stale locks left by an unclean shutdown (container restarts keep the filesystem)
rm -f /tmp/.X99-lock "$PROFILE_DIR"/Singleton*

Xvfb "$DISPLAY" -screen 0 "$SCREEN" -nolisten tcp -ac &

# Wait for the X server to accept connections
for i in $(seq 1 50); do
    [ -e /tmp/.X11-unix/X99 ] && break
    sleep 0.1
done

exec node src/server.ts
