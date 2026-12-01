#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

run_ios_tests() {
  if [[ -d ios ]] && command -v swift >/dev/null 2>&1; then
    echo "[C-D/4] iOS OpenCode source-regression tests"
    for test_file in ios/Tests/OpenCode*RegressionTests.swift; do
      swift "$test_file"
    done
  else
    echo "[C-D/4] SKIP iOS source-regression tests: iOS source or swift is unavailable"
  fi
}

if [[ "${1:-}" == --ios-only ]]; then
  run_ios_tests
  exit
fi

echo "[A-D/1] Go control, runtime, interaction, lifecycle and E2E tests"
go test -race -p 1 \
  ./internal/agentcontrol \
  ./internal/config \
  ./internal/discovery \
  ./internal/platform \
  ./internal/protocol \
  ./internal/watcher \
  ./internal/adapter \
  ./internal/daemon \
  ./internal/session \
  ./internal/ws \
  ./internal/e2e \
  ./internal/i18n \
  ./cmd/pocketctl \
  -count=1 \
  -skip='^TestOpencodeServerSmoke$'

echo "[A-D/1b] Opt-in real OpenCode serve lifecycle smoke (serialized)"
go test -race ./internal/adapter \
  -run='^TestOpencodeServerSmoke$' \
  -count=1

echo "[C-D/2] Relay persistence, routing and release-contract tests"
(
  cd relay
  npx vitest run \
    src/__tests__/opencode-interactions-db.test.ts \
    src/__tests__/opencode-interactions-router.test.ts \
    src/__tests__/opencode-managed-session.test.ts \
    src/__tests__/opencode-release-contract.test.ts \
    src/__tests__/opencode-telemetry.test.ts
)

echo "[C-D/3] Web managed-session and interaction-card tests"
(
  cd web
  npx vitest run \
    src/views/__tests__/SessionDetailOpenCodeManaged.test.ts \
    src/components/messages/__tests__/ApprovalCardActions.test.ts \
    src/components/messages/__tests__/OpenCodeQuestionCard.test.ts
)

run_ios_tests

if [[ "${POCKETCTL_RELEASE_GATE:-0}" == "1" ]]; then
  echo "[D/5] Relay and Web production builds"
  (cd relay && npm run build)
  (cd web && npm run build)

  echo "[D/6] Pocketctl four-platform release build matrix"
  make build-all

  if [[ -d ios ]] && command -v xcodebuild >/dev/null 2>&1; then
    echo "[D/7] iOS simulator Debug build"
    xcodebuild \
      -project ios/Pocketctl.xcodeproj \
      -scheme Pocketctl \
      -sdk iphonesimulator \
      -configuration Debug \
      build \
      CODE_SIGNING_ALLOWED=NO
  else
    echo "[D/7] SKIP iOS simulator build: iOS source or xcodebuild is unavailable"
  fi
fi

echo "OpenCode managed terminal Milestone A-D test gate passed"
