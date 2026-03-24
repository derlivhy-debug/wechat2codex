import type {
  ApprovalMode,
  ModelReasoningEffort,
  SandboxMode,
  WebSearchMode,
} from "@openai/codex-sdk";

export type ChannelId = "feishu" | "wechat";
export type ProviderId = "codex" | "claude";
export type InputSource = "text" | "voice" | "image" | "file" | "video" | "mixed";
export type AttachmentKind = "image" | "file" | "audio" | "video";

export type LoadedProject = {
  key: string;
  label: string;
  path: string;
  sandboxMode?: SandboxMode;
  skipGitRepoCheck: boolean;
  additionalDirectories: string[];
};

export type LoadedConfig = {
  rootDir: string;
  files: {
    envPath: string;
    projectsConfigPath: string;
  };
  service: {
    port: number;
    logLevel: string;
    dataDir: string;
    dbPath: string;
    maxConcurrentTasks: number;
    maxMessageChars: number;
    deleteAudioAfterTranscription: boolean;
    retainDownloadedMediaHours: number;
    retainProcessedEventDays: number;
  };
  channels: {
    feishu: {
      enabled: boolean;
      mode: "ws" | "webhook";
      appId: string;
      appSecret: string;
      verificationToken?: string;
      encryptKey?: string;
      botOpenId?: string;
      groupRequireMention: boolean;
      allowedChatIds: Set<string>;
      allowedOpenIds: Set<string>;
      replyInThread: boolean;
      ackTemplate: string;
      progressTemplate: string;
      progressIntervalSeconds: number;
      voiceInputEnabled: boolean;
      voiceTranscriptionCommand?: string;
      attachmentsEnabled: boolean;
    };
    wechat: {
      enabled: boolean;
      botToken: string;
      baseUrl: string;
      cdnBaseUrl?: string;
      wechatUin?: string;
      allowedUserIds: Set<string>;
      ackTemplate: string;
      progressTemplate: string;
      progressIntervalSeconds: number;
      attachmentsEnabled: boolean;
      voiceInputEnabled: boolean;
      replyMediaEnabled: boolean;
    };
  };
  providers: {
    defaultProvider: ProviderId;
    codex: {
      apiKey?: string;
      baseUrl?: string;
      model?: string;
      sandboxMode: SandboxMode;
      approvalPolicy: ApprovalMode;
      reasoningEffort: ModelReasoningEffort;
      webSearchMode: WebSearchMode;
      networkAccessEnabled: boolean;
      resumeMissingThreadMode: "restart" | "fail";
    };
    claude: {
      enabled: boolean;
      command: string;
      model?: string;
      effort: "low" | "medium" | "high" | "max";
      permissionMode: "default" | "bypassPermissions" | "plan";
      maxTurns: number;
      appendSystemPrompt?: string;
    };
  };
  projects: {
    defaultProjectKey?: string;
    list: LoadedProject[];
    byKey: Map<string, LoadedProject>;
  };
};

export type MentionInfo = {
  key: string;
  name: string;
  openId?: string;
  userId?: string;
  unionId?: string;
};

export type MessageAttachment = {
  id: string;
  kind: AttachmentKind;
  path: string;
  fileName: string;
  mimeType?: string;
  source: ChannelId;
};

export type IncomingMessage = {
  channel: ChannelId;
  eventKey: string;
  taskId: string;
  chatKey: string;
  chatId: string;
  chatType: string;
  senderId?: string;
  senderType: string;
  senderName?: string;
  messageId: string;
  messageType: string;
  text: string;
  rawText: string;
  normalizedPrompt: string;
  mentions: MentionInfo[];
  isBotMentioned: boolean;
  actionable: boolean;
  actionableReason?: string;
  inputSource: InputSource;
  attachments: MessageAttachment[];
  contextToken?: string;
};

export type TaskStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "ignored"
  | "interrupted";

