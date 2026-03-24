import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import dotenv from "dotenv";
import { z } from "zod";

import type { ApprovalMode, ModelReasoningEffort, SandboxMode, WebSearchMode } from "@openai/codex-sdk";

import type { LoadedConfig, LoadedProject, ProviderId } from "./types.js";
import { parseBoolean, parseCsv } from "./utils.js";

// Always let the on-disk .env win over inherited process env so restarts
// pick up the latest saved admin settings instead of stale parent values.
dotenv.config({ override: true });

function decodeRepeatedJsonEscapes(value: string | undefined): string | undefined {
  if (!value || !value.includes("\\\\")) {
    return value;
  }

  let current = value;
  for (let index = 0; index < 8; index += 1) {
    if (!current.includes("\\\\")) {
      break;
    }

    try {
      const decoded = JSON.parse(`"${current.replaceAll('"', '\\"').replaceAll("\r", "\\r").replaceAll("\n", "\\n")}"`);
      if (typeof decoded !== "string" || decoded === current) {
        break;
      }
      current = decoded;
    } catch {
      break;
    }
  }

  return current;
}

const sandboxValues = ["read-only", "workspace-write", "danger-full-access"] satisfies readonly SandboxMode[];
const approvalValues = ["never", "on-request", "on-failure", "untrusted"] satisfies readonly ApprovalMode[];
const reasoningValues = ["minimal", "low", "medium", "high", "xhigh"] satisfies readonly ModelReasoningEffort[];
const webSearchValues = ["disabled", "cached", "live"] satisfies readonly WebSearchMode[];
const providerValues = ["codex", "claude"] satisfies readonly ProviderId[];

const envSchema = z.object({
  NODE_ENV: z.string().default("production"),
  PORT: z.coerce.number().int().positive().default(38200),
  LOG_LEVEL: z.string().default("info"),
  PROJECTS_CONFIG_PATH: z.string().default("./config/projects.json"),
  DATA_DIR: z.string().default("./data"),
  MAX_CONCURRENT_TASKS: z.coerce.number().int().positive().default(2),
  MAX_MESSAGE_CHARS: z.coerce.number().int().positive().default(3500),
  DELETE_AUDIO_AFTER_TRANSCRIPTION: z.string().optional(),
  RETAIN_DOWNLOADED_MEDIA_HOURS: z.coerce.number().int().nonnegative().default(24),
  RETAIN_PROCESSED_EVENT_DAYS: z.coerce.number().int().nonnegative().default(7),

  FEISHU_ENABLED: z.string().optional(),
  FEISHU_MODE: z.enum(["ws", "webhook"]).default("ws"),
  FEISHU_APP_ID: z.string().default(""),
  FEISHU_APP_SECRET: z.string().default(""),
  FEISHU_VERIFICATION_TOKEN: z.string().optional(),
  FEISHU_ENCRYPT_KEY: z.string().optional(),
  FEISHU_BOT_OPEN_ID: z.string().optional(),
  FEISHU_GROUP_REQUIRE_MENTION: z.string().optional(),
  FEISHU_ALLOWED_CHAT_IDS: z.string().optional(),
  FEISHU_ALLOWED_OPEN_IDS: z.string().optional(),
  FEISHU_REPLY_IN_THREAD: z.string().optional(),
  FEISHU_ACK_TEMPLATE: z.string().default("已收到，正在项目 {project} 中处理。"),
  FEISHU_PROGRESS_TEMPLATE: z.string().default("还在处理中：{task}"),
  FEISHU_PROGRESS_INTERVAL_SECONDS: z.coerce.number().int().positive().default(45),
  FEISHU_VOICE_INPUT_ENABLED: z.string().optional(),
  FEISHU_VOICE_TRANSCRIPTION_COMMAND: z.string().optional(),
  FEISHU_ATTACHMENTS_ENABLED: z.string().optional(),

  WECHAT_ENABLED: z.string().optional(),
  WECHAT_BOT_TOKEN: z.string().default(""),
  WECHAT_BASE_URL: z.string().default(""),
  WECHAT_CDN_BASE_URL: z.string().optional(),
  WECHAT_UIN: z.string().optional(),
  WECHAT_ALLOWED_USER_IDS: z.string().optional(),
  WECHAT_ACK_TEMPLATE: z.string().default("已收到，正在项目 {project} 中处理。"),
  WECHAT_PROGRESS_TEMPLATE: z.string().default("还在处理中：{task}"),
  WECHAT_ATTACHMENTS_ENABLED: z.string().optional(),
  WECHAT_VOICE_INPUT_ENABLED: z.string().optional(),
  WECHAT_REPLY_MEDIA_ENABLED: z.string().optional(),
  WECHAT_PROGRESS_INTERVAL_SECONDS: z.coerce.number().int().nonnegative().default(45),

  DEFAULT_PROVIDER: z.enum(providerValues).default("codex"),

  CODEX_API_KEY: z.string().optional(),
  CODEX_BASE_URL: z.string().optional(),
  CODEX_MODEL: z.string().optional(),
  CODEX_SANDBOX_MODE: z.enum(sandboxValues).default("workspace-write"),
  CODEX_APPROVAL_POLICY: z.enum(approvalValues).default("never"),
  CODEX_REASONING_EFFORT: z.enum(reasoningValues).default("medium"),
  CODEX_WEB_SEARCH_MODE: z.enum(webSearchValues).default("disabled"),
  CODEX_NETWORK_ACCESS_ENABLED: z.string().optional(),
  CODEX_RESUME_MISSING_THREAD_MODE: z.enum(["restart", "fail"]).default("restart"),

  CLAUDE_ENABLED: z.string().optional(),
  CLAUDE_COMMAND: z.string().default("claude"),
  CLAUDE_MODEL: z.string().optional(),
  CLAUDE_EFFORT: z.enum(["low", "medium", "high", "max"]).default("high"),
  CLAUDE_PERMISSION_MODE: z.enum(["default", "bypassPermissions", "plan"]).default("bypassPermissions"),
  CLAUDE_MAX_TURNS: z.coerce.number().int().positive().default(30),
  CLAUDE_APPEND_SYSTEM_PROMPT: z.string().optional(),
});

