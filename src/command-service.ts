import path from "node:path";

import type { Command, LoadedConfig, ProviderId, StoredTask, TaskSummary } from "./types.js";
import type { StateStore } from "./state-store.js";

function isProviderId(value: string): value is ProviderId {
  return value === "codex" || value === "claude";
}

function formatTaskSummary(summary?: TaskSummary): string {
  if (!summary) {
    return "还没有任务记录。";
  }

  const lines = [`最近任务：${summary.id}`, `状态：${summary.status}`];

  if (summary.title) {
    lines.push(`会话：${summary.title}`);
  }
  if (summary.projectKey) {
    lines.push(`项目：${summary.projectKey}`);
  }
  if (summary.providerKey) {
    lines.push(`Provider：${summary.providerKey}`);
  }
  if (summary.inputSource) {
    lines.push(`输入类型：${summary.inputSource}`);
  }
  if (summary.resultExcerpt) {
    lines.push(`摘要：${summary.resultExcerpt}`);
  }
  if (summary.errorMessage) {
    lines.push(`错误：${summary.errorMessage}`);
  }

  return lines.join("\n");
}

export class CommandService {
  constructor(
    private readonly config: LoadedConfig,
    private readonly store: StateStore,
  ) {}

  parse(text: string): Command | null {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/")) {
      return null;
    }

    const [rawName = "", ...rest] = trimmed.split(/\s+/);
    const name = rawName.toLowerCase();
    const arg = rest.join(" ").trim();

