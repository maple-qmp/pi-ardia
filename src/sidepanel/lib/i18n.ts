import type { LocaleId, NativeLaunchErrorCode } from "../../shared/protocol.ts";

export type { LocaleId };

const zhCN = {
  appName: "pi-ardia",
  newSession: "新会话",
  newSessionTooltip: "新会话 (Ctrl+N)",
  switchSession: "切换会话",
  noSessions: "暂无历史会话",
  emptySessionDisabled: "当前已是空会话",
  sessions: "会话列表",
  untitledSession: "未命名会话",
  deleteSession: "删除会话",
  confirmDeleteSession: "确认删除会话",
  confirm: "确定",
  theme: "主题",
  themeSystem: "跟随系统",
  themeLight: "浅色",
  themeDark: "深色",
  language: "语言",
  welcomeTitle: "开始对话",
  welcomeSubtitle: "已为 Ardia 侧边栏就绪，可直接提问或引用当前网页与选区。",
  placeholder: "输入消息…（Enter 发送，Shift+Enter 换行）",
  placeholderStreaming: "生成中… Enter 插话，⌥/⌘+Enter 排队",
  placeholderConnecting: "正在连接本地 pi 服务…",
  placeholderStopped: "本地 pi 服务已停止",
  placeholderError: "请先完成本地服务连接",
  send: "发送",
  steerSend: "插话发送 (Enter)",
  followUpSend: "排队发送 (⌥/⌘+Enter)",
  queueSteerTag: "插话",
  queueFollowUpTag: "排队",
  queueClear: "清空队列",
  compactingContext: "正在压缩会话上下文…",
  stop: "停止生成",
  copy: "复制",
  copied: "已复制",
  copyCode: "复制代码",
  mermaidStreaming: "生成中…",
  mermaidRendering: "渲染中…",
  mermaidErrorBadge: "语法错误 · 已回退源码",
  mermaidViewDiagram: "图表",
  mermaidViewSource: "源码",
  mermaidExpand: "放大查看",
  mermaidClose: "关闭",
  mermaidZoomIn: "放大",
  mermaidZoomOut: "缩小",
  mermaidZoomFit: "适应",
  mermaidZoomReset: "100%",
  mermaidCopySource: "复制源码",
  copyCommand: "复制命令",
  copyMessage: "复制消息",
  skillExpand: "查看全文",
  skillCollapse: "收起",
  skillExpandAria: "展开技能 {name} 原文",
  skillCollapseAria: "收起技能 {name} 原文",
  edit: "编辑",
  editFromHere: "从此处编辑",
  editFromHereTitle: "在当前会话内从此消息创建分支并重新编辑",
  newSessionFromMessage: "从此消息新建会话",
  newSessionFromMessageTitle: "从此消息派生独立新会话（不影响原会话）",
  branchEditNotice: "已在当前会话内创建分支，编辑内容后重新发送。",
  branchNewSessionNotice: "已从该消息派生新会话，原会话未受影响。",
  branchNewSessionFailedNotice: "创建分支会话失败。",
  branchRollbackDesyncNotice: "分支切换失败且未能恢复磁盘分支指针，请重新加载会话。",
  retryBranchFailedNotice: "无法定位该轮分支点，重试已取消（未发送重复消息）。",
  saveAndSend: "保存并发送",
  cancel: "取消",
  retryReply: "重试",
  editFallbackNotice: "当前会话不支持分支回滚，已将内容填入输入框。",
  editPlaceholder: "编辑消息…",
  sharePageClose: "关闭当前页面共享",
  sharePageRestore: "恢复共享当前页面",
  restrictedPage: "受限页面（仅发送 URL/标题）",
  selectionTruncated: "已截断",
  model: "模型",
  selectModel: "选择模型",
  searchModels: "搜索模型…",
  noModels: "暂无可用模型",
  thinkingLevel: "思考级别",
  thinkingBlock: "思考过程",
  thinkingStreaming: "正在思考…",
  toolRunning: "执行中…",
  toolPending: "等待中…",
  toolError: "失败",
  toolAborted: "已中止",
  toolArguments: "参数",
  toolOutput: "输出",
  toolDiff: "变更",
  toolNoOutput: "无输出",
  turnProcessing: "正在处理 · 第 {n} 步：{status}",
  turnStepThinking: "思考中",
  turnSummaryThinking: "已思考 {t} 次",
  turnSummaryTools: "调用 {y} 个工具",
  turnSummaryBoth: "已思考 {t} 次 · 调用 {y} 个工具",
  turnFailedCount: "{n} 步失败",
  turnTimelineLabel: "执行时间线",
  interactionRequired: "需要你的确认",
  interactionConfirm: "确认",
  interactionCancel: "取消",
  interactionSubmit: "提交",
  interactionInputPlaceholder: "输入内容…",
  aborted: "已停止生成",
  scrollToBottom: "回到底部",
  scrollAnchors: "消息导航",
  scrollAnchorTurn: "第 {n} 轮：{preview}",
  slashMenuLabel: "斜杠命令",
  slashLoading: "正在加载可用命令…",
  slashSourceExtension: "扩展",
  slashSourcePrompt: "模板",
  slashSourceSkill: "技能",
  slashSourceBuiltin: "快捷",
  cmdNewDesc: "新建空白会话",
  cmdCompactDesc: "压缩当前会话上下文",
  cmdReloadDesc: "重启本地 pi 进程以重载配置与扩展",
  compactDoneNotice: "会话上下文已压缩。",
  compactFailedNotice: "压缩失败：{error}",
  reloadDoneNotice: "已请求重启本地 pi 服务。",
  reloadFailedNotice: "重启本地 pi 服务失败。",
  sessionRefMenuLabel: "引用历史会话",
  sessionRefEmpty: "暂无可引用的历史会话",
  sessionRefLoading: "读取摘要中…",
  sessionRefFailed: "摘要读取失败",
  sessionRefRemove: "移除引用 {title}",
  sessionRefLimitNotice: "单条消息最多引用 {n} 个历史会话。",
  sessionRefSendBlockedNotice: "部分引用会话摘要读取失败，请先移除失败的引用后再发送。",
  sessionRefLoadFailedSendNotice: "引用会话「{title}」摘要读取失败，消息未发送。",
  launching: "正在通过 Native Messaging 拉起本地 pi 服务…",
  connecting: "正在连接到本地 pi 服务…",
  loadingHistory: "正在加载会话历史…",
  reconnecting: "连接断开，正在重连 ({attempt}/{max})…",
  stoppedTitle: "本地 pi 服务已停止",
  stoppedDesc: "收到关闭码 4002，已暂停自动重连。",
  restart: "重新启动",
  takenOverTitle: "已在另一个侧边栏打开",
  takenOverDesc: "当前连接已被接管（4001），已暂停自动重连。",
  reconnect: "重新连接",
  retry: "重试",
  errorTitle: "无法连接到本地 pi 服务",
  installHint: "请在 pi-ardia 仓库目录运行以下安装命令，完成后点击重试：",
  errorDetail: "详细信息",
  disconnectedTitle: "连接已断开",
  disconnectedDesc: "自动重连次数已用尽，请确认本地环境后手动重试。",
  modelFallback: "原模型配置不可用，已自动回退到默认模型。",
  externalImage: "外部图片",
  blockedImage: "已拦截图片",
  loadImage: "加载图片",
  openInNewTab: "在新标签打开",
  imageLoadFailed: "图片加载失败",
  httpImageCspNote: "HTTP 图片受 CSP 限制，无法内嵌加载",
  loadErrorsTitle: "本地 pi 服务输出了 {n} 条错误日志",
  loadErrorsToggle: "查看日志",
  dismiss: "关闭",
  nativeErrNotInstalled: "未检测到 Native Messaging 启动宿主，请先安装。",
  nativeErrNodeNotFound: "未找到 Node.js 运行时，请确认 Node >= 22.6 已安装。",
  nativeErrPiNotFound: "未找到 pi 命令，请先安装 pi CLI 或在安装宿主时通过 --pi 指定路径。",
  nativeErrPiwNotFound: "未找到本地桥接程序（bridge.cjs），请先运行 pnpm build:ext。",
  nativeErrPiwStartFailed: "本地 pi 桥接服务启动失败。",
  nativeErrStartupTimeout: "等待本地 pi 桥接服务启动超时。",
  nativeErrAuthMissing: "本地桥接服务缺少认证令牌。",
  nativeErrInvalidRequest: "Native Messaging 请求参数无效。",
  nativeErrStartFailed: "启动本地 pi 服务失败。",
  nativeErrTimeout: "等待 Native Messaging 宿主响应超时。",
  thinkingOff: "关闭",
  thinkingMinimal: "极低",
  thinkingLow: "低",
  thinkingMedium: "中",
  thinkingHigh: "高",
  thinkingXHigh: "极高",
  thinkingMax: "最高",
  thinkingUnsupported: "当前模型未启用推理（reasoning: false）",
  justNow: "刚刚",
  minutesAgo: "{n} 分钟前",
  hoursAgo: "{n} 小时前",
  daysAgo: "{n} 天前",
} as const;