const projectsSchema = z.object({
  defaultProject: z.string().optional(),
  projects: z
    .array(
      z.object({
        key: z.string().min(1),
        label: z.string().min(1),
        path: z.string().min(1),
        sandboxMode: z.enum(sandboxValues).optional(),
        skipGitRepoCheck: z.boolean().default(false),
        additionalDirectories: z.array(z.string()).default([]),
      }),
    )
    .min(1),
});

function resolveFromRoot(rootDir: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(rootDir, value);
}

function loadProjects(rootDir: string, projectsConfigPath: string): LoadedConfig["projects"] {
  if (!existsSync(projectsConfigPath)) {
    throw new Error(`Projects config not found: ${projectsConfigPath}`);
  }

  const parsedProjects = projectsSchema.parse(JSON.parse(readFileSync(projectsConfigPath, "utf8")));
  const list: LoadedProject[] = parsedProjects.projects.map((project) => ({
    key: project.key,
    label: project.label,
    path: project.path,
    sandboxMode: project.sandboxMode as SandboxMode | undefined,
    skipGitRepoCheck: project.skipGitRepoCheck,
    additionalDirectories: project.additionalDirectories,
  }));

  const byKey = new Map(list.map((project) => [project.key, project]));
  if (byKey.size !== list.length) {
    throw new Error("Duplicate project keys found in projects config.");
  }

  if (parsedProjects.defaultProject && !byKey.has(parsedProjects.defaultProject)) {
    throw new Error(`Default project "${parsedProjects.defaultProject}" is not defined in projects config.`);
  }

  return {
    defaultProjectKey: parsedProjects.defaultProject,
    list,
    byKey,
  };
}

