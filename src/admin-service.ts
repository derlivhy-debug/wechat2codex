import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { Logger } from "pino";
import QRCode from "qrcode";
import { z } from "zod";

import type {
  AdminBridgeState,
  AdminCodexAuthState,
  AdminDeletePayload,
  AdminWechatLoginStart,
  AdminWechatLoginStatus,
  AdminSettingsPayload,
  AdminSnapshot,
  ChannelRuntimeState,
  LoadedConfig,
} from "./types.js";
import { StateStore } from "./state-store.js";
import { nowIso, parseBoolean, parseCsv } from "./utils.js";

const sandboxValues = ["read-only", "workspace-write", "danger-full-access"] as const;
const approvalValues = ["never", "on-request", "on-failure", "untrusted"] as const;
const reasoningValues = ["minimal", "low", "medium", "high", "xhigh"] as const;
const webSearchValues = ["disabled", "cached", "live"] as const;
const providerValues = ["codex", "claude"] as const;
const authCacheMs = 10_000;
const defaultWechatBaseUrl = "https://ilinkai.weixin.qq.com";
const defaultWechatCdnBaseUrl = "https://novac2c.cdn.weixin.qq.com/c2c";
const wechatBotType = "3";
const wechatLoginLongPollTimeoutMs = 45_000;

const projectSchema = z.object({
  key: z.string().trim().min(1, "项目 key 不能为空"),
  label: z.string().trim().min(1, "显示名称不能为空"),
  path: z.string().trim().min(1, "仓库路径不能为空"),
  sandboxMode: z.union([z.literal(""), z.enum(sandboxValues)]),
  skipGitRepoCheck: z.boolean(),
  additionalDirectories: z.array(z.string().trim()).default([]),
});

const deletePayloadSchema = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("all-history") }),
  z.object({ scope: z.literal("conversation"), conversationId: z.string().trim().min(1) }),
  z.object({ scope: z.literal("attachments") }),
]);

const settingsSchema = z
  .object({
    service: z.object({
      port: z.coerce.number().int().positive(),
      logLevel: z.string().trim().min(1),
      maxConcurrentTasks: z.coerce.number().int().positive(),
      maxMessageChars: z.coerce.number().int().positive(),
      dataDir: z.string().trim().min(1),
      deleteAudioAfterTranscription: z.boolean(),
      retainDownloadedMediaHours: z.coerce.number().int().nonnegative(),
      retainProcessedEventDays: z.coerce.number().int().nonnegative(),
    }),
    channels: z.object({
      feishu: z.object({
        enabled: z.boolean(),
        mode: z.enum(["ws", "webhook"]),
        appId: z.string().trim(),
        appSecret: z.string().trim(),
        verificationToken: z.string().trim(),
        encryptKey: z.string().trim(),
        botOpenId: z.string().trim(),
        groupRequireMention: z.boolean(),
        allowedChatIds: z.string(),
        allowedOpenIds: z.string(),
        replyInThread: z.boolean(),
        ackTemplate: z.string().trim().min(1),
        progressTemplate: z.string().trim().min(1),
        progressIntervalSeconds: z.coerce.number().int().nonnegative(),
        voiceInputEnabled: z.boolean(),
        voiceTranscriptionCommand: z.string().trim(),
        attachmentsEnabled: z.boolean(),
      }),
      wechat: z.object({
        enabled: z.boolean(),
        botToken: z.string().trim(),
        baseUrl: z.string().trim(),
        cdnBaseUrl: z.string().trim(),
        wechatUin: z.string().trim(),
        allowedUserIds: z.string(),
        ackTemplate: z.string().trim().min(1),
        progressTemplate: z.string().trim().min(1),
        progressIntervalSeconds: z.coerce.number().int().nonnegative(),
        attachmentsEnabled: z.boolean(),
        voiceInputEnabled: z.boolean(),
        replyMediaEnabled: z.boolean(),
      }),
    }),
    providers: z.object({
      defaultProvider: z.enum(providerValues),
      codex: z.object({
        apiKey: z.string().trim(),
        baseUrl: z.string().trim(),
        model: z.string().trim(),
        sandboxMode: z.enum(sandboxValues),
        approvalPolicy: z.enum(approvalValues),
        reasoningEffort: z.enum(reasoningValues),
        webSearchMode: z.enum(webSearchValues),
        networkAccessEnabled: z.boolean(),
        resumeMissingThreadMode: z.enum(["restart", "fail"]),
      }),
      claude: z.object({
        enabled: z.boolean(),
        command: z.string().trim().min(1),
        model: z.string().trim(),
        effort: z.enum(["low", "medium", "high", "max"]),
        permissionMode: z.enum(["default", "bypassPermissions", "plan"]),
        maxTurns: z.coerce.number().int().positive(),
        appendSystemPrompt: z.string().trim(),
      }),
    }),
    projects: z.object({
      defaultProjectKey: z.string().trim(),
      list: z.array(projectSchema).min(1, "至少保留一个项目"),
    }),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [index, project] of value.projects.list.entries()) {
      if (seen.has(project.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `项目 key 重复：${project.key}`,
          path: ["projects", "list", index, "key"],
        });
      }
      seen.add(project.key);
    }

    const defaultProjectKey = value.projects.defaultProjectKey || value.projects.list[0]?.key;
    if (defaultProjectKey && !seen.has(defaultProjectKey)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `默认项目不存在：${defaultProjectKey}`,
        path: ["projects", "defaultProjectKey"],
      });
    }
  });

