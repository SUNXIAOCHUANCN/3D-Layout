#!/bin/sh
# 跨平台启动垫片：优先用 zcode 自带的 node，其次系统 node。
# 不用 npm/npx —— 普通桌面用户可能两者都没有。
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

for candidate in "$ZCODE_NODE" "$ELECTRON_RUN_AS_NODE_NODE" "$(command -v node 2>/dev/null)"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    exec "$candidate" "$here/guard.mjs"
  fi
done

# 找不到 node 时不做任何判定，交回宿主原有权限流程（不能因为守卫缺席就默认放行危险操作）
echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"地图守卫脚本找不到 node 运行时，请手动确认这次工具调用"}}'
