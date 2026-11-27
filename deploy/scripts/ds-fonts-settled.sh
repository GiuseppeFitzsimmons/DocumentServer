#!/bin/sh
# Exit 0 once the DocumentServer container has finished its startup font step.
#
# Run INSIDE the documentserver container (the deploy helper pipes it in with
# `docker compose exec -T documentserver sh -s`). With GENERATE_FONTS=true the image
# regenerates the font index after start, then restarts docservice and the converter
# (documentserver-generate-allfonts.sh). That restart disconnects every editor on the
# box, so a box must not take users until it has happened.
#
# Settled means: the font step is not running, and supervisor has logged, since THIS
# container start, the converter being stopped by the font step and coming back up.
# supervisord.log survives a plain container restart, so lines from earlier starts are
# ignored (supervisord's own start time, PID 1, marks where this start begins).
# Exit 1 = not settled yet (the helper retries), and prints why.

if [ "${GENERATE_FONTS:-true}" != "true" ]; then
  echo "settled: GENERATE_FONTS is off"
  exit 0
fi

if pgrep -f documentserver-generate-allfonts >/dev/null 2>&1; then
  echo "waiting: font generation still running"
  exit 1
fi

LOG=/var/log/supervisor/supervisord.log
# "YYYY-MM-DD HH:MM:SS" of this container start, comparable with supervisor's lines.
START=$(date -d "$(ps -o lstart= -p 1)" '+%Y-%m-%d %H:%M:%S' 2>/dev/null)
if [ -z "$START" ]; then
  echo "waiting: cannot read the container start time"
  exit 1
fi

if awk -v s="$START" '
    substr($0, 1, 19) >= s && /stopped: converter/ { stopped = NR }
    stopped && NR > stopped && /converter entered RUNNING/ { up = 1 }
    END { exit !(stopped && up) }' "$LOG" 2>/dev/null; then
  echo "settled: font step finished and services restarted (container started $START)"
  exit 0
fi

echo "waiting: font step has not restarted the services yet (container started $START)"
exit 1