export type StoredTask = {
  id: string;
  eventKey: string;
  conversationId: string;
  channel: ChannelId;
  chatKey: string;
  chatId: string;
  chatType: string;
  senderId?: string;
  senderType: string;
  senderName?: string;
  messageId: string;
  contextToken?: string;
  userText: string;
  rawText: string;
  normalizedPrompt: string;
  messageType: string;
  inputSource: InputSource;
  attachments: MessageAttachment[];
  projectKey?: string;
  providerKey?: ProviderId;
  status: TaskStatus;
  resultExcerpt?: string;
  errorMessage?: string;
  ackMessageId?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
};

export type ChatConversation = {
  id: string;
  chatKey: string;
  title: string;
  projectKey?: string;
  providerKey: ProviderId;
  createdAt: string;
  updatedAt: string;
};

export type ChatRoute = {
  chatKey: string;
  channel: ChannelId;
  chatId: string;
  chatType: string;
  currentConversationId?: string;
  createdAt: string;
  updatedAt: string;
};

export type TaskSummary = {
  id: string;
  conversationId: string;
  chatKey?: string;
  chatType?: string;
  channel?: ChannelId;
  title?: string;
  status: TaskStatus;
  projectKey?: string;
  providerKey?: ProviderId;
  resultExcerpt?: string;
  errorMessage?: string;
  inputSource?: InputSource;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
};

export type Command =
  | { type: "help" }
  | { type: "projects" }
  | { type: "providers" }
  | { type: "use"; projectKey: string }
  | { type: "provider"; providerKey: ProviderId }
  | { type: "where" }
  | { type: "new"; title?: string }
  | { type: "list" }
  | { type: "current" }
  | { type: "switch"; target: string }
  | { type: "delete"; target: string }
  | { type: "clear" }
  | { type: "status" }
  | { type: "ping" }
  | { type: "unknown"; raw: string };

export type ProviderRunSummary = {
  sessionId: string;
  finalResponse: string;
  changedFiles: string[];
  commands: string[];
  mediaPaths?: string[];
};

export type ProviderRunParams = {
  task: StoredTask;
  prompt: string;
  project: LoadedProject;
  providerKey: ProviderId;
  existingSessionId?: string;
  onSessionId: (sessionId: string) => void;
};

export type ProviderAdapter = {
  key: ProviderId;
  displayName: string;
  isAvailable: () => Promise<boolean>;
  runTask: (params: ProviderRunParams) => Promise<ProviderRunSummary>;
};

export type ChannelCapabilities = {
  canUpdateMessages: boolean;
  supportsVoiceInput: boolean;
  supportsAttachments: boolean;
};

export type ChannelRuntimeState = {
  id: ChannelId;
  enabled: boolean;
  ready: boolean;
  message: string;
};

export type ChannelReplyReceipt = {
  channel: ChannelId;
  messageId?: string;
  fallbackText?: string;
};

export type ChannelAdapter = {
  id: ChannelId;
  capabilities: ChannelCapabilities;
  start: (onMessage: (message: IncomingMessage) => void | Promise<void>) => Promise<void>;
  close: () => void;
  replyText: (task: StoredTask, text: string) => Promise<ChannelReplyReceipt | undefined>;
  updateText: (task: StoredTask, receipt: ChannelReplyReceipt, text: string) => Promise<void>;
};

export type AdminProjectForm = {
  key: string;
  label: string;
  path: string;
  sandboxMode: "" | SandboxMode;
  skipGitRepoCheck: boolean;
  additionalDirectories: string[];
};