export type I18nKey = keyof typeof zhCN;

const en: Record<I18nKey, string> = {
  appName: "pi-ardia",
  newSession: "New session",
  newSessionTooltip: "New session (Ctrl+N)",
  switchSession: "Switch session",
  noSessions: "No saved sessions",
  emptySessionDisabled: "Already in an empty session",
  sessions: "Sessions",
  untitledSession: "Untitled session",
  deleteSession: "Delete session",
  confirmDeleteSession: "Confirm delete session",
  confirm: "Confirm",
  theme: "Theme",
  themeSystem: "System",
  themeLight: "Light",
  themeDark: "Dark",
  language: "Language",
  welcomeTitle: "Ready when you are",
  welcomeSubtitle: "Connected to your local pi agent inside the Ardia side panel.",
  placeholder: "Message… (Enter to send, Shift+Enter for newline)",
  placeholderStreaming: "Generating… Enter to steer, ⌥/⌘+Enter to queue",
  placeholderConnecting: "Connecting to local pi service…",
  placeholderStopped: "Local pi service stopped",
  placeholderError: "Reconnect to local pi service to continue",
  send: "Send",
  steerSend: "Steer now (Enter)",
  followUpSend: "Queue follow-up (⌥/⌘+Enter)",
  queueSteerTag: "Steer",
  queueFollowUpTag: "Queued",
  queueClear: "Clear queue",
  compactingContext: "Compacting conversation context…",
  stop: "Stop generating",
  copy: "Copy",
  copied: "Copied",
  copyCode: "Copy code",
  mermaidStreaming: "Generating…",
  mermaidRendering: "Rendering…",
  mermaidErrorBadge: "Syntax error · source fallback",
  mermaidViewDiagram: "Diagram",
  mermaidViewSource: "Source",
  mermaidExpand: "Expand diagram",
  mermaidClose: "Close",
  mermaidZoomIn: "Zoom in",
  mermaidZoomOut: "Zoom out",
  mermaidZoomFit: "Fit",
  mermaidZoomReset: "100%",
  mermaidCopySource: "Copy source",
  copyCommand: "Copy command",
  copyMessage: "Copy message",
  skillExpand: "View",
  skillCollapse: "Hide",
  skillExpandAria: "Expand skill {name} content",
  skillCollapseAria: "Collapse skill {name} content",
  edit: "Edit",
  editFromHere: "Edit from here",
  editFromHereTitle: "Branch within this session and edit from this message",
  newSessionFromMessage: "New session from message",
  newSessionFromMessageTitle: "Fork into an independent session without changing the original",
  branchEditNotice: "Branched inside this session. Edit your message and send.",
  branchNewSessionNotice: "Created a new session from this message. Original session is unchanged.",
  branchNewSessionFailedNotice: "Failed to create branched session.",
  branchRollbackDesyncNotice: "Branch switch failed and could not restore the session pointer; please reload the session.",
  retryBranchFailedNotice: "Could not branch before this turn; retry cancelled without sending a duplicate message.",
  saveAndSend: "Save & send",
  cancel: "Cancel",
  retryReply: "Retry",
  editFallbackNotice: "Branching is unavailable for this message; loaded it into the composer.",
  editPlaceholder: "Edit message…",
  sharePageClose: "Disable page context sharing",
  sharePageRestore: "Restore page sharing",
  restrictedPage: "Restricted page (URL/title only)",
  selectionTruncated: "truncated",
  model: "Model",
  selectModel: "Select model",
  searchModels: "Search models…",
  noModels: "No models available",
  thinkingLevel: "Thinking",
  thinkingBlock: "Thinking",
  thinkingStreaming: "Thinking…",
  toolRunning: "Running…",
  toolPending: "Pending…",
  toolError: "Failed",
  toolAborted: "Stopped",
  toolArguments: "Arguments",
  toolOutput: "Output",
  toolDiff: "Diff",
  toolNoOutput: "No output",
  turnProcessing: "Working · step {n}: {status}",
  turnStepThinking: "Thinking",
  turnSummaryThinking: "Thought {t} time(s)",
  turnSummaryTools: "Called {y} tool(s)",
  turnSummaryBoth: "Thought {t} time(s) · called {y} tool(s)",
  turnFailedCount: "{n} failed",
  turnTimelineLabel: "Execution timeline",
  interactionRequired: "Action required",
  interactionConfirm: "Confirm",
  interactionCancel: "Cancel",
  interactionSubmit: "Submit",
  interactionInputPlaceholder: "Enter value…",
  aborted: "Generation stopped",
  scrollToBottom: "Scroll to bottom",
  scrollAnchors: "Message anchors",
  scrollAnchorTurn: "Turn {n}: {preview}",
  slashMenuLabel: "Slash commands",
  slashLoading: "Loading commands…",
  slashSourceExtension: "Extension",
  slashSourcePrompt: "Prompt",
  slashSourceSkill: "Skill",
  slashSourceBuiltin: "Shortcut",
  cmdNewDesc: "Start a new empty session",
  cmdCompactDesc: "Compact the current session context",
  cmdReloadDesc: "Restart local pi to reload config and extensions",
  compactDoneNotice: "Session context compacted.",
  compactFailedNotice: "Compaction failed: {error}",
  reloadDoneNotice: "Restarting local pi service.",
  reloadFailedNotice: "Failed to restart local pi service.",
  sessionRefMenuLabel: "Reference past session",
  sessionRefEmpty: "No past sessions available",
  sessionRefLoading: "Loading summary…",
  sessionRefFailed: "Summary unavailable",
  sessionRefRemove: "Remove reference {title}",
  sessionRefLimitNotice: "You can reference up to {n} sessions per message.",
  sessionRefSendBlockedNotice: "Some referenced session summaries failed to load. Remove failed references before sending.",
  sessionRefLoadFailedSendNotice: "Failed to load summary for \"{title}\"; message was not sent.",
  launching: "Starting local pi service via Native Messaging…",
  connecting: "Connecting to local pi service…",
  loadingHistory: "Loading session history…",
  reconnecting: "Connection lost, reconnecting ({attempt}/{max})…",
  stoppedTitle: "Local pi service stopped",
  stoppedDesc: "Received close code 4002. Auto-reconnect is paused.",
  restart: "Restart",
  takenOverTitle: "Opened in another side panel",
  takenOverDesc: "This session was taken over (4001). Auto-reconnect is paused.",
  reconnect: "Reconnect",
  retry: "Retry",
  errorTitle: "Could not connect to local pi service",
  installHint: "Run this command inside the pi-ardia repository, then click Retry:",
  errorDetail: "Details",
  disconnectedTitle: "Disconnected",
  disconnectedDesc: "Automatic reconnection attempts exhausted. Please retry manually.",
  modelFallback: "Configured model was unavailable; fell back to default model.",
  externalImage: "External image",
  blockedImage: "Blocked image",
  loadImage: "Load image",
  openInNewTab: "Open in new tab",
  imageLoadFailed: "Failed to load image",
  httpImageCspNote: "HTTP images cannot load inline under HTTPS-only CSP",
  loadErrorsTitle: "Local pi service reported {n} stderr warning(s)",
  loadErrorsToggle: "View logs",
  dismiss: "Dismiss",
  nativeErrNotInstalled: "Native Messaging launcher host is not installed.",
  nativeErrNodeNotFound: "Node.js runtime not found. Please install Node >= 22.6.",
  nativeErrPiNotFound: "pi command not found. Install pi CLI or pass --pi during host install.",
  nativeErrPiwNotFound: "Local bridge bundle (bridge.cjs) is missing. Run pnpm build:ext first.",
  nativeErrPiwStartFailed: "Failed to start local pi bridge service.",
  nativeErrStartupTimeout: "Timed out waiting for local pi bridge service to start.",
  nativeErrAuthMissing: "Local bridge service is missing an authentication token.",
  nativeErrInvalidRequest: "Invalid Native Messaging launch request.",
  nativeErrStartFailed: "Failed to start local pi service.",
  nativeErrTimeout: "Timed out waiting for Native Messaging host response.",
  thinkingOff: "Off",
  thinkingMinimal: "Minimal",
  thinkingLow: "Low",
  thinkingMedium: "Medium",
  thinkingHigh: "High",
  thinkingXHigh: "Extra High",
  thinkingMax: "Max",
  thinkingUnsupported: "Reasoning not enabled for this model (reasoning: false)",
  justNow: "just now",
  minutesAgo: "{n}m ago",
  hoursAgo: "{n}h ago",
  daysAgo: "{n}d ago",
};

