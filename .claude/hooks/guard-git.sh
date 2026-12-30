#!/bin/sh
# PreToolUse:Bash guard for destructive git force-push (POSIX sh, macOS BSD grep -E compatible).
set -eu

PAYLOAD=$(cat)

CMD=""
if command -v node >/dev/null 2>&1; then
  CMD=$(printf '%s' "$PAYLOAD" | node -e '
    let raw = "";
    process.stdin.on("data", chunk => { raw += chunk; });
    process.stdin.on("end", () => {
      try {
        const obj = JSON.parse(raw);
        if (obj && obj.tool_input && typeof obj.tool_input.command === "string") {
          process.stdout.write(obj.tool_input.command);
        }
      } catch {
        process.stdout.write(raw);
      }
    });
  ')
else
  CMD="$PAYLOAD"
fi

deny() {
  REASON="$1"
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$REASON"
  exit 0
}

# Normalize newlines into spaces for single-line git command checks.
FLAT_CMD=$(printf '%s' "$CMD" | tr '\r\n' '  ')

# Block force push (--force, --force-with-lease, -f) only
if printf '%s\n' "$FLAT_CMD" | grep -Eq '(^|[;&|[:space:]])git[[:space:]]+push([[:space:]]|$)'; then
  if printf '%s\n' "$FLAT_CMD" | grep -Eq 'git[[:space:]]+push([^;&|]*[[:space:]])(--force(-with-lease)?|-f)([[:space:]]|$|;|&&|\|\|)'; then
    deny "已拦截：禁止对仓库执行 git push --force / -f / --force-with-lease 强推。"
  fi
fi

exit 0
