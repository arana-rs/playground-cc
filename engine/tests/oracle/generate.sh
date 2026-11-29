#!/bin/bash
# Writes the oracle tests' expected results from native builds (design/testing.md#oracle-tests).
#
#   engine/tests/oracle/generate.sh [name...]
#
# On the host it builds the compiler image and runs itself inside it, with no network, no
# capabilities, a read-only root and corpus mount, and CPU, memory and time limits; with no names,
# it generates every case. Each `name.c` is built with GCC and Clang at -O0 and -O2, and run in its
# own empty temporary directory with `name.in` (if any) as stdin and `main` as argv[0]. The four
# runs must agree and write nothing to stderr, and two sanitizer builds (address and undefined,
# then memory) must run with no report; then only `name.out` and `name.status` of accepted cases
# are copied back to the host. Any other case is rejected, and the script ends with status 1.
set -eu

dir=$(cd "$(dirname "$0")" && pwd)

if [ "${ORACLE_IN_IMAGE:-}" != 1 ]; then
  if [ $# -eq 0 ]; then
    shopt -s nullglob
    files=("$dir"/*.c)
    if [ ${#files[@]} -gt 0 ]; then
      set -- "${files[@]##*/}"
      set -- "${@%.c}"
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
    [ -f "$dir/$name.c" ] || continue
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
flags=(-std=c17 -pedantic-errors -Wall -Wextra -Werror)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/out"
rejected=0
accepted=()

# Builds `$1` with the compiler and flags that follow, as $work/program.
build() {
  source=$1
  shift
  "$@" -o "$work/program" "$source" -lm 2>"$work/build.err" || {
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
  echo "rejected $name.c: $1" >&2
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
  for build in gcc-O0 gcc-O2 clang-O0 clang-O2; do
    build "$dir/$name.c" "${build%-*}" "${flags[@]}" "-${build#*-}" || return 1
    run "$build"
    if [ -s "$work/$build.err" ]; then
      reject "$build writes to stderr: $(head -c 500 "$work/$build.err")"
      return 1
    fi
  done
  for build in gcc-O2 clang-O0 clang-O2; do
    if ! cmp -s "$work/gcc-O0.out" "$work/$build.out" ||
      ! cmp -s "$work/gcc-O0.status" "$work/$build.status"; then
      reject "gcc-O0 and $build disagree"
      return 1
    fi
  done
  build "$dir/$name.c" clang "${flags[@]}" -O1 -g -fsanitize=address,undefined \
    -fno-sanitize-recover=all || return 1
  run asan
  build "$dir/$name.c" clang "${flags[@]}" -O1 -g -fsanitize=memory -fno-sanitize-recover=all || return 1
  run msan
  for build in asan msan; do
    if [ -s "$work/$build.err" ] || ! cmp -s "$work/gcc-O0.out" "$work/$build.out" ||
      ! cmp -s "$work/gcc-O0.status" "$work/$build.status"; then
      reject "the $build build reports: $(head -c 500 "$work/$build.err")"
      return 1
    fi
  done
  cp "$work/gcc-O0.out" "$work/out/$name.out"
  cp "$work/gcc-O0.status" "$work/out/$name.status"
  accepted+=("$name")
}

if [ $# -eq 0 ]; then
  shopt -s nullglob
  files=(*.c)
  if [ ${#files[@]} -gt 0 ]; then
    set -- "${files[@]%.c}"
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
