#!/bin/sh
# PreToolUse:Bash guard for git push/commit rules (POSIX sh, macOS BSD grep -E compatible).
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

# 1) Block force push (--force, --force-with-lease, -f)
if printf '%s\n' "$FLAT_CMD" | grep -Eq '(^|[;&|[:space:]])git[[:space:]]+push([[:space:]]|$)'; then
  if printf '%s\n' "$FLAT_CMD" | grep -Eq 'git[[:space:]]+push([^;&|]*[[:space:]])(--force(-with-lease)?|-f)([[:space:]]|$|;|&&|\|\|)'; then
    deny "已拦截：禁止对仓库执行 git push --force / -f / --force-with-lease 强推。"
  fi
  # 2) Block direct push to main (e.g. `git push origin main`, `git push origin HEAD:main`, `git push origin refs/heads/main`)
  if printf '%s\n' "$FLAT_CMD" | grep -Eq 'git[[:space:]]+push([^;&|]*[[:space:]])(([^[:space:]:]+:)?(refs/heads/)?main)([[:space:]]|$|;|&&|\|\|)'; then
    deny "已拦截：编码 Agent 严禁直推 main 分支，请推送至短分支后合入。"
  fi
fi

# 3) Block Closes/Fixes/Resolves #n in git commit messages (case-insensitive)
if printf '%s\n' "$FLAT_CMD" | grep -Eq '(^|[;&|[:space:]])git[[:space:]]+commit([[:space:]]|$)'; then
  if printf '%s\n' "$FLAT_CMD" | grep -Eiq '(closes|fixes|resolves)[[:space:]]+#[0-9]+'; then
    deny "已拦截：过程提交严禁使用 Closes/Fixes/Resolves #n（防未验收自动关单），请改用 Refs #n。"
  fi
fi

exit 0
