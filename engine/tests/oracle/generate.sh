#!/bin/bash
# Writes the oracle tests' expected results from native builds (design/testing.md#oracle-tests).
#
#   engine/tests/oracle/generate.sh [name...]
#
# On the host it builds the compiler image and runs itself inside it, with no network, no
# capabilities, a read-only root and corpus mount, and CPU, memory and time limits; with no names,
# it generates every case. Each `name.c` or folder `name/` (compiling all `*.c` in `name/`) is
# built with GCC at -O0 and -O2, and run in its own
# empty temporary directory with `name.in` (if any) as stdin and `main` as argv[0]. Both runs
# must agree and write nothing to stderr, and a third GCC build (with address and undefined
# sanitizers) must run with no report; then only `name.out` and `name.status` of accepted cases
# are copied back to the host. Any other case is rejected, and the script ends with status 1.
set -eu

dir=$(cd "$(dirname "$0")" && pwd)

list_cases() {
  shopt -s nullglob
  local entries=()
  local entry base
  for entry in "$dir"/*.c "$dir"/*/; do
    base=${entry%/}
    base=${base##*/}
    base=${base%.c}
    case "$base" in
      '' | .*) continue ;;
    esac
    entries+=("$base")
  done
  if [ ${#entries[@]} -gt 0 ]; then
    printf '%s\n' "${entries[@]}" | LC_ALL=C sort -u
  fi
}

if [ "${ORACLE_IN_IMAGE:-}" != 1 ]; then
  if [ $# -eq 0 ]; then
    mapfile -t discovered < <(list_cases)
    if [ ${#discovered[@]} -gt 0 ]; then
      set -- "${discovered[@]}"
    fi
  fi
  image=playground-cc-oracle
  docker build --quiet --tag "$image" "$dir" >/dev/null
  out=$(mktemp -d)
  trap 'rm -rf "$out"' EXIT
  status=0
  docker run --rm --network none --cpus 2 --memory 2g --pids-limit 256 \
    --cap-drop=ALL --security-opt=no-new-privileges \
    --read-only --tmpfs /tmp:exec,size=512m \
    --user "$(id -u):$(id -g)" --env ORACLE_IN_IMAGE=1 \
    --volume "$dir:/oracle:ro" --volume "$out:/out" --workdir /oracle \
    "$image" bash /oracle/generate.sh "$@" || status=$?
  for name in "$@"; do
    case "$name" in
      */* | '' | .*) continue ;;
    esac
    [ -f "$dir/$name.c" ] || [ -d "$dir/$name" ] || continue
    if [ -f "$out/$name.out" ] && [ ! -L "$out/$name.out" ] &&
      [ -f "$out/$name.status" ] && [ ! -L "$out/$name.status" ]; then
      cp -- "$out/$name.out" "$dir/$name.out"
      cp -- "$out/$name.status" "$dir/$name.status"
      echo "wrote $name.out and $name.status"
    fi
  done
  exit "$status"
fi

cd "$dir"
flags=(-std=c11 -pedantic-errors -Wall -Wextra -Werror)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/out"
rejected=0
accepted=()

# Builds `${sources[@]}` with the compiler and flags that follow, as $work/program.
build() {
  "$@" -o "$work/program" "${sources[@]}" -lm 2>"$work/build.err" || {
    echo "does not build with $*:" >&2
    cat "$work/build.err" >&2
    return 1
  }
}

# Runs $work/program in an empty temporary directory, writing stdout, stderr and status to $work/$1.*.
run() {
  input=/dev/null
  [ -f "$dir/$name.in" ] && input=$dir/$name.in
  run_dir=$(mktemp -d "$work/run.XXXXXX")
  status=0
  # The wall-clock timeout comes before the CPU limit, and says so on stderr, which rejects
  # the case.
  (
    cd "$run_dir"
    ulimit -t 15
    ulimit -f 65536
    exec timeout --verbose --kill-after=2 10 bash -c 'exec -a main "$0"' "$work/program"
  ) <"$input" >"$work/$1.out" 2>"$work/$1.err" || status=$?
  rm -rf "$run_dir"
  echo "$status" >"$work/$1.status"
}

# Rejects the current case.
reject() {
  echo "rejected $name: $1" >&2
  rejected=1
}

check() {
  name=$1
  case "$name" in
    */* | '' | .*)
      reject "invalid case name"
      return 1
      ;;
  esac
  sources=()
  if [ -f "$dir/$name.c" ]; then
    sources=("$dir/$name.c")
  elif [ -d "$dir/$name" ]; then
    shopt -s nullglob
    for entry in "$dir/$name"/*; do
      if [ ! -f "$entry" ] || [ -L "$entry" ]; then
        reject "invalid entry in case folder: ${entry##*/}"
        return 1
      fi
      case "$entry" in
        *.c) sources+=("$entry") ;;
        *.h) ;;
        *)
          reject "unexpected file in case folder: ${entry##*/}"
          return 1
          ;;
      esac
    done
    if [ ${#sources[@]} -eq 0 ]; then
      reject "case folder has no .c files"
      return 1
    fi
    mapfile -t sources < <(printf '%s\n' "${sources[@]}" | LC_ALL=C sort)
  else
    reject "case not found"
    return 1
  fi
  for build in gcc-O0 gcc-O2; do
    build gcc "${flags[@]}" "-${build#*-}" || return 1
    run "$build"
    if [ -s "$work/$build.err" ]; then
      reject "$build writes to stderr: $(head -c 500 "$work/$build.err")"
      return 1
    fi
  done
  if ! cmp -s "$work/gcc-O0.out" "$work/gcc-O2.out" ||
    ! cmp -s "$work/gcc-O0.status" "$work/gcc-O2.status"; then
    reject "gcc-O0 and gcc-O2 disagree"
    return 1
  fi
  build gcc "${flags[@]}" -O1 -g -fsanitize=address,undefined \
    -fno-sanitize-recover=all || return 1
  run asan
  if [ -s "$work/asan.err" ] || ! cmp -s "$work/gcc-O0.out" "$work/asan.out" ||
    ! cmp -s "$work/gcc-O0.status" "$work/asan.status"; then
    reject "the asan build reports: $(head -c 500 "$work/asan.err")"
    return 1
  fi
  cp "$work/gcc-O0.out" "$work/out/$name.out"
  cp "$work/gcc-O0.status" "$work/out/$name.status"
  accepted+=("$name")
}

if [ $# -eq 0 ]; then
  mapfile -t discovered < <(list_cases)
  if [ ${#discovered[@]} -gt 0 ]; then
    set -- "${discovered[@]}"
  fi
fi
for name in "$@"; do
  check "$name" || rejected=1
done
# Write to /out only after every compiled program has finished, wiping anything a case put there.
rm -rf /out/* /out/.[!.]* /out/..?* 2>/dev/null || true
if [ ${#accepted[@]} -gt 0 ]; then
  for name in "${accepted[@]}"; do
    cp "$work/out/$name.out" "/out/$name.out"
    cp "$work/out/$name.status" "/out/$name.status"
  done
fi
exit "$rejected"
