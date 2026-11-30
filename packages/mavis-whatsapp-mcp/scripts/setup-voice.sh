#!/bin/bash
set -euo pipefail
umask 077

root="$(cd "$(dirname "$0")/.." && pwd)"
runtime="$root/.runtime"
mkdir -p "$runtime"
work="$(mktemp -d "$runtime/voice-build.XXXXXX")"
trap 'rm -rf "$work"' EXIT

version=1.9.6
model=ggml-small-q5_1.bin
model_revision=5359861c739e955e79d9a303bcbc70fb988958b1
model_sha=ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb
source_sha=7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445

if [[ ! -f "$runtime/$model" ]] || ! printf '%s  %s\n' "$model_sha" "$runtime/$model" | shasum -a 256 -c - >/dev/null; then
  curl -fLsS --retry 2 "https://huggingface.co/ggerganov/whisper.cpp/resolve/$model_revision/$model" -o "$work/$model"
  printf '%s  %s\n' "$model_sha" "$work/$model" | shasum -a 256 -c -
  mv "$work/$model" "$runtime/$model"
fi

if [[ ! -x "$runtime/whisper-cli" ]] || [[ "$(cat "$runtime/whisper-version" 2>/dev/null || true)" != "$version" ]]; then
  curl -fLsS --retry 2 "https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v$version" -o "$work/whisper.tar.gz"
  printf '%s  %s\n' "$source_sha" "$work/whisper.tar.gz" | shasum -a 256 -c -
  mkdir "$work/source"
  tar -xzf "$work/whisper.tar.gz" -C "$work/source" --strip-components=1
  cmake -S "$work/source" -B "$work/build" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
    -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DGGML_METAL=OFF
  cmake --build "$work/build" --target whisper-cli --parallel 4
  mv "$work/build/bin/whisper-cli" "$runtime/whisper-cli"
  printf '%s\n' "$version" > "$runtime/whisper-version"
fi