function toPortablePath(rootDir: string, targetPath: string): string {
  const relative = path.relative(rootDir, targetPath);
  if (!relative || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    return relative ? relative.replaceAll("\\", "/") : ".";
  }
  return targetPath;
}

function toCsv(values: Set<string>): string {
  return [...values].join(", ");
}

function quoteEnvValue(value: string): string {
  if (value === "") {
    return "";
  }

  if (/^[a-zA-Z0-9_./:@\\-]+$/.test(value)) {
    return value;
  }

  return `"${value.replaceAll('"', '\\"').replaceAll("\r", "\\r").replaceAll("\n", "\\n")}"`;
}

function normalizeMultiValue(input: string): string {
  return input
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .join(", ");
}

function generateWechatUin(): string {
  const random = Math.floor(Math.random() * 0xffffffff);
  return Buffer.from(String(random), "utf8").toString("base64");
}

function isWechatLoginTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return (
    error.name === "TimeoutError" ||
    error.name === "AbortError" ||
    /aborted due to timeout/i.test(error.message) ||
    /operation was aborted/i.test(error.message)
  );
}

function configToForm(config: LoadedConfig): AdminSettingsPayload {
  return {
    service: {
      port: config.service.port,
      logLevel: config.service.logLevel,
      maxConcurrentTasks: config.service.maxConcurrentTasks,
      maxMessageChars: config.service.maxMessageChars,
      dataDir: toPortablePath(config.rootDir, config.service.dataDir),
      deleteAudioAfterTranscription: config.service.deleteAudioAfterTranscription,
      retainDownloadedMediaHours: config.service.retainDownloadedMediaHours,
      retainProcessedEventDays: config.service.retainProcessedEventDays,
    },
    channels: {
      feishu: {
        enabled: config.channels.feishu.enabled,
        mode: config.channels.feishu.mode,
        appId: config.channels.feishu.appId,
        appSecret: config.channels.feishu.appSecret,
        verificationToken: config.channels.feishu.verificationToken ?? "",
        encryptKey: config.channels.feishu.encryptKey ?? "",
        botOpenId: config.channels.feishu.botOpenId ?? "",
        groupRequireMention: config.channels.feishu.groupRequireMention,
        allowedChatIds: toCsv(config.channels.feishu.allowedChatIds),
        allowedOpenIds: toCsv(config.channels.feishu.allowedOpenIds),
        replyInThread: config.channels.feishu.replyInThread,
        ackTemplate: config.channels.feishu.ackTemplate,
        progressTemplate: config.channels.feishu.progressTemplate,
        progressIntervalSeconds: config.channels.feishu.progressIntervalSeconds,
        voiceInputEnabled: config.channels.feishu.voiceInputEnabled,
        voiceTranscriptionCommand: config.channels.feishu.voiceTranscriptionCommand ?? "",
        attachmentsEnabled: config.channels.feishu.attachmentsEnabled,
      },
      wechat: {
        enabled: config.channels.wechat.enabled,
        botToken: config.channels.wechat.botToken,
        baseUrl: config.channels.wechat.baseUrl,
        cdnBaseUrl: config.channels.wechat.cdnBaseUrl ?? "",
        wechatUin: config.channels.wechat.wechatUin ?? "",
        allowedUserIds: toCsv(config.channels.wechat.allowedUserIds),
        ackTemplate: config.channels.wechat.ackTemplate,
        progressTemplate: config.channels.wechat.progressTemplate,
        progressIntervalSeconds: config.channels.wechat.progressIntervalSeconds,
        attachmentsEnabled: config.channels.wechat.attachmentsEnabled,
        voiceInputEnabled: config.channels.wechat.voiceInputEnabled,
        replyMediaEnabled: config.channels.wechat.replyMediaEnabled,
      },
    },
    providers: {
      defaultProvider: config.providers.defaultProvider,
      codex: {
        apiKey: config.providers.codex.apiKey ?? "",
        baseUrl: config.providers.codex.baseUrl ?? "",
        model: config.providers.codex.model ?? "",
        sandboxMode: config.providers.codex.sandboxMode,
        approvalPolicy: config.providers.codex.approvalPolicy,
        reasoningEffort: config.providers.codex.reasoningEffort,
        webSearchMode: config.providers.codex.webSearchMode,
        networkAccessEnabled: config.providers.codex.networkAccessEnabled,
        resumeMissingThreadMode: config.providers.codex.resumeMissingThreadMode,
      },
      claude: {
        enabled: config.providers.claude.enabled,
        command: config.providers.claude.command,
        model: config.providers.claude.model ?? "",
        effort: config.providers.claude.effort,
        permissionMode: config.providers.claude.permissionMode,
        maxTurns: config.providers.claude.maxTurns,
        appendSystemPrompt: config.providers.claude.appendSystemPrompt ?? "",
      },
    },
    projects: {
      defaultProjectKey: config.projects.defaultProjectKey ?? config.projects.list[0]?.key ?? "",
      list: config.projects.list.map((project) => ({
        key: project.key,
        label: project.label,
        path: project.path,
        sandboxMode: project.sandboxMode ?? "",
        skipGitRepoCheck: project.skipGitRepoCheck,
        additionalDirectories: [...project.additionalDirectories],
      })),
    },
  };
}

