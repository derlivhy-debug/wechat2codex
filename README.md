# Wechat2Codex

![Wechat2Codex cover](docs/assets/cover.jpg)

一个把 `Codex` / `Claude` 接进飞书与微信的本地桥接控制台。

Wechat2Codex 让你可以在手机聊天窗口里继续使用本机 Agent：切项目、切 Provider、延续会话、发送语音和附件，同时通过本地 Web 控制台统一管理服务、渠道、项目和历史数据。

## 核心能力

- 飞书与微信双渠道同时在线，默认会话隔离
- `Codex` / `Claude` 双 Provider，可在聊天内即时切换
- 多项目路由与多会话管理
- 语音转上下文
  - 微信优先使用上游已转写文本
  - 飞书下载音频后执行本地转写命令
- 微信附件入站，支持图片、文件、语音、视频
- 本地管理台可配置渠道、Provider、项目、缓存和开机自启动
- SQLite 持久化任务、会话、路由、Provider 绑定和附件记录

## 适用场景

- 在飞书或微信里继续操作本机代码项目
- 在多个仓库之间快速切换
- 把语音输入直接转成 Agent 可执行上下文
- 让本机 Codex / Claude CLI 真正进入日常协作流程

## 架构概览

```text
Feishu / WeChat
       |
       v
Channel Adapters
       |
       v
Task Orchestrator
       |
       +--> Codex Provider
       |
       +--> Claude Provider
       |
       v
Local Projects / Local CLI / Local Filesystem
```

## 快速开始

### 1. 安装依赖

```powershell
cd /d <your-workspace>\Wechat2Codex
npm install
```

### 2. 准备配置

复制示例配置：

```powershell
copy .env.example .env
copy config\projects.example.json config\projects.json
```

然后按你的环境修改：

- `.env`
- `config/projects.json`

### 3. 启动服务

```powershell
npm run build
npm start
```

或直接双击：

- `start-wechat2codex.cmd`

默认控制台地址：

```text
http://127.0.0.1:38200/
```

## 项目配置示例

`config/projects.json`

```json
{
  "defaultProject": "sample",
  "projects": [
    {
      "key": "sample",
      "label": "Sample Project",
      "path": "C:\\path\\to\\your\\project",
      "sandboxMode": "workspace-write",
      "skipGitRepoCheck": false,
      "additionalDirectories": []
    }
  ]
}
```

## 管理台可以配置什么

- 服务参数：端口、日志级别、并发上限、消息长度
- 飞书参数：`ws/webhook`、App 凭据、白名单、语音转写命令
- 微信参数：`bot token`、`base url`、`cdn base url`、白名单
- Provider 参数：Codex / Claude
- 项目列表、默认项目、项目级沙箱
- 历史记录与附件缓存清理
- 开机自启动

## 聊天命令

- `/projects` 查看项目列表
- `/providers` 查看可用 Provider
- `/use <project>` 切换当前会话项目
- `/provider <codex|claude>` 切换当前会话 Provider
- `/where` 查看当前会话绑定
- `/new [标题]` 新建会话
- `/list` 查看当前聊天中的会话列表
- `/current` 查看当前会话
- `/switch <编号|名称>` 切换会话
- `/delete <编号|名称>` 删除会话
- `/clear` 清空当前会话上下文绑定
- `/status` 查看最近任务状态
- `/ping` 查看机器人是否在线

## 语音说明

### 微信

- 优先使用 `ClawBot / iLink` 提供的转写文本
- 可配置为在转写成功后自动删除原始音频

### 飞书

- 下载音频后执行你提供的本地转写命令
- 推荐搭配仓库内置脚本：

```text
python .\scripts\transcribe_feishu_audio.py {input}
```

### 推荐飞书 ASR 依赖

```powershell
python -m pip install -r .\scripts\requirements-feishu-asr.txt
```

默认优先级：

1. SenseVoice / FunASR
2. faster-whisper (`large-v3`) fallback

## 数据与清理策略

- `/new` 只新开会话，不自动删除旧历史
- 控制台支持：
  - 删除单条会话
  - 删除全部历史
  - 清理附件缓存
- 删除会话时会同时清理本地文字记录、附件记录和 Provider 绑定
- 为避免渠道重投旧事件，系统会保留有限期事件去重指纹

## 开发与验证

```powershell
npm run check
npm run build
npm test
```

## 目录结构

```text
Wechat2Codex
├─ config/
├─ public/
├─ scripts/
├─ src/
├─ tests/
├─ .env.example
├─ .gitignore
├─ package.json
├─ start-wechat2codex.cmd
├─ stop-wechat2codex.cmd
├─ status-wechat2codex.cmd
└─ README.md
```

## 发布说明

这个仓库面向 GitHub 源码发布和本地自托管运行，不以 npm 包发布为目标。
