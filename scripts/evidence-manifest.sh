#!/bin/sh
# SHA-256 manifest of the stored preprod evidence (post-submission tooling).
#
# The evidence is the node's reply to each of the 17 script-level attacks plus
# the ledger-level replay (security/node-replies/*.txt) and the machine-readable
# run (security/preprod-attacks.json). The manifest pins their bytes, so any
# later edit to the evidence shows up as a mismatch.
#
#   sh scripts/evidence-manifest.sh write    # regenerate security/evidence.sha256
#   sh scripts/evidence-manifest.sh verify   # check the files against it (CI runs this)
set -eu
cd "$(dirname "$0")/.."
MANIFEST=security/evidence.sha256

files() {
  ls security/node-replies/*.txt | LC_ALL=C sort
  echo security/preprod-attacks.json
}

case "${1:-verify}" in
  write)
    # shellcheck disable=SC2046 # one path per word; paths have no spaces
    sha256sum $(files) > "$MANIFEST"
    echo "Wrote $MANIFEST ($(wc -l < "$MANIFEST") files)."
    ;;
  verify)
    sha256sum -c "$MANIFEST"
    listed=$(wc -l < "$MANIFEST")
    present=$(files | wc -l)
    if [ "$listed" -ne "$present" ]; then
      echo "✗ $MANIFEST lists $listed files but $present evidence files exist."
      exit 1
    fi
    echo "✓ $listed evidence files match $MANIFEST."
    ;;
  *)
    echo "usage: $0 write|verify" >&2
    exit 2
    ;;
esac