function normalizeSettings(input: unknown): AdminSettingsPayload {
  const parsed = settingsSchema.parse(input);
  const projects = parsed.projects.list.map((project) => ({
    ...project,
    key: project.key.trim(),
    label: project.label.trim(),
    path: project.path.trim(),
    additionalDirectories: project.additionalDirectories.map((entry) => entry.trim()).filter(Boolean),
  }));

  return {
    ...parsed,
    channels: {
      feishu: {
        ...parsed.channels.feishu,
        allowedChatIds: normalizeMultiValue(parsed.channels.feishu.allowedChatIds),
        allowedOpenIds: normalizeMultiValue(parsed.channels.feishu.allowedOpenIds),
      },
      wechat: {
        ...parsed.channels.wechat,
        wechatUin:
          parsed.channels.wechat.wechatUin ||
          (parsed.channels.wechat.enabled && parsed.channels.wechat.botToken ? generateWechatUin() : ""),
        allowedUserIds: normalizeMultiValue(parsed.channels.wechat.allowedUserIds),
      },
    },
    projects: {
      defaultProjectKey: parsed.projects.defaultProjectKey || projects[0]?.key || "",
      list: projects,
    },
  };
}

function buildEnvText(config: LoadedConfig, form: AdminSettingsPayload): string {
  const projectConfigPath = toPortablePath(config.rootDir, config.files.projectsConfigPath);
  return [
    "NODE_ENV=production",
    `PORT=${form.service.port}`,
    `LOG_LEVEL=${quoteEnvValue(form.service.logLevel)}`,
    `PROJECTS_CONFIG_PATH=${quoteEnvValue(projectConfigPath)}`,
    `DATA_DIR=${quoteEnvValue(form.service.dataDir)}`,
    `MAX_CONCURRENT_TASKS=${form.service.maxConcurrentTasks}`,
    `MAX_MESSAGE_CHARS=${form.service.maxMessageChars}`,
    `DELETE_AUDIO_AFTER_TRANSCRIPTION=${form.service.deleteAudioAfterTranscription}`,
    `RETAIN_DOWNLOADED_MEDIA_HOURS=${form.service.retainDownloadedMediaHours}`,
    `RETAIN_PROCESSED_EVENT_DAYS=${form.service.retainProcessedEventDays}`,
    "",
    `FEISHU_ENABLED=${form.channels.feishu.enabled}`,
    `FEISHU_MODE=${form.channels.feishu.mode}`,
    `FEISHU_APP_ID=${quoteEnvValue(form.channels.feishu.appId)}`,
    `FEISHU_APP_SECRET=${quoteEnvValue(form.channels.feishu.appSecret)}`,
    `FEISHU_VERIFICATION_TOKEN=${quoteEnvValue(form.channels.feishu.verificationToken)}`,
    `FEISHU_ENCRYPT_KEY=${quoteEnvValue(form.channels.feishu.encryptKey)}`,
    `FEISHU_BOT_OPEN_ID=${quoteEnvValue(form.channels.feishu.botOpenId)}`,
    `FEISHU_GROUP_REQUIRE_MENTION=${form.channels.feishu.groupRequireMention}`,
    `FEISHU_ALLOWED_CHAT_IDS=${quoteEnvValue(form.channels.feishu.allowedChatIds)}`,
    `FEISHU_ALLOWED_OPEN_IDS=${quoteEnvValue(form.channels.feishu.allowedOpenIds)}`,
    `FEISHU_REPLY_IN_THREAD=${form.channels.feishu.replyInThread}`,
    `FEISHU_ACK_TEMPLATE=${quoteEnvValue(form.channels.feishu.ackTemplate)}`,
    `FEISHU_PROGRESS_TEMPLATE=${quoteEnvValue(form.channels.feishu.progressTemplate)}`,
    `FEISHU_PROGRESS_INTERVAL_SECONDS=${form.channels.feishu.progressIntervalSeconds}`,
    `FEISHU_VOICE_INPUT_ENABLED=${form.channels.feishu.voiceInputEnabled}`,
    `FEISHU_VOICE_TRANSCRIPTION_COMMAND=${quoteEnvValue(form.channels.feishu.voiceTranscriptionCommand)}`,
    `FEISHU_ATTACHMENTS_ENABLED=${form.channels.feishu.attachmentsEnabled}`,
    "",
    `WECHAT_ENABLED=${form.channels.wechat.enabled}`,
    `WECHAT_BOT_TOKEN=${quoteEnvValue(form.channels.wechat.botToken)}`,
    `WECHAT_BASE_URL=${quoteEnvValue(form.channels.wechat.baseUrl)}`,
    `WECHAT_CDN_BASE_URL=${quoteEnvValue(form.channels.wechat.cdnBaseUrl)}`,
    `WECHAT_UIN=${quoteEnvValue(form.channels.wechat.wechatUin)}`,
    `WECHAT_ALLOWED_USER_IDS=${quoteEnvValue(form.channels.wechat.allowedUserIds)}`,
    `WECHAT_ACK_TEMPLATE=${quoteEnvValue(form.channels.wechat.ackTemplate)}`,
    `WECHAT_PROGRESS_TEMPLATE=${quoteEnvValue(form.channels.wechat.progressTemplate)}`,
    `WECHAT_PROGRESS_INTERVAL_SECONDS=${form.channels.wechat.progressIntervalSeconds}`,
    `WECHAT_ATTACHMENTS_ENABLED=${form.channels.wechat.attachmentsEnabled}`,
    `WECHAT_VOICE_INPUT_ENABLED=${form.channels.wechat.voiceInputEnabled}`,
    `WECHAT_REPLY_MEDIA_ENABLED=${form.channels.wechat.replyMediaEnabled}`,
    "",
    `DEFAULT_PROVIDER=${form.providers.defaultProvider}`,
    `CODEX_API_KEY=${quoteEnvValue(form.providers.codex.apiKey)}`,
    `CODEX_BASE_URL=${quoteEnvValue(form.providers.codex.baseUrl)}`,
    `CODEX_MODEL=${quoteEnvValue(form.providers.codex.model)}`,
    `CODEX_SANDBOX_MODE=${form.providers.codex.sandboxMode}`,
    `CODEX_APPROVAL_POLICY=${form.providers.codex.approvalPolicy}`,
    `CODEX_REASONING_EFFORT=${form.providers.codex.reasoningEffort}`,
    `CODEX_WEB_SEARCH_MODE=${form.providers.codex.webSearchMode}`,
    `CODEX_NETWORK_ACCESS_ENABLED=${form.providers.codex.networkAccessEnabled}`,
    `CODEX_RESUME_MISSING_THREAD_MODE=${form.providers.codex.resumeMissingThreadMode}`,
    "",
    `CLAUDE_ENABLED=${form.providers.claude.enabled}`,
    `CLAUDE_COMMAND=${quoteEnvValue(form.providers.claude.command)}`,
    `CLAUDE_MODEL=${quoteEnvValue(form.providers.claude.model)}`,
    `CLAUDE_EFFORT=${form.providers.claude.effort}`,
    `CLAUDE_PERMISSION_MODE=${form.providers.claude.permissionMode}`,
    `CLAUDE_MAX_TURNS=${form.providers.claude.maxTurns}`,
    `CLAUDE_APPEND_SYSTEM_PROMPT=${quoteEnvValue(form.providers.claude.appendSystemPrompt)}`,
    "",
  ].join("\n");
}

