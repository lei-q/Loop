#!/usr/bin/env bash
# 验证闸门：自动识别技术栈（Java/Python/Node(TS,JS)/Rust，可多栈并存），按顺序快速失败。
# 完整日志落盘，失败时只输出关键行与尾部，避免撑爆上下文。
# 用法: verify.sh [额外参数]   额外参数只传给"测试命令"（mvn verify / pytest / npm test / cargo test）
# 环境变量: VERIFY_CMD 覆盖整条流水线；VERIFY_DRY=1 只打印将要执行的命令
cd "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel)}" || exit 2
mkdir -p .tasks
LOG=.tasks/.last-verify.log
EXTRA="$*"
CMDS=()
has_script() { grep -qE "\"$1\"[[:space:]]*:" package.json 2>/dev/null; }

if [ -n "${VERIFY_CMD:-}" ]; then
  CMDS+=("$VERIFY_CMD")
else
  # ---- Java ----
  if [ -f mvnw ]; then CMDS+=("./mvnw -B -q verify $EXTRA")
  elif [ -f pom.xml ]; then CMDS+=("mvn -B -q verify $EXTRA")
  elif [ -f gradlew ]; then CMDS+=("./gradlew check --console=plain -q $EXTRA"); fi
  # ---- Python ----
  if [ -f pyproject.toml ] || [ -f requirements.txt ]; then
    R=""
    [ -f uv.lock ] && R="uv run "
    [ -f poetry.lock ] && R="poetry run "
    if [ -f ruff.toml ] || [ -f .ruff.toml ] || grep -q "\[tool.ruff" pyproject.toml 2>/dev/null; then
      CMDS+=("${R}ruff check ." "${R}ruff format --check .")
    fi
    if [ -f mypy.ini ] || grep -q "\[tool.mypy" pyproject.toml 2>/dev/null; then CMDS+=("${R}mypy ."); fi
    if [ -f .importlinter ] || grep -q "\[tool.importlinter" pyproject.toml 2>/dev/null; then CMDS+=("${R}lint-imports"); fi
    if [ -d tests ] || [ -d test ] || ls test_*.py >/dev/null 2>&1; then CMDS+=("${R}pytest -q -x $EXTRA"); fi
  fi
  # ---- Node: TypeScript / JavaScript ----
  if [ -f package.json ]; then
    PM=npm; [ -f pnpm-lock.yaml ] && PM=pnpm; [ -f yarn.lock ] && PM=yarn
    for s in lint typecheck arch; do has_script "$s" && CMDS+=("$PM run $s"); done
    if has_script test; then
      if [ "$PM" = npm ] && [ -n "$EXTRA" ]; then CMDS+=("npm test -- $EXTRA"); else CMDS+=("$PM test $EXTRA"); fi
    fi
  fi
  # ---- Rust ----
  if [ -f Cargo.toml ]; then
    CMDS+=("cargo fmt --all -- --check" "cargo clippy --all-targets --all-features -- -D warnings" "cargo test --all $EXTRA")
  fi
fi

if [ -n "${VERIFY_DRY:-}" ]; then printf '%s\n' "${CMDS[@]}"; exit 0; fi
if [ ${#CMDS[@]} -eq 0 ]; then echo "VERIFY ERROR: 没识别到技术栈，请设置 VERIFY_CMD"; exit 2; fi
: > "$LOG"
for c in "${CMDS[@]}"; do
  echo "\$ $c" >> "$LOG"
  if ! bash -c "$c" >> "$LOG" 2>&1; then
    echo "VERIFY FAILED at: $c   完整日志: $LOG"
    grep -nE "ERROR|error(\[|:)|FAIL|Failed|panicked|AssertionError|Tests run:.*(Failures: [1-9]|Errors: [1-9])|Caused by|warning: unused" "$LOG" | head -40
    echo "---- tail ----"; tail -n 40 "$LOG"
    exit 1
  fi
done
echo "VERIFY OK  (${#CMDS[@]} steps: $(IFS=';'; echo "${CMDS[*]}" | cut -c1-200))"