export function loadConfig(rootDir = process.cwd(), envSource: Record<string, string | undefined> = process.env): LoadedConfig {
  const env = envSchema.parse(envSource);
  const envPath = resolveFromRoot(rootDir, ".env");
  const projectsConfigPath = resolveFromRoot(rootDir, env.PROJECTS_CONFIG_PATH);
  const dataDir = resolveFromRoot(rootDir, env.DATA_DIR);

  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true });
  }

  return {
    rootDir,
    files: {
      envPath,
      projectsConfigPath,
    },
    service: {
      port: env.PORT,
      logLevel: env.LOG_LEVEL,
      dataDir,
      dbPath: path.join(dataDir, "app.db"),
      maxConcurrentTasks: env.MAX_CONCURRENT_TASKS,
      maxMessageChars: env.MAX_MESSAGE_CHARS,
      deleteAudioAfterTranscription: parseBoolean(env.DELETE_AUDIO_AFTER_TRANSCRIPTION, true),
      retainDownloadedMediaHours: env.RETAIN_DOWNLOADED_MEDIA_HOURS,
      retainProcessedEventDays: env.RETAIN_PROCESSED_EVENT_DAYS,
    },
    channels: {
      feishu: {
        enabled: parseBoolean(env.FEISHU_ENABLED, true),
        mode: env.FEISHU_MODE,
        appId: env.FEISHU_APP_ID,
        appSecret: env.FEISHU_APP_SECRET,
        verificationToken: env.FEISHU_VERIFICATION_TOKEN || undefined,
        encryptKey: env.FEISHU_ENCRYPT_KEY || undefined,
        botOpenId: env.FEISHU_BOT_OPEN_ID || undefined,
        groupRequireMention: parseBoolean(env.FEISHU_GROUP_REQUIRE_MENTION, true),
        allowedChatIds: parseCsv(env.FEISHU_ALLOWED_CHAT_IDS),
        allowedOpenIds: parseCsv(env.FEISHU_ALLOWED_OPEN_IDS),
        replyInThread: parseBoolean(env.FEISHU_REPLY_IN_THREAD, false),
        ackTemplate: env.FEISHU_ACK_TEMPLATE,
        progressTemplate: env.FEISHU_PROGRESS_TEMPLATE,
        progressIntervalSeconds: env.FEISHU_PROGRESS_INTERVAL_SECONDS,
        voiceInputEnabled: parseBoolean(env.FEISHU_VOICE_INPUT_ENABLED, false),
        voiceTranscriptionCommand: decodeRepeatedJsonEscapes(env.FEISHU_VOICE_TRANSCRIPTION_COMMAND) || undefined,
        attachmentsEnabled: parseBoolean(env.FEISHU_ATTACHMENTS_ENABLED, false),
      },
      wechat: {
        enabled: parseBoolean(env.WECHAT_ENABLED, false),
        botToken: env.WECHAT_BOT_TOKEN,
        baseUrl: env.WECHAT_BASE_URL,
        cdnBaseUrl: env.WECHAT_CDN_BASE_URL || undefined,
        wechatUin: env.WECHAT_UIN || undefined,
        allowedUserIds: parseCsv(env.WECHAT_ALLOWED_USER_IDS),
        ackTemplate: env.WECHAT_ACK_TEMPLATE,
        progressTemplate: env.WECHAT_PROGRESS_TEMPLATE,
        progressIntervalSeconds: env.WECHAT_PROGRESS_INTERVAL_SECONDS,
        attachmentsEnabled: parseBoolean(env.WECHAT_ATTACHMENTS_ENABLED, true),
        voiceInputEnabled: parseBoolean(env.WECHAT_VOICE_INPUT_ENABLED, true),
        replyMediaEnabled: parseBoolean(env.WECHAT_REPLY_MEDIA_ENABLED, true),
      },
    },
    providers: {
      defaultProvider: env.DEFAULT_PROVIDER,
      codex: {
        apiKey: env.CODEX_API_KEY || undefined,
        baseUrl: env.CODEX_BASE_URL || undefined,
        model: env.CODEX_MODEL || undefined,
        sandboxMode: env.CODEX_SANDBOX_MODE,
        approvalPolicy: env.CODEX_APPROVAL_POLICY,
        reasoningEffort: env.CODEX_REASONING_EFFORT,
        webSearchMode: env.CODEX_WEB_SEARCH_MODE,
        networkAccessEnabled: parseBoolean(env.CODEX_NETWORK_ACCESS_ENABLED, true),
        resumeMissingThreadMode: env.CODEX_RESUME_MISSING_THREAD_MODE,
      },
      claude: {
        enabled: parseBoolean(env.CLAUDE_ENABLED, true),
        command: env.CLAUDE_COMMAND,
        model: env.CLAUDE_MODEL || undefined,
        effort: env.CLAUDE_EFFORT,
        permissionMode: env.CLAUDE_PERMISSION_MODE,
        maxTurns: env.CLAUDE_MAX_TURNS,
        appendSystemPrompt: env.CLAUDE_APPEND_SYSTEM_PROMPT || undefined,
      },
    },
    projects: loadProjects(rootDir, projectsConfigPath),
  };
}