function buildProjectsText(form: AdminSettingsPayload): string {
  return `${JSON.stringify(
    {
      defaultProject: form.projects.defaultProjectKey,
      projects: form.projects.list.map((project) => ({
        key: project.key,
        label: project.label,
        path: project.path,
        sandboxMode: project.sandboxMode || undefined,
        skipGitRepoCheck: project.skipGitRepoCheck,
        additionalDirectories: project.additionalDirectories,
      })),
    },
    null,
    2,
  )}\n`;
}

function resolveCodexStatusCommand(rootDir: string): string {
  const localWindows = path.join(rootDir, "node_modules", ".bin", "codex.cmd");
  if (fs.existsSync(localWindows)) {
    return localWindows;
  }

  const localBinary = path.join(rootDir, "node_modules", ".bin", "codex");
  if (fs.existsSync(localBinary)) {
    return localBinary;
  }

  return "codex";
}

export class AdminService {
  private savedForm: AdminSettingsPayload;
  private lastSavedAt?: string;
  private cachedCodexAuth?: { at: number; state: AdminCodexAuthState };
  private readonly codexStatusCommand: string;
  private runtimeChannels: ChannelRuntimeState[] = [];

  constructor(
    private readonly config: LoadedConfig,
    private readonly store: StateStore,
    private readonly logger: Logger,
  ) {
    this.savedForm = configToForm(config);
    this.codexStatusCommand = resolveCodexStatusCommand(config.rootDir);
  }

