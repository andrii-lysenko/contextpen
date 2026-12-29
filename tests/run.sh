#!/bin/sh
# `claude plugin test` runs the tests inside a plugin's folder. These stay outside it, so installing the plugin
# doesn't bring them: a copy of the plugin with the tests beside its hooks module is what gets tested.
set -e
here="$(cd "$(dirname "$0")" && pwd)"
copy="$(mktemp -d)"
trap 'rm -rf "$copy"' EXIT
cp -R "$here/../plugin/." "$copy"
mkdir "$copy/tests"
cp "$here"/*.test.tsx "$copy/tests"
cd "$copy"
"${CLAUDE:-claude}" plugin test .
