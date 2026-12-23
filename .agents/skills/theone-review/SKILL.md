---
name: theone-review
description: >-
  在 TheOne 宿主终端内，由当前主会话（原会话）直接拟定审核要求与交付说明，并唤起 TheOne 的预填审核确认弹窗，交由人工核对后点击确认发起审核。
  当用户明确表达「我要审核」「发起审核」「帮我提审」「送去审核」「让另一个模型审一下」或「继续复审」时触发；切勿在用户未明确要求时擅自调用。
---

# TheOne 主会话发起审核（弹窗确认）

当用户在 TheOne 终端里明确要求发起审核时，由你（当前主会话）直接整理**精炼、可执行的审核内容**，并通过 TheOne 提供的受保护本地管道送达「发起审核」确认框。**该操作只会打开预填弹窗（或在当前有其他弹窗时暂存，待关闭后自动打开），由用户核对目标目录、内容与审核 Agent/模型并点击「开始审核」或 `Ctrl+Enter` 后才会真正启动审核会话**，不会静默拉起新终端。

## 1. 先整理审核草稿

只提供以下字段（不传任何未知字段；原会话身份、工作目录与审核 Agent/模型均由 TheOne 界面与用户确认，模型无权指定）：

- `requirement`（**必填**，UTF-8 文本，≤ 16 KiB）：明确写出本轮需要审核的范围、关键文件/改动点、核心关注点与验收标准；避免堆砌聊天流水账。
- `handoff`（**可选**，UTF-8 文本，≤ 8 KiB）：简明的交付说明（改动文件列表、关键设计取舍、已跑测试与结果、已知风险或待确认项）。若 `requirement` 本身已足够完整，可留空或省略。
- `mode`（**可选**）：默认 `"new"`（新建审核会话）；仅当用户明确要求「继续已有审核 / 复用上次审核会话」时传 `"reuse"`（若尚无可复用审核，TheOne 会自动切回新建模式并提示用户）。

## 2. 通过 TheOne 本地命令送达草稿

Antigravity、Claude Code 与 Codex（新建和恢复会话）统一使用同一条命令。先确认当前命令执行环境的环境变量中存在 `THEONE_EXECUTABLE` 与 `THEONE_REVIEW_REQUEST_PIPE`（若缺失，说明不在支持的主会话中，请直接提示用户在 TheOne 侧栏右键该会话选择「审核…」）。

**PowerShell（Windows 默认）：**

```powershell
& {
  $OutputEncoding = [Text.UTF8Encoding]::new($false)
  @{
    requirement = '审核范围、关键文件与重点关注项'
    handoff     = '可选：简明交付说明（改了什么、跑了哪些验证、注意事项）'
    mode        = 'new'
  } | ConvertTo-Json -Compress | & $env:THEONE_EXECUTABLE review request --json | Out-String
}
```

**Bash / Git Bash（如 Claude Code 的 bash 工具）：**

```bash
node -e 'process.stdout.write(JSON.stringify({requirement: process.argv[1], handoff: process.argv[2], mode: process.argv[3]}))' \
  '审核范围、关键文件与重点关注项' \
  '可选：简明交付说明' \
  'new' | "$THEONE_EXECUTABLE" review request --json
```

> 若 `handoff` 不需要，可直接省略该键或传空字符串。不要向命令行拼接未转义的任意自由文本，始终通过 JSON 管道经 stdin 传入 `--json`。

## 3. 处理回执并回复用户

- **`status: "delivered"`**（兼容 `"opened"`）：简短告知用户「已将审核草稿送达 TheOne 确认面板，请核对目标目录、内容与审核 Agent/模型后点击确认发起」（若当前有其他弹窗占用界面，TheOne 会暂存草稿并在关闭当前弹窗后自动打开）。
- **`status: "rejected"`**：如实向用户转达 `message` 中的原因（例如当前处于审核子会话不可嵌套审核、会话或目录正在切换、或原生会话身份尚未保存完成），并在需要时提示改用右键「审核…」。