  setChannelStates(channels: ChannelRuntimeState[]): void {
    this.runtimeChannels = channels;
  }

  updateChannelState(channel: ChannelRuntimeState): void {
    const next = [...this.runtimeChannels];
    const index = next.findIndex((item) => item.id === channel.id);
    if (index >= 0) {
      next[index] = channel;
    } else {
      next.push(channel);
    }
    this.runtimeChannels = next;
  }

  getSnapshot(): AdminSnapshot {
    const runtimeForm = configToForm(this.config);
    const restartReasons = this.getRestartReasons(this.savedForm, runtimeForm);

    return {
      form: structuredClone(this.savedForm),
      runtime: {
        port: this.config.service.port,
        files: {
          envPath: this.config.files.envPath,
          projectsConfigPath: this.config.files.projectsConfigPath,
        },
        loadedProjectKeys: this.config.projects.list.map((project) => project.key),
        defaultProjectKey: this.config.projects.defaultProjectKey,
        recentTasks: this.store.listRecentTasks(12),
        recentConversations: this.store.listRecentConversations(12),
        recentRoutes: this.store.listRecentRoutes(12),
        storage: this.store.getStorageSummary(),
        lastSavedAt: this.lastSavedAt,
        restartRequired: restartReasons.length > 0,
        restartReasons,
        bridge: this.getBridgeState(restartReasons),
        codexAuth: this.getCodexAuthState(runtimeForm),
      },
    };
  }

  saveSettings(payload: unknown): AdminSnapshot {
    const normalized = normalizeSettings(payload);
    const envText = buildEnvText(this.config, normalized);
    const projectsText = buildProjectsText(normalized);

    fs.mkdirSync(path.dirname(this.config.files.envPath), { recursive: true });
    fs.mkdirSync(path.dirname(this.config.files.projectsConfigPath), { recursive: true });
    fs.writeFileSync(this.config.files.envPath, envText, "utf8");
    fs.writeFileSync(this.config.files.projectsConfigPath, projectsText, "utf8");

    this.savedForm = normalized;
    this.lastSavedAt = nowIso();
    this.cachedCodexAuth = undefined;
    this.applyHotConfig(normalized);

    this.logger.info(
      {
        envPath: this.config.files.envPath,
        projectsConfigPath: this.config.files.projectsConfigPath,
        feishuEnabled: normalized.channels.feishu.enabled,
        wechatEnabled: normalized.channels.wechat.enabled,
        defaultProvider: normalized.providers.defaultProvider,
        projects: normalized.projects.list.map((project) => project.key),
      },
      "Admin settings saved",
    );

    return this.getSnapshot();
  }

  deleteStoredData(payload: unknown): AdminSnapshot {
    const normalized = deletePayloadSchema.parse(payload) as AdminDeletePayload;

    switch (normalized.scope) {
      case "all-history":
        this.store.purgeAllHistory();
        break;
      case "attachments":
        this.store.purgeAttachments();
        break;
      case "conversation":
        this.store.purgeConversation(normalized.conversationId);
        break;
    }

    return this.getSnapshot();
  }

  getHealthPayload(): Record<string, unknown> {
    const snapshot = this.getSnapshot();
    return {
      projects: snapshot.runtime.loadedProjectKeys,
      defaultProject: snapshot.runtime.defaultProjectKey,
      restartRequired: snapshot.runtime.restartRequired,
      bridge: snapshot.runtime.bridge,
      codexAuth: snapshot.runtime.codexAuth,
      storage: snapshot.runtime.storage,
    };
  }

