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
# Most runs are small, so JVM startup dominates: compile with C1 only and load TLC's classes from an
# archive. The first run writes the archive; the rename keeps concurrent first runs from reading half
# of one. Java ignores an archive
# written by another java or jar, so the name changes when either file does.
cache="${XDG_CACHE_HOME:-$HOME/.cache}/conduit"
archive="$cache/tlc-$(ls -lL "$java" "$jar" | cksum | cut -d' ' -f1).jsa"
if [ -f "$archive" ]; then share="-XX:SharedArchiveFile=$archive"; else share="-XX:ArchiveClassesAtExit=$tmp/tlc.jsa"; fi
"$java" -XX:+IgnoreUnrecognizedVMOptions "$share" -Xlog:disable -Xlog:all=error:stderr \
	-XX:+UseParallelGC -XX:TieredStopAtLevel=1 -Djava.io.tmpdir="$tmp" -cp "$jar" tlc2.TLC "$@"
rc=$?
[ -f "$tmp/tlc.jsa" ] && mkdir -p "$cache" && mv "$tmp/tlc.jsa" "$archive"
exit "$rc"
