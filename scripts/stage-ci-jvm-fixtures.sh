#!/usr/bin/env bash
set -euo pipefail

vendor=$(pwd)/vendor
stage=$(mktemp -d "${RUNNER_TEMP:?}/keir-jvm.XXXXXX")
cd "$stage"

# These test inputs are independent of the packages under test.
source=https://raw.githubusercontent.com/rore/keir-core/9080d3e9f7a648041c214882787aa841758b723c
while read -r expected path; do
  mkdir -p "$(dirname "$path")"
  curl --fail --silent --show-error --location --proto '=https' --max-time 30 "$source/$path" -o "$path"
  printf '%s  %s\n' "$expected" "$path" | sha256sum --check --strict
done <<'CHECKSUMS'
874c1192e2532c9dbb6d960993bf4734d537b1ca39c986465a889d71c511e275  conformance/core/dcm-inventory.json
061062c5d3347b8255734bb1955630304c1fb671e851d76f3216f19430d557e2  examples/java-host/lot-verification/LotVerification.java
b1b9db59644d0101151615558e0e4141dfa2760f665ec4f9114a1abc7245fe13  examples/java-host/lot-verification/receive-dcm.json
3f6201f5899dce986c2c04c7cee3d04560d5c91bc21b2129af44fe3b281f0216  examples/java-host/lot-verification/release-dcm.json
a40c7e4cba884e205d2b590e81f8ae943a80b9b52c2c92c410003be37064ea93  examples/java-host/lot-verification/semantics.json
9c939a7e3a93e039634eda18ce673ea9633272be7ca5c5479598fe91640564b8  examples/node-host/pre-operation/dcm.json
CHECKSUMS

jar=$vendor/keir-runtime-java-0.6.0.jar
printf '%s  %s\n' cf8cde16ad489b598d23b2d9abca4a87353564611c426b6794f6540d9f49054c "$jar" | sha256sum --check --strict

{
  printf 'KEIR_JVM_FIXTURE=%s\n' "$stage"
  printf 'KEIR_JVM_LOT_FIXTURE=%s/examples/java-host/lot-verification\n' "$stage"
  printf 'KEIR_JVM_RUNTIME_JAR=%s\n' "$jar"
} >> "${GITHUB_ENV:?}"