  async startWechatLogin(): Promise<AdminWechatLoginStart> {
    const payload = await this.fetchWechatLoginJson(
      `${defaultWechatBaseUrl}/ilink/bot/get_bot_qrcode?bot_type=${wechatBotType}`,
    );

    const qrcode = String(payload.qrcode ?? "").trim();
    const qrContent = String(payload.qrcode_img_content ?? payload.qrcode ?? "").trim();
    if (!qrcode || !qrContent) {
      throw new Error("微信登录二维码返回为空，请稍后重试。");
    }

    const qrDataUrl = await QRCode.toDataURL(qrContent, {
      errorCorrectionLevel: "M",
      margin: 1,
      scale: 8,
      color: {
        dark: "#1f2328",
        light: "#fff9f1",
      },
    });

    return {
      qrcode,
      qrContent,
      qrDataUrl,
      baseUrl: defaultWechatBaseUrl,
      cdnBaseUrl: defaultWechatCdnBaseUrl,
    };
  }

  async getWechatLoginStatus(qrcode: string): Promise<AdminWechatLoginStatus> {
    const value = qrcode.trim();
    if (!value) {
      throw new Error("缺少二维码标识，无法查询微信登录状态。");
    }

    let payload: Record<string, unknown>;
    try {
      payload = await this.fetchWechatLoginJson(
        `${defaultWechatBaseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(value)}`,
      );
    } catch (error) {
      if (isWechatLoginTimeout(error)) {
        return {
          qrcode: value,
          status: "wait",
          scanned: false,
          confirmed: false,
          expired: false,
        };
      }

      throw error;
    }

    const status = String(payload.status ?? "wait").trim() || "wait";
    const scanned = status === "scaned" || status === "scanned";
    const confirmed = status === "confirmed";

    return {
      qrcode: value,
      status,
      scanned,
      confirmed,
      expired: status === "expired",
      credentials: confirmed
        ? {
            botToken: String(payload.bot_token ?? "").trim(),
            baseUrl: String(payload.baseurl ?? "").trim() || defaultWechatBaseUrl,
            cdnBaseUrl: defaultWechatCdnBaseUrl,
            ilinkBotId: String(payload.ilink_bot_id ?? "").trim() || undefined,
            ilinkUserId: String(payload.ilink_user_id ?? "").trim() || undefined,
          }
        : undefined,
    };
  }

