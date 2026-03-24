import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

test("loadConfig prefers .env values over inherited blank environment variables", async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wechat2codex-config-"));
  const configDir = path.join(tempRoot, "config");
  fs.mkdirSync(configDir, { recursive: true });

  fs.writeFileSync(
    path.join(tempRoot, ".env"),
    [
      "PORT=38200",
      "LOG_LEVEL=info",
      "PROJECTS_CONFIG_PATH=config/projects.json",
      "DATA_DIR=data",
      "WECHAT_ENABLED=true",
      "WECHAT_BOT_TOKEN=test-bot-token",
      "WECHAT_BASE_URL=https://ilinkai.weixin.qq.com",
      "WECHAT_CDN_BASE_URL=https://novac2c.cdn.weixin.qq.com/c2c",
      "WECHAT_UIN=abc123",
      "",
    ].join("\n"),
    "utf8",
  );

  fs.writeFileSync(
    path.join(configDir, "projects.json"),
    JSON.stringify(
      {
        defaultProject: "learn",
        projects: [
          {
            key: "learn",
            label: "Learn",
            path: "C:/Users/Administrator/Desktop/Learn",
            skipGitRepoCheck: true,
            additionalDirectories: [],
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );

  const originalCwd = process.cwd();
  const originalWechatBaseUrl = process.env.WECHAT_BASE_URL;
  const originalWechatBotToken = process.env.WECHAT_BOT_TOKEN;
  const originalWechatCdnBaseUrl = process.env.WECHAT_CDN_BASE_URL;
  const originalWechatUin = process.env.WECHAT_UIN;

  process.chdir(tempRoot);
  process.env.WECHAT_BASE_URL = "";
  process.env.WECHAT_BOT_TOKEN = "";
  process.env.WECHAT_CDN_BASE_URL = "";
  process.env.WECHAT_UIN = "";

  try {
    const configModuleUrl = `${pathToFileURL(path.join(projectRoot, "src", "config.ts")).href}?t=${Date.now()}`;
    const { loadConfig } = await import(configModuleUrl);
    const config = loadConfig();

    assert.equal(config.channels.wechat.botToken, "test-bot-token");
    assert.equal(config.channels.wechat.baseUrl, "https://ilinkai.weixin.qq.com");
    assert.equal(config.channels.wechat.cdnBaseUrl, "https://novac2c.cdn.weixin.qq.com/c2c");
    assert.equal(config.channels.wechat.wechatUin, "abc123");
    assert.equal(config.channels.wechat.progressIntervalSeconds, 45);
  } finally {
    process.chdir(originalCwd);

    if (originalWechatBaseUrl === undefined) {
      delete process.env.WECHAT_BASE_URL;
    } else {
      process.env.WECHAT_BASE_URL = originalWechatBaseUrl;
    }

    if (originalWechatBotToken === undefined) {
      delete process.env.WECHAT_BOT_TOKEN;
    } else {
      process.env.WECHAT_BOT_TOKEN = originalWechatBotToken;
    }

    if (originalWechatCdnBaseUrl === undefined) {
      delete process.env.WECHAT_CDN_BASE_URL;
    } else {
      process.env.WECHAT_CDN_BASE_URL = originalWechatCdnBaseUrl;
    }

    if (originalWechatUin === undefined) {
      delete process.env.WECHAT_UIN;
    } else {
      process.env.WECHAT_UIN = originalWechatUin;
    }

    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("loadConfig normalizes over-escaped Windows command values from .env", async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wechat2codex-config-escaped-"));
  const configDir = path.join(tempRoot, "config");
  fs.mkdirSync(configDir, { recursive: true });

  fs.writeFileSync(
    path.join(tempRoot, ".env"),
    [
      "PORT=38200",
      "LOG_LEVEL=info",
      "PROJECTS_CONFIG_PATH=config/projects.json",
      "DATA_DIR=data",
      'FEISHU_VOICE_TRANSCRIPTION_COMMAND="E:\\\\\\\\Wechat2Codex\\\\\\\\scripts\\\\\\\\transcribe_feishu_audio.py {input}"',
      "",
    ].join("\n"),
    "utf8",
  );

  fs.writeFileSync(
    path.join(configDir, "projects.json"),
    JSON.stringify(
      {
        defaultProject: "learn",
        projects: [
          {
            key: "learn",
            label: "Learn",
            path: "C:/Users/Administrator/Desktop/Learn",
            skipGitRepoCheck: true,
            additionalDirectories: [],
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );

  const originalCwd = process.cwd();
  process.chdir(tempRoot);

  try {
    const configModuleUrl = `${pathToFileURL(path.join(projectRoot, "src", "config.ts")).href}?t=${Date.now()}-escaped`;
    const { loadConfig } = await import(configModuleUrl);
    const config = loadConfig();

    assert.equal(
      config.channels.feishu.voiceTranscriptionCommand,
      "E:\\Wechat2Codex\\scripts\\transcribe_feishu_audio.py {input}",
    );
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
