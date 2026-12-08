#!/bin/sh
# Stop cap + redis started by lab-up.sh. Only processes lab-up.sh recorded
# are touched: a pre-existing redis or an unrelated bun process is left alone.
if [ -f /tmp/cap-lab-cap.pid ]; then
  pid=$(cat /tmp/cap-lab-cap.pid)
  case "$pid" in
    ''|*[!0-9]*) ;;
    *)
      if [ -r "/proc/$pid/cmdline" ]; then
        cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline")
        case "$cmd" in
          *bun*"run ./src/index.js"*)
            kill "$pid" 2>/dev/null && echo "stopped cap $pid"
            ;;
        esac
      fi
      ;;
  esac
  rm -f /tmp/cap-lab-cap.pid
fi
sleep 1
if [ -f /tmp/cap-lab-redis-started ]; then
  redis-cli shutdown nosave >/dev/null 2>&1 && echo "stopped redis"
  rm -f /tmp/cap-lab-redis-started
fi
exit 0