const DICTIONARIES: Record<LocaleId, Record<I18nKey, string>> = {
  "zh-CN": zhCN,
  en,
};

export function t(
  locale: LocaleId,
  key: I18nKey,
  vars?: Record<string, string | number>,
): string {
  const dict = DICTIONARIES[locale] ?? DICTIONARIES["zh-CN"];
  let text = dict[key] ?? DICTIONARIES.en[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

export function detectInitialLocale(): LocaleId {
  if (typeof navigator !== "undefined" && typeof navigator.language === "string") {
    return navigator.language.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
  }
  return "zh-CN";
}

export function normalizeLocale(value: unknown): LocaleId | null {
  if (value === "zh-CN" || value === "en") return value;
  return null;
}

export function translateThinkingLevel(locale: LocaleId, level: string): string {
  switch (level.toLowerCase()) {
    case "off":
      return t(locale, "thinkingOff");
    case "minimal":
      return t(locale, "thinkingMinimal");
    case "low":
      return t(locale, "thinkingLow");
    case "medium":
      return t(locale, "thinkingMedium");
    case "high":
      return t(locale, "thinkingHigh");
    case "xhigh":
      return t(locale, "thinkingXHigh");
    case "max":
      return t(locale, "thinkingMax");
    default:
      return level;
  }
}

export function translateNativeError(
  locale: LocaleId,
  code: NativeLaunchErrorCode | string | undefined,
): string {
  switch (code) {
    case "native-host-not-installed":
      return t(locale, "nativeErrNotInstalled");
    case "node_not_found":
      return t(locale, "nativeErrNodeNotFound");
    case "pi_not_found":
      return t(locale, "nativeErrPiNotFound");
    case "piw_not_found":
      return t(locale, "nativeErrPiwNotFound");
    case "piw_start_failed":
      return t(locale, "nativeErrPiwStartFailed");
    case "startup_timeout":
      return t(locale, "nativeErrStartupTimeout");
    case "auth_missing":
      return t(locale, "nativeErrAuthMissing");
    case "invalid_request":
      return t(locale, "nativeErrInvalidRequest");
    case "native-host-timeout":
      return t(locale, "nativeErrTimeout");
    case "native-host-start-failed":
    default:
      return t(locale, "nativeErrStartFailed");
  }
}

export function formatRelativeTime(locale: LocaleId, timestamp?: number): string {
  if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0) return "";
  const diffMs = Math.max(0, Date.now() - timestamp);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return t(locale, "justNow");
  if (mins < 60) return t(locale, "minutesAgo", { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t(locale, "hoursAgo", { n: hours });
  const days = Math.floor(hours / 24);
  return t(locale, "daysAgo", { n: days });
}