    switch (name) {
      case "/help":
        return { type: "help" };
      case "/projects":
        return { type: "projects" };
      case "/providers":
        return { type: "providers" };
      case "/use":
      case "/project":
        return arg ? { type: "use", projectKey: arg } : { type: "unknown", raw: trimmed };
      case "/provider":
        return arg && isProviderId(arg) ? { type: "provider", providerKey: arg } : { type: "unknown", raw: trimmed };
      case "/where":
        return { type: "where" };
      case "/new":
        return { type: "new", title: arg || undefined };
      case "/list":
        return { type: "list" };
      case "/current":
        return { type: "current" };
      case "/switch":
        return arg ? { type: "switch", target: arg } : { type: "unknown", raw: trimmed };
      case "/delete":
        return arg ? { type: "delete", target: arg } : { type: "unknown", raw: trimmed };
      case "/clear":
        return { type: "clear" };
      case "/status":
        return { type: "status" };
      case "/ping":
        return { type: "ping" };
      default:
        return { type: "unknown", raw: trimmed };
    }
  }

  buildHelp(): string {
    return [
      "可用命令：",
      "/projects 查看项目列表",
      "/providers 查看可用 Provider",
      "/use <project> 切换当前会话项目",
      "/provider <codex|claude> 切换当前会话 Provider",
      "/where 查看当前会话的项目、Provider 和路径",
      "/new [标题] 新建会话",
      "/list 查看当前聊天下的会话列表",
      "/current 查看当前会话",
      "/switch <编号|名称> 切换会话",
      "/delete <编号|名称> 删除会话和它的历史",
      "/clear 清空当前会话的上下文绑定",
      "/status 查看最近任务状态",
      "/ping 查看机器人是否在线",
      "/help 查看帮助",
    ].join("\n");
  }

  handle(task: StoredTask): string | undefined {
    const command = this.parse(task.userText);
    if (!command) {
      return undefined;
    }

    const route = this.store.getRoute(task.chatKey);
    const conversation = this.store.getCurrentConversation(task.chatKey);

    switch (command.type) {
      case "help":
        return this.buildHelp();
      case "projects":
        return this.config.projects.list
          .map((project) => {
            const marker = conversation?.projectKey === project.key ? " [当前]" : "";
            return `- ${project.key}: ${project.label}${marker}`;
          })
          .join("\n");
      case "providers":
        return [
          `- codex${conversation?.providerKey === "codex" ? " [当前]" : ""}`,
          `- claude${conversation?.providerKey === "claude" ? " [当前]" : ""}`,
        ].join("\n");
      case "use": {
        const project = this.config.projects.byKey.get(command.projectKey);
        if (!project) {
          return `项目不存在：${command.projectKey}\n\n${this.buildHelp()}`;
        }

        if (!conversation) {
          return "当前聊天还没有可切换的会话，请先发送 /new。";
        }

        this.store.setConversationProject(conversation.id, project.key);
        this.store.setTaskRoute(task.id, project.key, conversation.providerKey);
        return `已切换到项目 ${project.key}\n路径：${path.normalize(project.path)}`;
      }
      case "provider": {
        if (!conversation) {
          return "当前聊天还没有可切换的会话，请先发送 /new。";
        }

        this.store.setConversationProvider(conversation.id, command.providerKey);
        this.store.setTaskRoute(task.id, conversation.projectKey, command.providerKey);
        return `已切换到 Provider：${command.providerKey}`;
      }
      case "where": {
        if (!conversation) {
          return "当前聊天还没有会话，请先发送 /new。";
        }

        const projectKey = conversation.projectKey ?? this.config.projects.defaultProjectKey;
        const project = projectKey ? this.config.projects.byKey.get(projectKey) : undefined;
        const sessionId = project
          ? this.store.getProviderSessionId(conversation.id, project.key, conversation.providerKey)
          : undefined;

        return [
          `渠道：${task.channel}`,
          `当前会话：${conversation.title}`,
          `Provider：${conversation.providerKey}`,
          `项目：${project?.key ?? "未选择"}`,
          `显示名称：${project?.label ?? "-"}`,
          `路径：${project ? path.normalize(project.path) : "-"}`,
          `上下文绑定：${sessionId ?? "尚未创建"}`,
          `聊天键：${route?.chatKey ?? task.chatKey}`,
        ].join("\n");
      }
      case "new": {
        const created = this.store.createConversation(
          {
            chatKey: task.chatKey,
            channel: task.channel,
            chatId: task.chatId,
            chatType: task.chatType,
          },
          command.title,
          conversation?.projectKey ?? this.config.projects.defaultProjectKey,
          conversation?.providerKey ?? this.config.providers.defaultProvider,
        );

        this.store.setTaskRoute(task.id, created.projectKey, created.providerKey);
        return [
          `已新建会话：${created.title}`,
          `Provider：${created.providerKey}`,
          `项目：${created.projectKey ?? "未选择"}`,
        ].join("\n");
      }
      case "list": {
        const conversations = this.store.listConversations(task.chatKey);
        if (conversations.length === 0) {
          return "当前聊天还没有会话。";
        }

        const currentId = route?.currentConversationId;
        return conversations
          .map((item, index) => {
            const marker = item.id === currentId ? " [当前]" : "";
            return `${index + 1}. ${item.title} | ${item.providerKey} | ${item.projectKey ?? "未选项目"}${marker}`;
          })
          .join("\n");
      }
      case "current":
        if (!conversation) {
          return "当前聊天还没有会话。";
        }
        return [
          `当前会话：${conversation.title}`,
          `Provider：${conversation.providerKey}`,
          `项目：${conversation.projectKey ?? "未选择"}`,
          `更新时间：${conversation.updatedAt}`,
        ].join("\n");
      case "switch": {
        const switched = this.store.switchConversation(task.chatKey, command.target);
        if (!switched) {
          return `找不到会话：${command.target}`;
        }
        this.store.setTaskRoute(task.id, switched.projectKey, switched.providerKey);
        return [
          `已切换到会话：${switched.title}`,
          `Provider：${switched.providerKey}`,
          `项目：${switched.projectKey ?? "未选择"}`,
        ].join("\n");
      }
      case "delete": {
        const removed = this.store.deleteConversation(task.chatKey, command.target);
        if (!removed) {
          return `找不到会话：${command.target}`;
        }
        return `已删除会话：${removed.title}`;
      }
      case "clear":
        if (!conversation) {
          return "当前聊天还没有会话。";
        }
        this.store.clearCurrentConversationSessions(task.chatKey);
        return `已清空会话 ${conversation.title} 的上下文绑定。下一条消息会重新开始。`;
      case "status":
        return formatTaskSummary(this.store.getLatestTaskSummary(task.chatKey));
      case "ping":
        return "在线，可以开始处理项目任务。";
      case "unknown":
        return `无法识别命令：${command.raw}\n\n${this.buildHelp()}`;
      default:
        return undefined;
    }
  }
}
