#!/bin/sh
# Validate the PDF/A files made by run.ts with veraPDF: every <name>.2b.pdf against PDF/A-2b,
# every <name>.3b.pdf against PDF/A-3b. Fails if any file does not conform.
#
#   scripts/pdfa/validate.sh [folder]        (default .pdfa/out)
#
# veraPDF is fetched once into .pdfa/verapdf (needs Java 11+ and Maven).
set -eu
dir=${1:-.pdfa/out}
lib=.pdfa/verapdf
if [ ! -d "$lib" ]; then
  mvn -B -q -C -f scripts/pdfa/verapdf/pom.xml dependency:copy-dependencies -DoutputDirectory="$PWD/$lib"
fi
status=0
for flavour in 2b 3b; do
  set -- "$dir"/*."$flavour".pdf
  [ -e "$1" ] || continue
  out=$(java -cp "$lib/*" org.verapdf.apps.GreenfieldCliWrapper --flavour "$flavour" --format text -v "$@") || true
  echo "$out"
  if echo "$out" | grep -q '^FAIL'; then status=1; fi
  if ! echo "$out" | grep -q '^PASS'; then status=1; fi
done
exit $status
