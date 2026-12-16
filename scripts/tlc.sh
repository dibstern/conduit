#!/usr/bin/env bash
# Run the TLC model checker at the version every .agents/skills/verify-* model was checked with.
# Usage: scripts/tlc.sh [TLC args...], for example: scripts/tlc.sh -config X.cfg X.tla
# JAVA and TLA2TOOLS override the lookup. Exits 127 when either is missing.
set -u
tla_version=1.7.4
jar="${TLA2TOOLS:-$(mise where "http:tla2tools@$tla_version" 2>/dev/null)/tla2tools.jar}"
java="${JAVA:-$(mise where java@temurin-25 2>/dev/null)/bin/java}"
[ -x "$java" ] || java="$(command -v java || true)"
if [ ! -f "$jar" ] || [ -z "$java" ]; then
	cat >&2 <<EOF
TLC $tla_version not found. Install it with:
  mise use -g java@temurin-25 'http:tla2tools[url=https://github.com/tlaplus/tlaplus/releases/download/v$tla_version/tla2tools.jar]@$tla_version'
or set JAVA (a Java 11+ binary) and TLA2TOOLS (tla2tools.jar $tla_version).
EOF
	exit 127
fi
# TLC unpacks its standard modules into java.io.tmpdir, so concurrent runs sharing one can read
# each other's half-written files ("Module-Table lookup failure"). Give each run its own.
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
trap 'exit 130' INT TERM
"$java" -XX:+UseParallelGC -Djava.io.tmpdir="$tmp" -cp "$jar" tlc2.TLC "$@"
