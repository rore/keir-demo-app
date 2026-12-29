#!/usr/bin/env bash
set -euo pipefail

stage=$(mktemp -d "${RUNNER_TEMP:?}/keir-jvm.XXXXXX")
cd "$stage"

# These test inputs are independent of the packages under test.
source=https://raw.githubusercontent.com/rore/keir-core/faacd4edbb2e19db8afd936de6a4b3f37a66b9a0
while read -r expected path; do
  mkdir -p "$(dirname "$path")"
  curl --fail --silent --show-error --location --proto '=https' --max-time 30 "$source/$path" -o "$path"
  printf '%s  %s\n' "$expected" "$path" | sha256sum --check --strict
done <<'CHECKSUMS'
db5d85f83c21584d1e094b8fa6d41ad242cf84b5621c383d4fe128e055bf2e65  conformance/keir-3/dcm-inventory.json
061062c5d3347b8255734bb1955630304c1fb671e851d76f3216f19430d557e2  examples/java-host/lot-verification/LotVerification.java
556f3cdaa21af0d8b9a43bc146637bed3b8a2f91d99a153509ffd92f07e17e30  examples/java-host/lot-verification/receive-dcm.json
379fc4e76813936d84a4757706f45e8f1c3dc4faf9c5397ef99cdd6449120838  examples/java-host/lot-verification/release-dcm.json
a40c7e4cba884e205d2b590e81f8ae943a80b9b52c2c92c410003be37064ea93  examples/java-host/lot-verification/semantics.json
80babcb918f9592457fbdf82aaf76ea28cfc30b6b2bd14fb23f2efc550f83813  examples/node-host/pre-operation/dcm.json
CHECKSUMS

archive=keir-java-runtime-maven-0.5.1.zip
curl --fail --silent --show-error --location --proto '=https' --max-time 30 \
  "https://github.com/rore/keir-core/releases/download/v0.5.1/$archive" -o "$archive"
printf '%s  %s\n' a2729380dbfb22908f7c6f3596177b406800a63ad3f3f8a195de955e8dc97c27 "$archive" | sha256sum --check --strict

jar=keir-runtime-java-0.5.1.jar
unzip -p "$archive" "maven/dev/keir/keir-runtime-java/0.5.1/$jar" > "$jar"
printf '%s  %s\n' 7cbc9bb2eddcbf760ce5ab7a2bd714f1e7d3fd9ba7cdb641ca3c103fd9b0fee5 "$jar" | sha256sum --check --strict

{
  printf 'KEIR_JVM_FIXTURE=%s\n' "$stage"
  printf 'KEIR_JVM_LOT_FIXTURE=%s/examples/java-host/lot-verification\n' "$stage"
  printf 'KEIR_JVM_RUNTIME_JAR=%s/%s\n' "$stage" "$jar"
} >> "${GITHUB_ENV:?}"
