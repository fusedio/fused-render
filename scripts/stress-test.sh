#!/usr/bin/env bash
set -uo pipefail
if [ $# -eq 0 ]; then
  echo "usage: [STRESS_RUNS=30] [STRESS_BURNERS=4] scripts/stress-test.sh tests/test_x.py::test_y ..." >&2
  exit 2
fi
py="${PYTHON:-.venv/bin/python}"
runs="${STRESS_RUNS:-30}"
burners=()
for _ in $(seq "${STRESS_BURNERS:-4}"); do
  "$py" -c 'while 1: pass' &
  burners+=("$!")
done
trap 'kill "${burners[@]}" 2>/dev/null' EXIT INT TERM
fails=0
for i in $(seq "$runs"); do
  if ! "$py" -m pytest -n 0 -o addopts="" -q -p no:cacheprovider "$@" >/dev/null 2>&1; then
    fails=$((fails + 1))
    echo "run $i: FAIL"
  fi
done
echo "$fails of $runs runs failed under ${#burners[@]} CPU burners"
[ "$fails" -eq 0 ]
