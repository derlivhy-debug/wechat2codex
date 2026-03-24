(function () {
  const state = {
    snapshot: null,
    form: null,
    lastSavedForm: null,
    loading: false,
    restarting: false,
    wechatLogin: {
      loading: false,
      qrcode: "",
      qrDataUrl: "",
      status: "idle",
      detail: "获取后会自动轮询状态，你只需要用微信扫码并确认。",
      baseUrl: "-",
      cdnBaseUrl: "-",
      ilinkBotId: "-",
      ilinkUserId: "-",
      credentials: null,
      pollTimer: null,
    },
    autostart: {
      loading: false,
      installed: false,
      launcherPath: "-",
    },
  };

  const elements = {
    saveButton: document.getElementById("save-button"),
    dirtyHint: document.getElementById("dirty-hint"),
    bridgePhase: document.getElementById("bridge-phase"),
    bridgeMessage: document.getElementById("bridge-message"),
    bridgeChannels: document.getElementById("bridge-channels"),
    runtimePort: document.getElementById("runtime-port"),
    runtimeDefaultProject: document.getElementById("runtime-default-project"),
    loadedProjectKeys: document.getElementById("loaded-project-keys"),
    envPath: document.getElementById("env-path"),
    projectsPath: document.getElementById("projects-path"),
    lastSavedAt: document.getElementById("last-saved-at"),
    codexAuthStatus: document.getElementById("codex-auth-status"),
    codexAuthDetail: document.getElementById("codex-auth-detail"),
    storageTasks: document.getElementById("storage-tasks"),
    storageConversations: document.getElementById("storage-conversations"),
    storageRoutes: document.getElementById("storage-routes"),
    storageProviderSessions: document.getElementById("storage-provider-sessions"),
    storageAttachments: document.getElementById("storage-attachments"),
    restartBanner: document.getElementById("restart-banner"),
    restartReasons: document.getElementById("restart-reasons"),
    restartButton: document.getElementById("restart-button"),
    restartButtons: Array.from(document.querySelectorAll("#restart-button, #restart-button-always")),
    flash: document.getElementById("flash"),
    form: document.getElementById("settings-form"),
    defaultProjectSelect: document.getElementById("default-project-select"),
    projectList: document.getElementById("project-list"),
    addProject: document.getElementById("add-project"),
    taskList: document.getElementById("task-list"),
    routeList: document.getElementById("route-list"),
    recentConversationList: document.getElementById("recent-conversation-list"),
    conversationList: document.getElementById("conversation-list"),
    purgeAllButton: document.getElementById("purge-all-button"),
    purgeAttachmentsButton: document.getElementById("purge-attachments-button"),
    feishuMode: document.getElementById("feishu-mode"),
    wechatLoginButton: document.getElementById("wechat-login-button"),
    wechatApplyLoginButton: document.getElementById("wechat-apply-login-button"),
    wechatLoginHint: document.getElementById("wechat-login-hint"),
    wechatLoginBody: document.getElementById("wechat-login-body"),
    wechatQrImage: document.getElementById("wechat-qr-image"),
    wechatQrStatus: document.getElementById("wechat-qr-status"),
    wechatQrDetail: document.getElementById("wechat-qr-detail"),
    wechatQrStateValue: document.getElementById("wechat-qr-state-value"),
    wechatQrBaseValue: document.getElementById("wechat-qr-base-value"),
    wechatQrCdnValue: document.getElementById("wechat-qr-cdn-value"),
    wechatQrBotId: document.getElementById("wechat-qr-bot-id"),
    wechatQrUserId: document.getElementById("wechat-qr-user-id"),
    autostartStatus: document.getElementById("autostart-status"),
    autostartPath: document.getElementById("autostart-path"),
    autostartInstallButton: document.getElementById("autostart-install-button"),
    autostartUninstallButton: document.getElementById("autostart-uninstall-button"),
  };

  const staticFields = Array.from(document.querySelectorAll("[data-path]"));

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function getByPath(object, path) {
    return path.split(".").reduce((current, key) => (current == null ? current : current[key]), object);
  }

  function setByPath(object, path, value) {
    const parts = path.split(".");
    const last = parts.pop();
    if (!last) {
      return;
    }

    let cursor = object;
    for (const part of parts) {
      cursor = cursor[part];
    }
    cursor[last] = value;
  }

  function escapeHtml(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function formatTime(value) {
    if (!value) {
      return "暂无记录";
    }

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return value;
    }

    return date.toLocaleString("zh-CN", { hour12: false });
  }

  function isDirty() {
    return JSON.stringify(state.form) !== JSON.stringify(state.lastSavedForm);
  }

  function setLoading(loading) {
    state.loading = loading;
    elements.saveButton.disabled = loading;
    elements.addProject.disabled = loading;
    elements.purgeAllButton.disabled = loading;
    elements.purgeAttachmentsButton.disabled = loading;
    elements.restartButtons.forEach((button) => {
      button.disabled = loading || state.restarting;
    });
    if (!state.wechatLogin.loading) {
      elements.wechatLoginButton.disabled = loading;
    }
    elements.autostartInstallButton.disabled = loading || state.autostart.loading || state.autostart.installed;
    elements.autostartUninstallButton.disabled = loading || state.autostart.loading || !state.autostart.installed;
    elements.saveButton.textContent = loading ? "保存中..." : "保存全部配置";
  }

  function setRestarting(restarting) {
    state.restarting = restarting;
    elements.restartButtons.forEach((button) => {
      button.disabled = restarting || state.loading;
      button.textContent = restarting ? "正在重启..." : "一键重启服务";
    });
  }

  function showFlash(type, message) {
    elements.flash.textContent = message;
    elements.flash.className = `flash ${type === "error" ? "error" : ""}`;
    elements.flash.classList.remove("hidden");
  }

  function clearFlash() {
    elements.flash.className = "flash hidden";
    elements.flash.textContent = "";
  }

  function stopWechatLoginPolling() {
    if (state.wechatLogin.pollTimer) {
      window.clearTimeout(state.wechatLogin.pollTimer);
      state.wechatLogin.pollTimer = null;
    }
  }

  function setWechatLoginBusy(loading) {
    state.wechatLogin.loading = loading;
    elements.wechatLoginButton.disabled = loading;
    elements.wechatLoginButton.textContent = loading ? "获取中..." : "获取微信二维码";
    elements.wechatApplyLoginButton.disabled = loading;
  }

  function renderWechatLoginState() {
    const session = state.wechatLogin;
    const hasQr = Boolean(session.qrDataUrl);
    const hasCredentials = Boolean(session.credentials);

    elements.wechatLoginBody.classList.toggle("hidden", !hasQr);
    elements.wechatApplyLoginButton.classList.toggle("hidden", !hasCredentials);
    elements.wechatApplyLoginButton.disabled = !hasCredentials || state.loading || state.wechatLogin.loading;
    elements.wechatLoginHint.textContent = session.loading
      ? "正在向 iLink 请求二维码..."
      : "二维码有效期大约几分钟，过期后重新获取即可。";

    elements.wechatQrImage.src = hasQr ? session.qrDataUrl : "";
    elements.wechatQrStatus.textContent =
      session.status === "idle"
        ? "待获取"
        : session.status === "wait"
          ? "等待扫码"
          : session.status === "scaned"
            ? "已扫码"
            : session.status === "confirmed"
              ? "已确认"
              : session.status === "expired"
                ? "已过期"
                : session.status;
    elements.wechatQrStatus.className = `wechat-qr-status ${hasQr ? `is-${session.status}` : ""}`.trim();
    elements.wechatQrDetail.textContent = session.detail;
    elements.wechatQrStateValue.textContent = session.status === "idle" ? "未开始" : session.status;
    elements.wechatQrBaseValue.textContent = session.baseUrl || "-";
    elements.wechatQrCdnValue.textContent = session.cdnBaseUrl || "-";
    elements.wechatQrBotId.textContent = session.ilinkBotId || "-";
    elements.wechatQrUserId.textContent = session.ilinkUserId || "-";
  }

  function renderAutostartStatus() {
    elements.autostartStatus.textContent = state.autostart.installed ? "已安装开机自启动" : "未安装开机自启动";
    elements.autostartPath.textContent = state.autostart.launcherPath || "-";
    elements.autostartInstallButton.disabled = state.loading || state.autostart.loading || state.autostart.installed;
    elements.autostartUninstallButton.disabled = state.loading || state.autostart.loading || !state.autostart.installed;
    elements.autostartInstallButton.textContent = state.autostart.loading ? "处理中..." : "安装开机自启动";
    elements.autostartUninstallButton.textContent = state.autostart.loading ? "处理中..." : "取消开机自启动";
  }

  function updateDirtyHint() {
    elements.dirtyHint.textContent = isDirty() ? "表单里有未保存的改动" : "当前配置已和磁盘同步";
  }

  function toggleWebhookFields() {
    const visible = state.form && state.form.channels.feishu.mode === "webhook";
    document.querySelectorAll(".webhook-only").forEach((node) => {
      node.classList.toggle("hidden-field", !visible);
    });
  }

  function fixUiCopy() {
    const deleteAudioField = document.querySelector('[data-path="service.deleteAudioAfterTranscription"]');
    const deleteAudioLabel = deleteAudioField?.closest("label");
    const deleteAudioTitle = deleteAudioLabel?.querySelector("span");
    if (deleteAudioTitle) {
      deleteAudioTitle.textContent = "语音转写成功后自动删除原始音频";
    }

    const replacements = [
      {
        path: "channels.wechat.progressTemplate",
        label: "处理中进度模板",
        placeholder: null,
        rows: null,
      },
      {
        path: "channels.wechat.progressIntervalSeconds",
        label: "进度更新间隔（秒）",
        placeholder: null,
        rows: null,
      },
      {
        path: "channels.wechat.allowedUserIds",
        label: "允许的微信用户 ID",
        placeholder: "多个值可用英文逗号或换行分隔",
        rows: 3,
      },
    ];

    replacements.forEach(({ path, label, placeholder, rows }) => {
      const field = document.querySelector(`[data-path="${path}"]`);
      if (!(field instanceof HTMLElement)) {
        return;
      }

      const currentLabel = field.closest("label");
      if (!(currentLabel instanceof HTMLLabelElement)) {
        return;
      }

      const nextLabel = document.createElement("label");
      nextLabel.className = currentLabel.className || "field";

      const nextTitle = document.createElement("span");
      nextTitle.textContent = label;

      field.remove();
      if (field instanceof HTMLTextAreaElement && typeof rows === "number") {
        field.rows = rows;
      }
      if (placeholder !== null && "placeholder" in field) {
        field.placeholder = placeholder;
      }

      currentLabel.replaceWith(nextLabel);
      nextLabel.append(nextTitle, field);
    });
  }

  function populateStaticFields() {
    if (!state.form) {
      return;
    }

    staticFields.forEach((field) => {
      const path = field.dataset.path;
      if (!path) {
        return;
      }

      const value = getByPath(state.form, path);
      if (field.type === "checkbox") {
        field.checked = Boolean(value);
      } else {
        field.value = value ?? "";
      }
    });

    toggleWebhookFields();
    updateDirtyHint();
  }

  function renderDefaultProjectOptions() {
    if (!state.form) {
      return;
    }

    const current = state.form.projects.defaultProjectKey;
    const options = state.form.projects.list
      .map((project) => `<option value="${escapeHtml(project.key)}">${escapeHtml(project.key)} - ${escapeHtml(project.label)}</option>`)
      .join("");

    elements.defaultProjectSelect.innerHTML = options;

    const keys = state.form.projects.list.map((project) => project.key);
    if (!keys.includes(current)) {
      state.form.projects.defaultProjectKey = keys[0] || "";
    }

    elements.defaultProjectSelect.value = state.form.projects.defaultProjectKey;
  }

  function renderProjects() {
    if (!state.form) {
      return;
    }

    elements.projectList.innerHTML = state.form.projects.list
      .map((project, index) => {
        const sandboxValue = project.sandboxMode || "";
        const additionalDirectories = project.additionalDirectories.join("\n");

        return `
          <article class="project-card" data-project-index="${index}">
            <div class="project-topline">
              <div class="project-badge">Project ${String(index + 1).padStart(2, "0")}</div>
              <button class="project-remove" type="button" data-action="remove-project" data-project-index="${index}">
                删除项目
              </button>
            </div>
            <div class="project-grid">
              <label class="field">
                <span>项目 key</span>
                <input type="text" data-project-field="key" data-project-index="${index}" value="${escapeHtml(project.key)}" />
              </label>
              <label class="field">
                <span>显示名称</span>
                <input type="text" data-project-field="label" data-project-index="${index}" value="${escapeHtml(project.label)}" />
              </label>
              <label class="field full-line">
                <span>仓库路径</span>
                <input type="text" data-project-field="path" data-project-index="${index}" value="${escapeHtml(project.path)}" />
              </label>
              <label class="field">
                <span>项目沙箱</span>
                <select data-project-field="sandboxMode" data-project-index="${index}">
                  <option value="" ${sandboxValue === "" ? "selected" : ""}>跟随全局</option>
                  <option value="read-only" ${sandboxValue === "read-only" ? "selected" : ""}>read-only</option>
                  <option value="workspace-write" ${sandboxValue === "workspace-write" ? "selected" : ""}>workspace-write</option>
                  <option value="danger-full-access" ${sandboxValue === "danger-full-access" ? "selected" : ""}>danger-full-access</option>
                </select>
              </label>
              <label class="toggle-field">
                <input type="checkbox" data-project-field="skipGitRepoCheck" data-project-index="${index}" ${project.skipGitRepoCheck ? "checked" : ""} />
                <span>跳过 Git 仓库检查</span>
              </label>
              <label class="field full-line">
                <span>额外目录</span>
                <textarea rows="4" data-project-field="additionalDirectories" data-project-index="${index}" placeholder="每行一个路径">${escapeHtml(additionalDirectories)}</textarea>
              </label>
            </div>
          </article>
        `;
      })
      .join("");

    renderDefaultProjectOptions();
    updateDirtyHint();
  }

  function renderBridge(bridge) {
    elements.bridgePhase.textContent = bridge.phase;
    elements.bridgePhase.className = `signal-phase phase-${bridge.phase}`;
    elements.bridgeMessage.textContent = bridge.message;

    elements.bridgeChannels.innerHTML = (bridge.channels || [])
      .map((channel) => `
        <div class="channel-pill ${channel.ready ? "is-ready" : channel.enabled ? "is-warning" : ""}">
          <strong>${escapeHtml(channel.id)}</strong>
          <span>${escapeHtml(channel.message)}</span>
        </div>
      `)
      .join("");
  }

  function renderRuntime(runtime) {
    elements.runtimePort.textContent = String(runtime.port);
    elements.runtimeDefaultProject.textContent = runtime.defaultProjectKey || "未设置";
    elements.loadedProjectKeys.textContent = (runtime.loadedProjectKeys || []).join(", ") || "暂无";
    elements.envPath.textContent = runtime.files.envPath;
    elements.projectsPath.textContent = runtime.files.projectsConfigPath;
    elements.lastSavedAt.textContent = runtime.lastSavedAt ? formatTime(runtime.lastSavedAt) : "尚未保存";
    elements.codexAuthStatus.textContent = runtime.codexAuth.statusText;
    elements.codexAuthDetail.textContent = runtime.codexAuth.detail;
    elements.storageTasks.textContent = String(runtime.storage.tasks);
    elements.storageConversations.textContent = String(runtime.storage.conversations);
    elements.storageRoutes.textContent = String(runtime.storage.routes);
    elements.storageProviderSessions.textContent = String(runtime.storage.providerSessions);
    elements.storageAttachments.textContent = String(runtime.storage.attachments);

    renderBridge(runtime.bridge);
    renderTasks(runtime.recentTasks);
    renderRoutes(runtime.recentRoutes);
    renderRecentConversations(runtime.recentConversations);
    renderConversationActions(runtime.recentConversations);

    if (runtime.restartRequired) {
      elements.restartBanner.classList.remove("hidden");
      elements.restartReasons.innerHTML = runtime.restartReasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join("");
    } else {
      elements.restartBanner.classList.add("hidden");
      elements.restartReasons.innerHTML = "";
    }

    setRestarting(state.restarting);
  }

  function renderTasks(tasks) {
    if (!tasks || tasks.length === 0) {
      elements.taskList.innerHTML = '<div class="timeline-empty">还没有任务记录。等飞书或微信里开始对话后，这里会出现最近任务。</div>';
      return;
    }

    elements.taskList.innerHTML = tasks
      .map((task) => `
        <article class="timeline-item">
          <div class="timeline-topline">
            <strong>${escapeHtml(task.title || "未命名会话")}</strong>
            <span class="chip">${escapeHtml(task.status)}</span>
          </div>
          <p>渠道：${escapeHtml(task.channel || "-")} | Provider：${escapeHtml(task.providerKey || "-")}</p>
          <p>项目：${escapeHtml(task.projectKey || "未分配")}</p>
          <p>输入：${escapeHtml(task.inputSource || "-")}</p>
          <p>时间：${escapeHtml(formatTime(task.createdAt))}</p>
          <p>${escapeHtml(task.errorMessage || task.resultExcerpt || "暂无摘要")}</p>
        </article>
      `)
      .join("");
  }

  function renderRoutes(routes) {
    if (!routes || routes.length === 0) {
      elements.routeList.innerHTML = '<div class="timeline-empty">还没有路由记录。</div>';
      return;
    }

    elements.routeList.innerHTML = routes
      .map((route) => `
        <article class="timeline-item">
          <div class="timeline-topline">
            <strong>${escapeHtml(route.chatKey)}</strong>
            <span class="chip">${escapeHtml(route.channel)}</span>
          </div>
          <p>类型：${escapeHtml(route.chatType)} | Chat ID：${escapeHtml(route.chatId)}</p>
          <p>当前会话：${escapeHtml(route.currentConversationId || "未绑定")}</p>
          <p>更新时间：${escapeHtml(formatTime(route.updatedAt))}</p>
        </article>
      `)
      .join("");
  }

  function renderRecentConversations(conversations) {
    if (!conversations || conversations.length === 0) {
      elements.recentConversationList.innerHTML = '<div class="timeline-empty">还没有会话记录。</div>';
      return;
    }

    elements.recentConversationList.innerHTML = conversations
      .map((conversation) => `
        <article class="timeline-item">
          <div class="timeline-topline">
            <strong>${escapeHtml(conversation.title)}</strong>
            <span class="chip">${escapeHtml(conversation.providerKey)}</span>
          </div>
          <p>项目：${escapeHtml(conversation.projectKey || "未选择")}</p>
          <p>聊天键：${escapeHtml(conversation.chatKey)}</p>
          <p>更新时间：${escapeHtml(formatTime(conversation.updatedAt))}</p>
        </article>
      `)
      .join("");
  }

  function renderConversationActions(conversations) {
    if (!conversations || conversations.length === 0) {
      elements.conversationList.innerHTML = '<div class="timeline-empty">还没有可删除的会话历史。</div>';
      return;
    }

    elements.conversationList.innerHTML = conversations
      .map((conversation) => `
        <article class="conversation-card">
          <div>
            <p class="conversation-title">${escapeHtml(conversation.title)}</p>
            <p class="conversation-meta">${escapeHtml(conversation.chatKey)}</p>
            <p class="conversation-meta">项目：${escapeHtml(conversation.projectKey || "未选择")} | Provider：${escapeHtml(conversation.providerKey)}</p>
          </div>
          <button class="ghost-action danger" type="button" data-action="delete-conversation" data-conversation-id="${escapeHtml(conversation.id)}">
            删除这条会话
          </button>
        </article>
      `)
      .join("");
  }

  function renderSnapshot(snapshot) {
    state.snapshot = snapshot;
    state.form = clone(snapshot.form);
    state.lastSavedForm = clone(snapshot.form);
    populateStaticFields();
    fixUiCopy();
    renderProjects();
    renderRuntime(snapshot.runtime);
    renderWechatLoginState();
    clearFlash();
  }

  function readStaticField(event) {
    if (!state.form) {
      return;
    }

    const target = event.target;
    const path = target.dataset.path;
    if (!path) {
      return;
    }

    let nextValue;
    if (target.type === "checkbox") {
      nextValue = target.checked;
    } else if (target.type === "number") {
      nextValue = target.value === "" ? 0 : Number(target.value);
    } else {
      nextValue = target.value;
    }

    setByPath(state.form, path, nextValue);
    if (path === "channels.feishu.mode") {
      toggleWebhookFields();
    }
    updateDirtyHint();
  }

  function ensureDefaultProjectStillValid() {
    const keys = state.form.projects.list.map((project) => project.key).filter(Boolean);
    if (!keys.includes(state.form.projects.defaultProjectKey)) {
      state.form.projects.defaultProjectKey = keys[0] || "";
    }
  }

  function addProject() {
    const nextIndex = state.form.projects.list.length + 1;
    state.form.projects.list.push({
      key: `project${nextIndex}`,
      label: `Project ${nextIndex}`,
      path: "",
      sandboxMode: "",
      skipGitRepoCheck: false,
      additionalDirectories: [],
    });
    ensureDefaultProjectStillValid();
    renderProjects();
  }

  function removeProject(index) {
    if (state.form.projects.list.length <= 1) {
      showFlash("error", "至少保留一个项目。");
      return;
    }

    state.form.projects.list.splice(index, 1);
    ensureDefaultProjectStillValid();
    renderProjects();
  }

  function updateProjectField(event) {
    const target = event.target;
    const index = Number(target.dataset.projectIndex);
    const field = target.dataset.projectField;
    if (!Number.isInteger(index) || !field) {
      return;
    }

    const project = state.form.projects.list[index];
    if (!project) {
      return;
    }

    if (target.type === "checkbox") {
      project[field] = target.checked;
    } else if (field === "additionalDirectories") {
      project[field] = target.value
        .split(/\n/)
        .map((entry) => entry.trim())
        .filter(Boolean);
    } else {
      project[field] = target.value;
    }

    if (field === "key") {
      ensureDefaultProjectStillValid();
      renderDefaultProjectOptions();
    }

    updateDirtyHint();
  }

  function applyWechatLoginCredentials(credentials) {
    if (!state.form || !credentials) {
      return;
    }

    state.wechatLogin.credentials = {
      botToken: credentials.botToken || "",
      baseUrl: credentials.baseUrl || "",
      cdnBaseUrl: credentials.cdnBaseUrl || "",
      ilinkBotId: credentials.ilinkBotId || "",
      ilinkUserId: credentials.ilinkUserId || "",
    };

    state.form.channels.wechat.botToken = state.wechatLogin.credentials.botToken || state.form.channels.wechat.botToken;
    state.form.channels.wechat.baseUrl = state.wechatLogin.credentials.baseUrl || state.form.channels.wechat.baseUrl;
    state.form.channels.wechat.cdnBaseUrl = state.wechatLogin.credentials.cdnBaseUrl || state.form.channels.wechat.cdnBaseUrl;
    populateStaticFields();
    renderWechatLoginState();
    updateDirtyHint();
  }

  async function pollWechatLoginStatus() {
    if (!state.wechatLogin.qrcode) {
      return;
    }

    try {
      const response = await fetch(`/api/admin/wechat-login/status?qrcode=${encodeURIComponent(state.wechatLogin.qrcode)}`);
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "查询微信扫码状态失败");
      }

      state.wechatLogin.status = payload.status || "wait";
      if (payload.credentials) {
        state.wechatLogin.credentials = {
          botToken: payload.credentials.botToken || "",
          baseUrl: payload.credentials.baseUrl || "",
          cdnBaseUrl: payload.credentials.cdnBaseUrl || "",
          ilinkBotId: payload.credentials.ilinkBotId || "",
          ilinkUserId: payload.credentials.ilinkUserId || "",
        };
      }

      state.wechatLogin.baseUrl = state.wechatLogin.credentials?.baseUrl || state.wechatLogin.baseUrl;
      state.wechatLogin.cdnBaseUrl = state.wechatLogin.credentials?.cdnBaseUrl || state.wechatLogin.cdnBaseUrl;
      state.wechatLogin.ilinkBotId = state.wechatLogin.credentials?.ilinkBotId || state.wechatLogin.ilinkBotId || "-";
      state.wechatLogin.ilinkUserId = state.wechatLogin.credentials?.ilinkUserId || state.wechatLogin.ilinkUserId || "-";

      if (payload.confirmed && state.wechatLogin.credentials) {
        state.wechatLogin.detail = "扫码确认成功，字段已经自动回填。现在只需要点一次“保存全部配置”。";
        applyWechatLoginCredentials(state.wechatLogin.credentials);
        stopWechatLoginPolling();
        showFlash("success", "微信登录成功，已自动回填 Bot Token 和地址。");
      } else if (payload.expired) {
        state.wechatLogin.detail = "这张二维码已经过期了，重新点一次“获取微信二维码”即可。";
        stopWechatLoginPolling();
      } else if (payload.scanned) {
        state.wechatLogin.detail = "已经扫码，请在手机上确认登录。";
      } else {
        state.wechatLogin.detail = "二维码已生成，等待微信扫码。";
      }

      renderWechatLoginState();

      if (!payload.confirmed && !payload.expired) {
        state.wechatLogin.pollTimer = window.setTimeout(() => {
          void pollWechatLoginStatus();
        }, 2000);
      }
    } catch (error) {
      stopWechatLoginPolling();
      state.wechatLogin.detail = error instanceof Error ? error.message : "查询微信扫码状态失败";
      renderWechatLoginState();
      showFlash("error", state.wechatLogin.detail);
    }
  }

  async function startWechatLogin() {
    stopWechatLoginPolling();
    clearFlash();
    setWechatLoginBusy(true);

    try {
      const response = await fetch("/api/admin/wechat-login/start", {
        method: "POST",
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "获取微信二维码失败");
      }

      state.wechatLogin.qrcode = payload.qrcode;
      state.wechatLogin.qrDataUrl = payload.qrDataUrl;
      state.wechatLogin.status = "wait";
      state.wechatLogin.detail = "二维码已生成，等待微信扫码。";
      state.wechatLogin.baseUrl = payload.baseUrl || "-";
      state.wechatLogin.cdnBaseUrl = payload.cdnBaseUrl || "-";
      state.wechatLogin.ilinkBotId = "-";
      state.wechatLogin.ilinkUserId = "-";
      state.wechatLogin.credentials = null;
      renderWechatLoginState();

      state.wechatLogin.pollTimer = window.setTimeout(() => {
        void pollWechatLoginStatus();
      }, 2000);
    } catch (error) {
      state.wechatLogin.detail = error instanceof Error ? error.message : "获取微信二维码失败";
      renderWechatLoginState();
      showFlash("error", state.wechatLogin.detail);
    } finally {
      setWechatLoginBusy(false);
    }
  }

  async function loadState() {
    const response = await fetch("/api/admin/state");
    if (!response.ok) {
      throw new Error(`读取状态失败：HTTP ${response.status}`);
    }
    const snapshot = await response.json();
    renderSnapshot(snapshot);
  }

  async function loadAutostartStatus() {
    const response = await fetch("/api/admin/autostart", { cache: "no-store" });
    const payload = await response.json();
    if (!response.ok) {
      throw new Error(payload.error || "读取开机自启动状态失败");
    }

    state.autostart.installed = Boolean(payload.installed);
    state.autostart.launcherPath = payload.launcherPath || "-";
    renderAutostartStatus();
  }

  async function updateAutostart(action) {
    state.autostart.loading = true;
    renderAutostartStatus();
    clearFlash();

    try {
      const response = await fetch("/api/admin/autostart", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action }),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "更新开机自启动失败");
      }

      state.autostart.installed = Boolean(payload.installed);
      state.autostart.launcherPath = payload.launcherPath || "-";
      renderAutostartStatus();
      showFlash("success", payload.message || "开机自启动状态已更新。");
    } catch (error) {
      showFlash("error", error instanceof Error ? error.message : "更新开机自启动失败");
    } finally {
      state.autostart.loading = false;
      renderAutostartStatus();
    }
  }

  function waitForRestart() {
    const startedAt = Date.now();

    const poll = async () => {
      try {
        const response = await fetch("/health", { cache: "no-store" });
        if (response.ok) {
          await loadState();
          await loadAutostartStatus();
          setRestarting(false);
          showFlash("success", "服务已重启并重新连上。");
          return;
        }
      } catch (_error) {
      }

      if (Date.now() - startedAt > 120000) {
        setRestarting(false);
        showFlash("error", "等待服务重启超时，请稍后手动刷新页面。");
        return;
      }

      window.setTimeout(() => {
        void poll();
      }, 1500);
    };

    window.setTimeout(() => {
      void poll();
    }, 1800);
  }

  async function restartService() {
    if (state.restarting) {
      return;
    }

    clearFlash();
    setRestarting(true);

    try {
      const response = await fetch("/api/admin/restart", {
        method: "POST",
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "安排重启失败");
      }

      showFlash("success", payload.message || "正在重启服务，页面会自动恢复连接。");
      waitForRestart();
    } catch (error) {
      setRestarting(false);
      showFlash("error", error instanceof Error ? error.message : "安排重启失败");
    }
  }

  async function saveConfig() {
    setLoading(true);
    clearFlash();
    try {
      const response = await fetch("/api/admin/config", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(state.form),
      });

      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "保存失败");
      }

      renderSnapshot(payload);
      showFlash("success", "配置已保存。");
    } catch (error) {
      showFlash("error", error instanceof Error ? error.message : "保存失败");
    } finally {
      setLoading(false);
    }
  }

  async function deleteStorage(payload, successMessage) {
    setLoading(true);
    clearFlash();
    try {
      const response = await fetch("/api/admin/storage", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      const snapshot = await response.json();
      if (!response.ok) {
        throw new Error(snapshot.error || "删除失败");
      }

      renderSnapshot(snapshot);
      showFlash("success", successMessage);
    } catch (error) {
      showFlash("error", error instanceof Error ? error.message : "删除失败");
    } finally {
      setLoading(false);
    }
  }

  elements.form.addEventListener("input", (event) => {
    if (event.target.matches("[data-path]")) {
      readStaticField(event);
      return;
    }
    if (event.target.matches("[data-project-field]")) {
      updateProjectField(event);
    }
  });

  elements.form.addEventListener("change", (event) => {
    if (event.target.matches("[data-path]")) {
      readStaticField(event);
      return;
    }
    if (event.target.matches("[data-project-field]")) {
      updateProjectField(event);
    }
  });

  elements.saveButton.addEventListener("click", () => {
    void saveConfig();
  });

  elements.restartButton.addEventListener("click", () => {
    void restartService();
  });

  const alwaysRestartButton = document.getElementById("restart-button-always");
  if (alwaysRestartButton) {
    alwaysRestartButton.addEventListener("click", () => {
      void restartService();
    });
  }

  elements.autostartInstallButton.addEventListener("click", () => {
    void updateAutostart("install");
  });

  elements.autostartUninstallButton.addEventListener("click", () => {
    void updateAutostart("uninstall");
  });

  elements.addProject.addEventListener("click", () => {
    addProject();
  });

  elements.wechatLoginButton.addEventListener("click", () => {
    void startWechatLogin();
  });

  elements.wechatApplyLoginButton.addEventListener("click", () => {
    if (!state.wechatLogin.credentials) {
      showFlash("error", "当前还没有可回填的微信登录结果，请先完成扫码确认。");
      return;
    }
    applyWechatLoginCredentials(state.wechatLogin.credentials);
    showFlash("success", "已将最近一次扫码登录结果回填到微信配置表单。");
  });

  elements.defaultProjectSelect.addEventListener("change", (event) => {
    state.form.projects.defaultProjectKey = event.target.value;
    updateDirtyHint();
  });

  elements.projectList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-action='remove-project']");
    if (!button) {
      return;
    }
    removeProject(Number(button.dataset.projectIndex));
  });

  elements.conversationList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-action='delete-conversation']");
    if (!button) {
      return;
    }

    const conversationId = button.dataset.conversationId;
    if (!conversationId) {
      return;
    }

    if (!window.confirm("删除这条会话后，会同时清掉文字历史、附件记录和 Provider 上下文绑定。继续吗？")) {
      return;
    }

    void deleteStorage({ scope: "conversation", conversationId }, "会话历史已删除。");
  });

  elements.purgeAllButton.addEventListener("click", () => {
    if (!window.confirm("这会删除全部会话历史、文本记录、路由和 Provider 上下文绑定。继续吗？")) {
      return;
    }
    void deleteStorage({ scope: "all-history" }, "全部历史已删除。");
  });

  elements.purgeAttachmentsButton.addEventListener("click", () => {
    if (!window.confirm("这会清理本地附件缓存文件和附件记录。继续吗？")) {
      return;
    }
    void deleteStorage({ scope: "attachments" }, "附件缓存已清理。");
  });

  window.addEventListener("beforeunload", (event) => {
    stopWechatLoginPolling();
    if (!isDirty()) {
      return;
    }
    event.preventDefault();
    event.returnValue = "";
  });

  renderAutostartStatus();

  void Promise.all([loadState(), loadAutostartStatus()]).catch((error) => {
    showFlash("error", error instanceof Error ? error.message : "加载失败");
  });
})();
