#!/usr/bin/env bash
# Creates boundary / bad test files in ./samples/generated (git-ignored). Synthetic content only.
set -e
cd "$(dirname "$0")"
mkdir -p generated
mk() { head -c "$2" /dev/zero > "generated/$1"; echo "$1  $2 bytes"; }
mk exactly-10MiB.jpg 10485760        # 10.0 MiB
mk just-over-10MiB.jpg 10485761      # 10 MiB + 1 byte
mk 10.1MiB.jpg 10590618              # ~10.1 MiB
mk 11MiB.jpg 11534336
mk 9MiB.jpg 9437184                  # handy for interrupting an upload
cp receipts/receipt-01.jpg generated/renamed.heic
echo "renamed.heic is a JPG with a .heic extension (stand-in for a HEIC photo)"
