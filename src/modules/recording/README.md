# 录制插件

侧栏「录制」独立提供开始/停止、会话列表、回放、可见性分析和 ZIP 导出。开启插件后仍需点击「开始录制」。人工工具与 AI 插件的切换不会结束录制；关闭录制插件、切换场景或显式停止会结束当前录制。

编辑采集监听核心 `edit:applied`，保存人工和 Agent 的来源、事务、前后状态与撤销/重做。视口采样挂在应用 Canvas，与人工搭建开关无关。未提交的 AI 提案不属于正式编辑事件，当前录制不替代 AI 任务的对话和草稿日志。

格式沿用 session.json、initial-scene.json、edit-events.jsonl、viewport-samples.jsonl 和 object-visibility.jsonl，兼容原有会话。manual-build 中保留转发入口供既有调用使用。