  private readCodexStatusOutput(): string {
    if (process.platform === "win32") {
      const command = this.codexStatusCommand.toLowerCase().endsWith(".cmd")
        ? `& "${this.codexStatusCommand}" login status 2>&1 | Out-String`
        : `${this.codexStatusCommand} login status 2>&1 | Out-String`;

      try {
        return execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-Command", command], {
          cwd: this.config.rootDir,
          encoding: "utf8",
          timeout: 3000,
          windowsHide: true,
        }).trim();
      } catch (error) {
        const output = String((error as { stdout?: string }).stdout ?? "").trim();
        if (output) {
          return output;
        }
        throw error;
      }
    }

    return execFileSync(this.codexStatusCommand, ["login", "status"], {
      cwd: this.config.rootDir,
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
    }).trim();
  }

  private async fetchWechatLoginJson(url: string): Promise<Record<string, unknown>> {
    const response = await fetch(url, {
      headers: {
        "iLink-App-ClientVersion": "1",
      },
      signal: AbortSignal.timeout(wechatLoginLongPollTimeoutMs),
    });

    if (!response.ok) {
      throw new Error(`微信登录接口请求失败：HTTP ${response.status}`);
    }

    const parsed = (await response.json()) as Record<string, unknown>;
    const ret = Number(parsed.ret ?? parsed.errcode ?? 0);
    if (Number.isFinite(ret) && ret !== 0) {
      throw new Error(String(parsed.errmsg ?? parsed.msg ?? `微信登录接口返回 ret=${ret}`));
    }

    return parsed;
  }

  private getCodexAuthState(form: AdminSettingsPayload): AdminCodexAuthState {
    if (form.providers.codex.apiKey) {
      return {
        source: "api-key",
        loggedIn: true,
        statusText: "使用 API Key",
        detail: "当前已填写 Codex API Key，运行时会优先使用它。",
        checkedAt: nowIso(),
      };
    }

    const cached = this.cachedCodexAuth;
    if (cached && Date.now() - cached.at < authCacheMs) {
      return cached.state;
    }

    try {
      const output = this.readCodexStatusOutput();
      let state: AdminCodexAuthState;

      if (/logged in using chatgpt/i.test(output)) {
        state = {
          source: "local-login",
          loggedIn: true,
          statusText: "本机已登录 ChatGPT",
          detail: "桥接服务会复用这台机器上的 Codex / ChatGPT 本地登录态。",
          checkedAt: nowIso(),
        };
      } else if (/not logged in|logged out/i.test(output)) {
        state = {
          source: "unavailable",
          loggedIn: false,
          statusText: "本机未登录 Codex",
          detail: "请先运行 codex login，或者在控制台填写 API Key。",
          checkedAt: nowIso(),
        };
      } else {
        state = {
          source: "local-login",
          loggedIn: true,
          statusText: output || "已检测到本机登录态",
          detail: "桥接服务检测到了本机 Codex 登录状态，会在 API Key 留空时复用它。",
          checkedAt: nowIso(),
        };
      }

      this.cachedCodexAuth = { at: Date.now(), state };
      return state;
    } catch (error) {
      this.logger.warn({ error }, "Unable to read local Codex login status");
      const state: AdminCodexAuthState = {
        source: "unavailable",
        loggedIn: false,
        statusText: "无法读取本机登录态",
        detail: "读取 codex login status 失败。确认本机 Codex CLI 可用，或者改为填写 API Key。",
        checkedAt: nowIso(),
      };
      this.cachedCodexAuth = { at: Date.now(), state };
      return state;
    }
  }

  private applyHotConfig(form: AdminSettingsPayload): void {
    this.config.service.logLevel = form.service.logLevel;
    this.config.service.maxMessageChars = form.service.maxMessageChars;
    this.config.service.deleteAudioAfterTranscription = form.service.deleteAudioAfterTranscription;
    this.config.service.retainDownloadedMediaHours = form.service.retainDownloadedMediaHours;
    this.config.service.retainProcessedEventDays = form.service.retainProcessedEventDays;
    this.logger.level = form.service.logLevel;

    this.config.channels.feishu.botOpenId = form.channels.feishu.botOpenId || undefined;
    this.config.channels.feishu.groupRequireMention = form.channels.feishu.groupRequireMention;
    this.config.channels.feishu.allowedChatIds = parseCsv(form.channels.feishu.allowedChatIds);
    this.config.channels.feishu.allowedOpenIds = parseCsv(form.channels.feishu.allowedOpenIds);
    this.config.channels.feishu.replyInThread = form.channels.feishu.replyInThread;
    this.config.channels.feishu.ackTemplate = form.channels.feishu.ackTemplate;
    this.config.channels.feishu.progressTemplate = form.channels.feishu.progressTemplate;
    this.config.channels.feishu.progressIntervalSeconds = form.channels.feishu.progressIntervalSeconds;
    this.config.channels.feishu.voiceInputEnabled = form.channels.feishu.voiceInputEnabled;
    this.config.channels.feishu.voiceTranscriptionCommand = form.channels.feishu.voiceTranscriptionCommand || undefined;
    this.config.channels.feishu.attachmentsEnabled = form.channels.feishu.attachmentsEnabled;

    this.config.channels.wechat.allowedUserIds = parseCsv(form.channels.wechat.allowedUserIds);
    this.config.channels.wechat.ackTemplate = form.channels.wechat.ackTemplate;
    this.config.channels.wechat.progressTemplate = form.channels.wechat.progressTemplate;
    this.config.channels.wechat.progressIntervalSeconds = form.channels.wechat.progressIntervalSeconds;
    this.config.channels.wechat.attachmentsEnabled = form.channels.wechat.attachmentsEnabled;
    this.config.channels.wechat.voiceInputEnabled = form.channels.wechat.voiceInputEnabled;
    this.config.channels.wechat.replyMediaEnabled = form.channels.wechat.replyMediaEnabled;

    this.config.providers.defaultProvider = form.providers.defaultProvider;
    this.config.providers.codex.apiKey = form.providers.codex.apiKey || undefined;
    this.config.providers.codex.baseUrl = form.providers.codex.baseUrl || undefined;
    this.config.providers.codex.model = form.providers.codex.model || undefined;
    this.config.providers.codex.sandboxMode = form.providers.codex.sandboxMode;
    this.config.providers.codex.approvalPolicy = form.providers.codex.approvalPolicy;
    this.config.providers.codex.reasoningEffort = form.providers.codex.reasoningEffort;
    this.config.providers.codex.webSearchMode = form.providers.codex.webSearchMode;
    this.config.providers.codex.networkAccessEnabled = form.providers.codex.networkAccessEnabled;
    this.config.providers.codex.resumeMissingThreadMode = form.providers.codex.resumeMissingThreadMode;

    this.config.providers.claude.enabled = form.providers.claude.enabled;
    this.config.providers.claude.command = form.providers.claude.command;
    this.config.providers.claude.model = form.providers.claude.model || undefined;
    this.config.providers.claude.effort = form.providers.claude.effort;
    this.config.providers.claude.permissionMode = form.providers.claude.permissionMode;
    this.config.providers.claude.maxTurns = form.providers.claude.maxTurns;
    this.config.providers.claude.appendSystemPrompt = form.providers.claude.appendSystemPrompt || undefined;

    this.config.projects.defaultProjectKey = form.projects.defaultProjectKey;
    this.config.projects.list = form.projects.list.map((project) => ({
      key: project.key,
      label: project.label,
      path: project.path,
      sandboxMode: project.sandboxMode || undefined,
      skipGitRepoCheck: project.skipGitRepoCheck,
      additionalDirectories: [...project.additionalDirectories],
    }));
    this.config.projects.byKey = new Map(this.config.projects.list.map((project) => [project.key, project]));
  }

  private getRestartReasons(savedForm: AdminSettingsPayload, runtimeForm: AdminSettingsPayload): string[] {
    const reasons: string[] = [];

    if (savedForm.service.port !== runtimeForm.service.port) {
      reasons.push(`端口从 ${runtimeForm.service.port} 改成了 ${savedForm.service.port}`);
    }
    if (savedForm.service.dataDir !== runtimeForm.service.dataDir) {
      reasons.push(`数据目录从 ${runtimeForm.service.dataDir} 改成了 ${savedForm.service.dataDir}`);
    }
    if (savedForm.service.maxConcurrentTasks !== runtimeForm.service.maxConcurrentTasks) {
      reasons.push(`并发任务上限从 ${runtimeForm.service.maxConcurrentTasks} 改成了 ${savedForm.service.maxConcurrentTasks}`);
    }

    if (savedForm.channels.feishu.enabled !== runtimeForm.channels.feishu.enabled) {
      reasons.push("飞书渠道启停状态已变更");
    }
    if (savedForm.channels.feishu.mode !== runtimeForm.channels.feishu.mode) {
      reasons.push(`飞书接入模式从 ${runtimeForm.channels.feishu.mode} 改成了 ${savedForm.channels.feishu.mode}`);
    }
    if (savedForm.channels.feishu.appId !== runtimeForm.channels.feishu.appId) {
      reasons.push("飞书 App ID 已更新");
    }
    if (savedForm.channels.feishu.appSecret !== runtimeForm.channels.feishu.appSecret) {
      reasons.push("飞书 App Secret 已更新");
    }
    if (savedForm.channels.feishu.verificationToken !== runtimeForm.channels.feishu.verificationToken) {
      reasons.push("飞书 Verification Token 已更新");
    }
    if (savedForm.channels.feishu.encryptKey !== runtimeForm.channels.feishu.encryptKey) {
      reasons.push("飞书 Encrypt Key 已更新");
    }

    if (savedForm.channels.wechat.enabled !== runtimeForm.channels.wechat.enabled) {
      reasons.push("微信渠道启停状态已变更");
    }
    if (savedForm.channels.wechat.botToken !== runtimeForm.channels.wechat.botToken) {
      reasons.push("微信 Bot Token 已更新");
    }
    if (savedForm.channels.wechat.baseUrl !== runtimeForm.channels.wechat.baseUrl) {
      reasons.push("微信 Base URL 已更新");
    }
    if (savedForm.channels.wechat.cdnBaseUrl !== runtimeForm.channels.wechat.cdnBaseUrl) {
      reasons.push("微信 CDN Base URL 已更新");
    }
    if (savedForm.channels.wechat.wechatUin !== runtimeForm.channels.wechat.wechatUin) {
      reasons.push("微信 UIN 已更新");
    }

    return reasons;
  }

  private getBridgeState(restartReasons: string[]): AdminBridgeState {
    const channels = this.runtimeChannels.length > 0
      ? this.runtimeChannels
      : [
          {
            id: "feishu" as const,
            enabled: this.config.channels.feishu.enabled,
            ready: false,
            message: "尚未启动。",
          },
          {
            id: "wechat" as const,
            enabled: this.config.channels.wechat.enabled,
            ready: false,
            message: "尚未启动。",
          },
        ];

    const enabledChannels = channels.filter((channel) => channel.enabled);
    const readyChannels = enabledChannels.filter((channel) => channel.ready);

    if (restartReasons.length > 0) {
      return {
        phase: "restart-required",
        canAcceptMessages: readyChannels.length > 0,
        message: readyChannels.length > 0
          ? "新配置已经保存，但当前进程还在使用旧连接参数；重启后才会切到新配置。"
          : "新配置已经保存，但当前进程还没带着它启动起来；请先重启服务。",
        channels,
      };
    }

    if (readyChannels.length > 0) {
      return {
        phase: "ready",
        canAcceptMessages: true,
        message: `当前可用渠道：${readyChannels.map((item) => item.id).join("、")}`,
        channels,
      };
    }

    if (enabledChannels.length === 0) {
      return {
        phase: "setup-required",
        canAcceptMessages: false,
        message: "至少启用一个渠道后，机器人才能开始接收消息。",
        channels,
      };
    }

    return {
      phase: "setup-required",
      canAcceptMessages: false,
      message: "已启用渠道，但还缺少必要配置。请先补齐渠道参数并重启。",
      channels,
    };
  }
}