export type AdminSettingsPayload = {
  service: {
    port: number;
    logLevel: string;
    maxConcurrentTasks: number;
    maxMessageChars: number;
    dataDir: string;
    deleteAudioAfterTranscription: boolean;
    retainDownloadedMediaHours: number;
    retainProcessedEventDays: number;
  };
  channels: {
    feishu: {
      enabled: boolean;
      mode: "ws" | "webhook";
      appId: string;
      appSecret: string;
      verificationToken: string;
      encryptKey: string;
      botOpenId: string;
      groupRequireMention: boolean;
      allowedChatIds: string;
      allowedOpenIds: string;
      replyInThread: boolean;
      ackTemplate: string;
      progressTemplate: string;
      progressIntervalSeconds: number;
      voiceInputEnabled: boolean;
      voiceTranscriptionCommand: string;
      attachmentsEnabled: boolean;
    };
    wechat: {
      enabled: boolean;
      botToken: string;
      baseUrl: string;
      cdnBaseUrl: string;
      wechatUin: string;
      allowedUserIds: string;
      ackTemplate: string;
      progressTemplate: string;
      progressIntervalSeconds: number;
      attachmentsEnabled: boolean;
      voiceInputEnabled: boolean;
      replyMediaEnabled: boolean;
    };
  };
  providers: {
    defaultProvider: ProviderId;
    codex: {
      apiKey: string;
      baseUrl: string;
      model: string;
      sandboxMode: SandboxMode;
      approvalPolicy: ApprovalMode;
      reasoningEffort: ModelReasoningEffort;
      webSearchMode: WebSearchMode;
      networkAccessEnabled: boolean;
      resumeMissingThreadMode: "restart" | "fail";
    };
    claude: {
      enabled: boolean;
      command: string;
      model: string;
      effort: "low" | "medium" | "high" | "max";
      permissionMode: "default" | "bypassPermissions" | "plan";
      maxTurns: number;
      appendSystemPrompt: string;
    };
  };
  projects: {
    defaultProjectKey: string;
    list: AdminProjectForm[];
  };
};

export type AdminConversationSummary = {
  id: string;
  chatKey: string;
  title: string;
  projectKey?: string;
  providerKey: ProviderId;
  updatedAt: string;
};

export type AdminRouteSummary = {
  chatKey: string;
  channel: ChannelId;
  chatType: string;
  chatId: string;
  currentConversationId?: string;
  updatedAt: string;
};

export type AdminBridgeState = {
  phase: "ready" | "setup-required" | "restart-required";
  canAcceptMessages: boolean;
  message: string;
  channels: ChannelRuntimeState[];
};

export type AdminCodexAuthState = {
  source: "api-key" | "local-login" | "unavailable";
  loggedIn: boolean;
  statusText: string;
  detail: string;
  checkedAt: string;
};

export type AdminStorageSummary = {
  tasks: number;
  conversations: number;
  routes: number;
  providerSessions: number;
  attachments: number;
};

export type AdminSnapshot = {
  form: AdminSettingsPayload;
  runtime: {
    port: number;
    files: {
      envPath: string;
      projectsConfigPath: string;
    };
    loadedProjectKeys: string[];
    defaultProjectKey?: string;
    recentTasks: TaskSummary[];
    recentConversations: AdminConversationSummary[];
    recentRoutes: AdminRouteSummary[];
    storage: AdminStorageSummary;
    lastSavedAt?: string;
    restartRequired: boolean;
    restartReasons: string[];
    bridge: AdminBridgeState;
    codexAuth: AdminCodexAuthState;
  };
};

export type AdminDeletePayload =
  | { scope: "all-history" }
  | { scope: "conversation"; conversationId: string }
  | { scope: "attachments" };

export type AdminWechatLoginStart = {
  qrcode: string;
  qrContent: string;
  qrDataUrl: string;
  baseUrl: string;
  cdnBaseUrl: string;
};

export type AdminWechatLoginStatus = {
  qrcode: string;
  status: "wait" | "scaned" | "confirmed" | "expired" | string;
  scanned: boolean;
  confirmed: boolean;
  expired: boolean;
  credentials?: {
    botToken: string;
    baseUrl: string;
    cdnBaseUrl: string;
    ilinkBotId?: string;
    ilinkUserId?: string;
  };
};
