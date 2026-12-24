const VIEW_META = {
  ai: {
    title: "一句话测试",
    desc: "需求 → 结构化计划 → 审批示例执行 → 证据分析",
  },
  overview: {
    title: "总览看板",
    desc: "实时查看多角色测试插件、SQLite 账号锁、清理账本与取证报告",
  },
  plugins: {
    title: "插件与调度",
    desc: "按插件筛选用例并一键触发执行，实时流式查看终端日志",
  },
  state: {
    title: "账号锁与清理账本",
    desc: "管理 .state/runs.db 中的活跃/隔离账号锁与两阶段 WAL 账本",
  },
  failures: {
    title: "失败取证中心",
    desc: "查看脱敏 HTTP 轨迹、DiagnosticError 堆栈、UI 运行时报错与全页截图",
  },
  history: {
    title: "运行历史",
    desc: "追踪所有通过仪表盘触发的执行记录、日志与退出状态",
  },
};

const appState = {
  currentView: "overview",
  plugins: [],
  profiles: {},
  defaultProfile: null,
  selectedPluginName: null,
  selectedCases: new Set(),
  activeRunId: null,
  eventSource: null,
  selectedFailureRunId: null,
  selectedHistoryRun: null,
  refreshTimer: null,
};

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatTime(msOrIso) {
  if (!msOrIso) return "-";
  const d = new Date(msOrIso);
  if (Number.isNaN(d.getTime())) return String(msOrIso);
  return d.toLocaleString("zh-CN", { hour12: false });
}

function formatDuration(ms) {
  if (ms == null || Number.isNaN(ms)) return "-";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  const s = ((ms % 60_000) / 1000).toFixed(0);
  return `${m}m ${s}s`;
}

function formatRunKey(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length >= 4) {
      return `${parsed[0]}/${parsed[1]} · ${parsed[3]}`;
    }
  } catch {
    // ignore
  }
  return raw;
}

function statusPill(status) {
  const s = String(status || "unknown");
  return `<span class="pill ${esc(s)}">${esc(s)}</span>`;
}

function showToast(message, type = "info") {
  const stack = document.getElementById("toastStack");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3600);
}

async function apiFetch(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function switchView(view) {
  appState.currentView = view;
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === view);
  });
  document.querySelectorAll(".view").forEach((sec) => {
    sec.classList.toggle("active", sec.id === `view-${view}`);
  });
  const meta = VIEW_META[view] || VIEW_META.overview;
  document.getElementById("pageTitle").textContent = meta.title;
  document.getElementById("pageDesc").textContent = meta.desc;
  void refreshCurrentView();
}

async function refreshOverview() {
  const data = await apiFetch("/api/overview");
  const { counts, stats, plugins, recentRuns, recentFailures } = data;

  document.getElementById("navPluginCount").textContent = String(counts.plugins);
  document.getElementById("navStateCount").textContent = String(
    counts.activeLocks + counts.quarantinedLocks + counts.pendingJournal,
  );
  document.getElementById("navFailureCount").textContent = String(counts.failures);
  document.getElementById("navRunCount").textContent = String(stats.total);

  const pill = document.getElementById("activeRunsPill");
  if (counts.activeRuns > 0) {
    pill.textContent = `运行中: ${counts.activeRuns}`;
    pill.classList.remove("hidden");
  } else {
    pill.classList.add("hidden");
  }

  const passRateText = stats.passRate == null ? "-" : `${stats.passRate}%`;
  document.getElementById("overviewKpis").innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">插件 / 用例总数</div>
      <div class="kpi-value">${counts.plugins} / ${counts.cases}</div>
      <div class="kpi-sub">自动扫描 examples、plugins 与外部目录</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">账号锁（活跃 / 隔离）</div>
      <div class="kpi-value">${counts.activeLocks} / ${counts.quarantinedLocks}</div>
      <div class="kpi-sub">SQLite 原子租约实时状态</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">待清理 WAL 账本</div>
      <div class="kpi-value">${counts.pendingJournal}</div>
      <div class="kpi-sub">异常或超时未回收的资源标记</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">历史通过率 / 取证包</div>
      <div class="kpi-value">${passRateText} · ${counts.failures}</div>
      <div class="kpi-sub">通过 ${stats.passed} / 失败 ${stats.failed} / 停止 ${stats.stopped}</div>
    </div>
  `;

  const pluginsEl = document.getElementById("overviewPlugins");
  pluginsEl.innerHTML = plugins.length
    ? plugins
        .map(
          (p) => `
      <div class="list-item" data-open-plugin="${esc(p.name)}">
        <div class="list-item-head">
          <span class="list-item-title mono">${esc(p.name)}</span>
          <span class="pill muted">${p.caseCount} 个用例</span>
        </div>
        <div class="muted small-text">${esc(p.description)}</div>
      </div>`,
        )
        .join("")
    : `<div class="empty-state">暂未发现任何插件</div>`;

  const failuresEl = document.getElementById("overviewFailures");
  failuresEl.innerHTML = recentFailures.length
    ? recentFailures
        .map(
          (f) => `
      <div class="list-item" data-open-failure="${esc(f.runId)}">
        <div class="list-item-head">
          <span class="list-item-title mono">${esc(f.caseId)} ${f.caseName ? `· ${esc(f.caseName)}` : ""}</span>
          ${statusPill(f.outcome)}
        </div>
        <div class="muted small-text">${esc(f.reason || "无错误摘要")} · ${esc(formatTime(f.timestamp))}</div>
      </div>`,
        )
        .join("")
    : `<div class="empty-state">暂无失败取证记录</div>`;

  const runsBody = document.getElementById("overviewRecentRuns");
  runsBody.innerHTML = recentRuns.length
    ? recentRuns
        .map(
          (r) => `
      <tr>
        <td>${statusPill(r.status)}</td>
        <td class="mono">${esc(r.plugin)}</td>
        <td class="mono small-text">${r.cases.length ? esc(r.cases.join(", ")) : "全部用例"}</td>
        <td class="mono">${esc(formatDuration(r.durationMs))}</td>
        <td class="small-text muted">${esc(formatTime(r.startedAt))}</td>
        <td><button class="btn ghost small" data-view-run="${esc(r.id)}">查看日志</button></td>
      </tr>`,
        )
        .join("")
    : `<tr><td colspan="6" class="empty-state">暂无通过仪表盘触发的运行记录</td></tr>`;
}

async function refreshProfiles() {
  try {
    const data = await apiFetch("/api/profiles");
    appState.profiles = data.profiles || {};
    appState.defaultProfile = data.defaultProfile || null;
    const select = document.getElementById("optProfile");
    const prev = select.value;
    const names = Object.keys(appState.profiles);
    select.innerHTML =
      `<option value="">无环境预设 (手动参数)</option>` +
      names
        .map((n) => {
          const label = n === appState.defaultProfile ? `${n} (默认)` : n;
          return `<option value="${esc(n)}">${esc(label)}</option>`;
        })
        .join("");
    if (prev && appState.profiles[prev]) {
      select.value = prev;
    }
  } catch {
    // ignore optional profile fetch error
  }
}

function applyProfileToInputs(name) {
  const profile = appState.profiles[name];
  if (!profile) return;
  document.getElementById("optLocal").checked = Boolean(profile.local);
  document.getElementById("optDirect").checked = Boolean(profile.direct);
  document.getElementById("optOrigin").value = profile.origin || "";
  document.getElementById("optUiOrigin").value = profile.uiOrigin || "";
  document.getElementById("optApiPrefix").value = profile.apiPrefix || "";
}

async function refreshPlugins() {
  const [data] = await Promise.all([apiFetch("/api/plugins"), refreshProfiles()]);
  appState.plugins = data.plugins || [];
  if (
    !appState.selectedPluginName ||
    !appState.plugins.some((p) => p.name === appState.selectedPluginName)
  ) {
    appState.selectedPluginName = appState.plugins[0]?.name ?? null;
    appState.selectedCases.clear();
  }
  renderPluginList();
  renderSelectedPluginCases();
}

function renderPluginList() {
  const listEl = document.getElementById("pluginList");
  listEl.innerHTML = appState.plugins.length
    ? appState.plugins
        .map(
          (p) => `
      <div class="list-item ${p.name === appState.selectedPluginName ? "active" : ""}" data-select-plugin="${esc(p.name)}">
        <div class="list-item-head">
          <span class="list-item-title mono">${esc(p.name)}</span>
          <span class="pill muted">${p.cases.length}</span>
        </div>
        <div class="muted small-text">${esc(p.description)}</div>
      </div>`,
        )
        .join("")
    : `<div class="empty-state">未发现插件</div>`;
}

function getFilteredCases(plugin) {
  const keyword = document.getElementById("caseSearchInput").value.trim().toLowerCase();
  const mode = document.getElementById("caseModeFilter").value;
  return (plugin?.cases || []).filter((c) => {
    if (mode === "read" && c.mode !== "read") return false;
    if (mode === "write" && c.mode !== "write") return false;
    if (mode === "ui" && !c.needsUi) return false;
    if (!keyword) return true;
    return (
      c.id.toLowerCase().includes(keyword) ||
      c.name.toLowerCase().includes(keyword) ||
      c.description.toLowerCase().includes(keyword)
    );
  });
}

function renderSelectedPluginCases() {
  const plugin = appState.plugins.find((p) => p.name === appState.selectedPluginName);
  const nameEl = document.getElementById("selectedPluginName");
  const descEl = document.getElementById("selectedPluginDesc");
  const runAllBtn = document.getElementById("runAllBtn");
  const runSelectedBtn = document.getElementById("runSelectedBtn");
  const tbody = document.getElementById("pluginCasesBody");

  if (!plugin) {
    nameEl.textContent = "请选择插件";
    descEl.textContent = "";
    runAllBtn.disabled = true;
    runSelectedBtn.disabled = true;
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">暂无用例</td></tr>`;
    return;
  }

  nameEl.textContent = plugin.name;
  descEl.textContent = plugin.description;
  runAllBtn.disabled = false;
  runSelectedBtn.disabled = appState.selectedCases.size === 0;
  runSelectedBtn.textContent =
    appState.selectedCases.size > 0
      ? `运行选中 (${appState.selectedCases.size})`
      : "运行选中用例";

  const filtered = getFilteredCases(plugin);
  const selectAllEl = document.getElementById("selectAllCases");
  selectAllEl.checked =
    filtered.length > 0 && filtered.every((c) => appState.selectedCases.has(c.id));

  tbody.innerHTML = filtered.length
    ? filtered
        .map((c) => {
          const checked = appState.selectedCases.has(c.id) ? "checked" : "";
          const rolesHtml = (c.roles || [])
            .map((r) => `<span class="pill muted">${esc(r)}</span>`)
            .join(" ");
          const uiBadge = c.needsUi ? `<span class="pill ui">UI</span>` : "";
          return `
        <tr>
          <td><input type="checkbox" class="case-checkbox" data-case-id="${esc(c.id)}" ${checked} /></td>
          <td class="mono">${esc(c.id)}</td>
          <td class="mono">${esc(c.name)}</td>
          <td>${statusPill(c.mode)} ${uiBadge}</td>
          <td>${rolesHtml || `<span class="muted">-</span>`}</td>
          <td class="small-text muted">${esc(c.description)}</td>
        </tr>`;
        })
        .join("")
    : `<tr><td colspan="6" class="empty-state">没有匹配的用例</td></tr>`;
}

function collectRunOptions() {
  return {
    profile: document.getElementById("optProfile").value || undefined,
    local: document.getElementById("optLocal").checked,
    direct: document.getElementById("optDirect").checked,
    origin: document.getElementById("optOrigin").value.trim() || undefined,
    uiOrigin: document.getElementById("optUiOrigin").value.trim() || undefined,
    apiPrefix: document.getElementById("optApiPrefix").value.trim() || undefined,
  };
}

function renderLiveCaseResults(logText) {
  const strip = document.getElementById("liveCaseResults");
  const items = [];
  for (const line of logText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.scenario === "string" && typeof parsed.outcome === "string") {
        items.push(parsed);
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  if (!items.length) {
    strip.classList.add("hidden");
    strip.innerHTML = "";
    return;
  }
  strip.classList.remove("hidden");
  strip.innerHTML = items
    .map((item) => {
      const hasFailure = item.evidence && item.runId;
      const attr = hasFailure
        ? `class="case-chip clickable" data-open-failure="${esc(item.runId)}" title="点击查看失败取证"`
        : `class="case-chip"`;
      const dur = item.durationMs != null ? ` · ${formatDuration(item.durationMs)}` : "";
      return `<span ${attr}>${statusPill(item.outcome)}<span>${esc(item.name || item.scenario)}</span><span class="muted">${esc(dur)}</span></span>`;
    })
    .join("");
}

async function triggerRun(pluginName, cases, options) {
  try {
    const data = await apiFetch("/api/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plugin: pluginName, cases, options }),
    });
    const run = data.run;
    showToast(`已启动运行：${pluginName}`, "success");
    attachLiveStream(run.id);
    void refreshOverview();
  } catch (err) {
    showToast(`启动失败：${err.message}`, "error");
  }
}

function attachLiveStream(runId) {
  if (appState.eventSource) {
    appState.eventSource.close();
    appState.eventSource = null;
  }
  appState.activeRunId = runId;
  const terminal = document.getElementById("liveTerminal");
  const statusEl = document.getElementById("liveRunStatus");
  const idEl = document.getElementById("liveRunId");
  const stopBtn = document.getElementById("stopRunBtn");

  terminal.textContent = "";
  renderLiveCaseResults("");
  statusEl.className = "pill running";
  statusEl.textContent = "running";
  idEl.textContent = runId;
  stopBtn.classList.remove("hidden");

  const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream`);
  appState.eventSource = es;

  es.addEventListener("log", (ev) => {
    const payload = JSON.parse(ev.data);
    terminal.textContent += payload.text;
    terminal.scrollTop = terminal.scrollHeight;
    renderLiveCaseResults(terminal.textContent);
  });

  es.addEventListener("done", (ev) => {
    const payload = JSON.parse(ev.data);
    statusEl.className = `pill ${payload.status}`;
    statusEl.textContent = `${payload.status} (${formatDuration(payload.durationMs)})`;
    stopBtn.classList.add("hidden");
    renderLiveCaseResults(terminal.textContent);
    es.close();
    appState.eventSource = null;
    void refreshOverview();
    if (appState.currentView === "history") void refreshHistory();
    if (appState.currentView === "state") void refreshState();
  });

  es.onerror = () => {
    es.close();
    appState.eventSource = null;
  };
}

async function refreshState() {
  const data = await apiFetch("/api/state");
  document.getElementById("stateDbPath").textContent = data.db || ".state/runs.db";

  const locksBody = document.getElementById("locksTableBody");
  locksBody.innerHTML = data.locks.length
    ? data.locks
        .map(
          (l) => `
      <tr>
        <td>${statusPill(l.status)}</td>
        <td class="mono">${esc(l.subject)}</td>
        <td class="mono small-text">${esc(l.lease)}</td>
        <td class="mono small-text" title="${esc(l.run)}">${esc(formatRunKey(l.run))}</td>
        <td class="mono">${esc(formatDuration(l.idleMs))}</td>
        <td>
          <div class="btn-group">
            <button class="btn secondary small" data-unlock-run="${esc(l.run)}" data-force="false">解锁</button>
            <button class="btn danger small" data-unlock-run="${esc(l.run)}" data-force="true">强制解锁</button>
          </div>
        </td>
      </tr>`,
        )
        .join("")
    : `<tr><td colspan="6" class="empty-state">当前无活跃或隔离账号锁</td></tr>`;

  const journalBody = document.getElementById("journalTableBody");
  journalBody.innerHTML = data.journal.length
    ? data.journal
        .map(
          (j) => `
      <tr>
        <td class="mono small-text">${esc(j.marker)}</td>
        <td><span class="pill pending">${esc(j.kind)}</span></td>
        <td class="mono small-text">${esc(j.owner)}</td>
        <td class="mono small-text">${esc(j.resource || "(未绑定)")}</td>
        <td class="mono small-text" title="${esc(j.run)}">${esc(formatRunKey(j.run))}</td>
        <td>
          <button class="btn danger small" data-purge-marker="${esc(j.marker)}">Purge</button>
        </td>
      </tr>`,
        )
        .join("")
    : `<tr><td colspan="6" class="empty-state">当前清理账本为空，无残留资源记录</td></tr>`;
}

async function refreshFailures() {
  const data = await apiFetch("/api/failures?limit=50");
  const failures = data.failures || [];
  const listEl = document.getElementById("failureList");

  listEl.innerHTML = failures.length
    ? failures
        .map(
          (f) => `
      <div class="list-item ${f.runId === appState.selectedFailureRunId ? "active" : ""}" data-select-failure="${esc(f.runId)}">
        <div class="list-item-head">
          <span class="list-item-title mono">${esc(f.caseId)}</span>
          ${statusPill(f.outcome)}
        </div>
        <div class="small-text">${esc(f.caseName || "")}</div>
        <div class="muted small-text">${esc(formatTime(f.timestamp))} · cleanup: ${esc(f.cleanup)}</div>
      </div>`,
        )
        .join("")
    : `<div class="empty-state">暂无失败取证包</div>`;

  if (
    appState.selectedFailureRunId &&
    failures.some((f) => f.runId === appState.selectedFailureRunId)
  ) {
    await loadFailureDetail(appState.selectedFailureRunId);
  } else if (failures.length > 0 && !appState.selectedFailureRunId) {
    appState.selectedFailureRunId = failures[0].runId;
    await loadFailureDetail(failures[0].runId);
  }
}

async function loadFailureDetail(runId) {
  appState.selectedFailureRunId = runId;
  document.querySelectorAll("[data-select-failure]").forEach((el) => {
    el.classList.toggle("active", el.dataset.selectFailure === runId);
  });

  const panel = document.getElementById("failureDetailPanel");
  try {
    const { report, screenshotUrls } = await apiFetch(
      `/api/failures/${encodeURIComponent(runId)}`,
    );

    const errorsHtml = (report.errors || []).length
      ? report.errors
          .map(
            (e) => `
        <div class="error-box">
          <div class="list-item-head">
            <span class="mono"><strong>${esc(e.stage)}</strong> · ${esc(e.name)} ${e.code ? `[${esc(e.code)}]` : ""}</span>
          </div>
          <div>${esc(e.message)}</div>
          ${e.stack?.length ? `<pre class="error-stack">${esc(e.stack.join("\n"))}</pre>` : ""}
        </div>`,
          )
          .join("")
      : `<div class="muted small-text">无记录错误</div>`;

    const uiEntries = Object.entries(report.uiIssues || {});
    const uiHtml = uiEntries.length
      ? uiEntries
          .map(
            ([role, issues]) => `
        <div class="error-box">
          <div class="mono"><strong>角色: ${esc(role)}</strong> (${issues.length} 条)</div>
          <ul class="small-text">
            ${issues.map((i) => `<li class="mono">${esc(JSON.stringify(i))}</li>`).join("")}
          </ul>
        </div>`,
          )
          .join("")
      : `<div class="muted small-text">无 UI 运行时报错</div>`;

    const tracesHtml = (report.traces || []).length
      ? `
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>角色</th>
              <th>方法</th>
              <th>路径</th>
              <th>HTTP</th>
              <th>业务码</th>
              <th>耗时</th>
            </tr>
          </thead>
          <tbody>
            ${report.traces
              .map(
                (t) => `
              <tr>
                <td class="mono">${esc(t.role)}</td>
                <td class="mono">${esc(t.method)}</td>
                <td class="mono small-text">${esc(t.path)}</td>
                <td class="mono">${esc(t.httpStatus ?? "-")}</td>
                <td class="mono small-text">${esc(t.bizCode ?? "-")} ${t.bizMsg ? `(${esc(t.bizMsg)})` : ""}</td>
                <td class="mono">${esc(formatDuration(t.durationMs))}</td>
              </tr>`,
              )
              .join("")}
          </tbody>
        </table>
      </div>`
      : `<div class="muted small-text">无 HTTP 请求轨迹</div>`;

    const screenshotsHtml = screenshotUrls.length
      ? `<div class="screenshot-grid">
          ${screenshotUrls
            .map(
              (s) => `
            <div class="screenshot-card" data-lightbox-src="${esc(s.url)}" data-lightbox-caption="${esc(s.name)}">
              <img src="${esc(s.url)}" alt="${esc(s.name)}" loading="lazy" />
              <div class="screenshot-caption">${esc(s.name)}</div>
            </div>`,
            )
            .join("")}
        </div>`
      : `<div class="muted small-text">无失败截图</div>`;

    panel.innerHTML = `
      <div class="card-header wrap">
        <div>
          <h2 class="mono">${esc(report.caseId)} ${report.caseName ? `· ${esc(report.caseName)}` : ""}</h2>
          <p class="mono muted small-text">RunID: ${esc(report.runId)} · ${esc(formatTime(report.timestamp))}</p>
        </div>
        <div class="btn-group">
          ${statusPill(report.result?.outcome)}
          ${statusPill(report.result?.cleanup)}
        </div>
      </div>
      ${report.result?.reason ? `<div class="small-text muted">摘要: ${esc(report.result.reason)}</div>` : ""}

      <div class="failure-section">
        <h3>错误详情 (${report.errors?.length ?? 0})</h3>
        ${errorsHtml}
      </div>

      <div class="failure-section">
        <h3>UI 运行时守卫问题</h3>
        ${uiHtml}
      </div>

      <div class="failure-section">
        <h3>失败全页截图 (${screenshotUrls.length})</h3>
        ${screenshotsHtml}
      </div>

      <div class="failure-section">
        <h3>最近脱敏 HTTP 轨迹 (${report.traces?.length ?? 0})</h3>
        ${tracesHtml}
      </div>
    `;
  } catch (err) {
    panel.innerHTML = `<div class="empty-state">加载取证详情失败：${esc(err.message)}</div>`;
  }
}

async function refreshHistory() {
  const data = await apiFetch("/api/runs?limit=50");
  const { runs, stats } = data;
  const passRate = stats.passRate == null ? "-" : `${stats.passRate}%`;
  document.getElementById("historyStatsText").textContent =
    `总计 ${stats.total} 次 · 通过 ${stats.passed} · 失败 ${stats.failed} · 停止 ${stats.stopped} · 通过率 ${passRate}`;

  const tbody = document.getElementById("historyTableBody");
  tbody.innerHTML = runs.length
    ? runs
        .map((r) => {
          const optTags = [];
          if (r.options?.local) optTags.push("--local");
          if (r.options?.direct) optTags.push("--direct");
          if (r.options?.origin) optTags.push(`--origin=${r.options.origin}`);
          return `
        <tr>
          <td>${statusPill(r.status)}</td>
          <td class="mono">${esc(r.plugin)}</td>
          <td class="mono small-text">${r.cases.length ? esc(r.cases.join(", ")) : "全部用例"}</td>
          <td class="mono small-text muted">${esc(optTags.join(" ") || "-")}</td>
          <td class="mono">${esc(formatDuration(r.durationMs))}</td>
          <td class="mono">${r.exitCode ?? "-"}</td>
          <td class="small-text muted">${esc(formatTime(r.startedAt))}</td>
          <td>
            <button class="btn ghost small" data-view-run="${esc(r.id)}">查看日志</button>
          </td>
        </tr>`;
        })
        .join("")
    : `<tr><td colspan="8" class="empty-state">暂无运行历史</td></tr>`;
}

async function openRunLog(runId) {
  try {
    const { run } = await apiFetch(`/api/runs/${encodeURIComponent(runId)}`);
    appState.selectedHistoryRun = run;
    if (run.status === "running") {
      switchView("plugins");
      attachLiveStream(run.id);
      return;
    }
    if (appState.currentView !== "history") {
      switchView("history");
    }
    const card = document.getElementById("historyLogCard");
    card.classList.remove("hidden");
    document.getElementById("historyLogTitle").textContent =
      `运行日志 · ${run.plugin} (${run.status})`;
    document.getElementById("historyLogMeta").textContent =
      `ID: ${run.id} · 开始: ${formatTime(run.startedAt)} · 耗时: ${formatDuration(run.durationMs)} · 退出码: ${run.exitCode ?? "-"}`;
    document.getElementById("historyLogOutput").textContent =
      run.log || "(无输出日志)";
    card.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (err) {
    showToast(`加载日志失败：${err.message}`, "error");
  }
}

async function refreshCurrentView() {
  try {
    await refreshOverview();
    if (appState.currentView === "plugins") await refreshPlugins();
    else if (appState.currentView === "state") await refreshState();
    else if (appState.currentView === "failures") await refreshFailures();
    else if (appState.currentView === "history") await refreshHistory();
    document.getElementById("serverStatus").textContent = "已连接本地服务";
    document.getElementById("serverStatus").style.color = "var(--success)";
  } catch (err) {
    document.getElementById("serverStatus").textContent = "连接异常";
    document.getElementById("serverStatus").style.color = "var(--danger)";
    showToast(`刷新失败：${err.message}`, "error");
  }
}

function bindEvents() {
  document.getElementById("mainNav").addEventListener("click", (e) => {
    const btn = e.target.closest(".nav-item");
    if (btn?.dataset.view) switchView(btn.dataset.view);
  });

  document.getElementById("refreshBtn").addEventListener("click", () => {
    void refreshCurrentView();
  });

  document.getElementById("refreshStateBtn").addEventListener("click", () => {
    void refreshState();
  });

  document.body.addEventListener("click", async (e) => {
    const jumpBtn = e.target.closest("[data-jump]");
    if (jumpBtn) {
      switchView(jumpBtn.dataset.jump);
      return;
    }

    const openPlugin = e.target.closest("[data-open-plugin]");
    if (openPlugin) {
      appState.selectedPluginName = openPlugin.dataset.openPlugin;
      appState.selectedCases.clear();
      switchView("plugins");
      return;
    }

    const selectPlugin = e.target.closest("[data-select-plugin]");
    if (selectPlugin) {
      appState.selectedPluginName = selectPlugin.dataset.selectPlugin;
      appState.selectedCases.clear();
      renderPluginList();
      renderSelectedPluginCases();
      return;
    }

    const openFailure = e.target.closest("[data-open-failure]");
    if (openFailure) {
      appState.selectedFailureRunId = openFailure.dataset.openFailure;
      switchView("failures");
      return;
    }

    const selectFailure = e.target.closest("[data-select-failure]");
    if (selectFailure) {
      void loadFailureDetail(selectFailure.dataset.selectFailure);
      return;
    }

    const viewRun = e.target.closest("[data-view-run]");
    if (viewRun) {
      void openRunLog(viewRun.dataset.viewRun);
      return;
    }

    const unlockBtn = e.target.closest("[data-unlock-run]");
    if (unlockBtn) {
      const run = unlockBtn.dataset.unlockRun;
      const force = unlockBtn.dataset.force === "true";
      const ok = window.confirm(
        force
          ? `确认强制解锁（--force）该运行的账号锁？若存在未清理账本可能导致脏数据。\n\n${run}`
          : `确认安全解锁该运行的账号锁？\n\n${run}`,
      );
      if (!ok) return;
      try {
        const res = await apiFetch("/api/state/unlock", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ run, force }),
        });
        showToast(`已释放 ${res.released} 个账号锁`, "success");
        void refreshState();
        void refreshOverview();
      } catch (err) {
        showToast(`解锁失败：${err.message}`, "error");
      }
      return;
    }

    const purgeBtn = e.target.closest("[data-purge-marker]");
    if (purgeBtn) {
      const marker = purgeBtn.dataset.purgeMarker;
      const ok = window.confirm(
        `确认远端测试资源已清理完毕，并从账本中删除 marker？\n\n${marker}`,
      );
      if (!ok) return;
      try {
        const res = await apiFetch("/api/state/purge", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ marker }),
        });
        showToast(`已清除 ${res.deleted} 条账本记录`, "success");
        void refreshState();
        void refreshOverview();
      } catch (err) {
        showToast(`Purge 失败：${err.message}`, "error");
      }
      return;
    }

    const lightboxTrigger = e.target.closest("[data-lightbox-src]");
    if (lightboxTrigger) {
      document.getElementById("lightboxImg").src = lightboxTrigger.dataset.lightboxSrc;
      document.getElementById("lightboxCaption").textContent =
        lightboxTrigger.dataset.lightboxCaption || "";
      document.getElementById("lightbox").classList.remove("hidden");
    }
  });

  document.getElementById("caseSearchInput").addEventListener("input", () => {
    renderSelectedPluginCases();
  });
  document.getElementById("caseModeFilter").addEventListener("change", () => {
    renderSelectedPluginCases();
  });

  document.getElementById("selectAllCases").addEventListener("change", (e) => {
    const plugin = appState.plugins.find((p) => p.name === appState.selectedPluginName);
    const filtered = getFilteredCases(plugin);
    if (e.target.checked) {
      filtered.forEach((c) => appState.selectedCases.add(c.id));
    } else {
      filtered.forEach((c) => appState.selectedCases.delete(c.id));
    }
    renderSelectedPluginCases();
  });

  document.getElementById("pluginCasesBody").addEventListener("change", (e) => {
    if (!e.target.classList.contains("case-checkbox")) return;
    const id = e.target.dataset.caseId;
    if (e.target.checked) appState.selectedCases.add(id);
    else appState.selectedCases.delete(id);
    renderSelectedPluginCases();
  });

  document.getElementById("optProfile").addEventListener("change", (e) => {
    if (e.target.value) applyProfileToInputs(e.target.value);
  });

  document.getElementById("saveProfileBtn").addEventListener("click", async () => {
    const currentName = document.getElementById("optProfile").value || "local";
    const name = window.prompt("输入要保存的环境预设名称（保存到 actorproof.local.json）：", currentName);
    if (!name || !name.trim()) return;
    const trimmed = name.trim();
    try {
      await apiFetch("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: trimmed,
          profile: {
            local: document.getElementById("optLocal").checked,
            direct: document.getElementById("optDirect").checked,
            origin: document.getElementById("optOrigin").value.trim() || undefined,
            uiOrigin: document.getElementById("optUiOrigin").value.trim() || undefined,
            apiPrefix: document.getElementById("optApiPrefix").value.trim() || undefined,
          },
        }),
      });
      await refreshProfiles();
      document.getElementById("optProfile").value = trimmed;
      showToast(`环境预设 "${trimmed}" 已保存`, "success");
    } catch (err) {
      showToast(`保存预设失败：${err.message}`, "error");
    }
  });

  document.getElementById("runAllBtn").addEventListener("click", () => {
    if (!appState.selectedPluginName) return;
    void triggerRun(appState.selectedPluginName, [], collectRunOptions());
  });

  document.getElementById("runSelectedBtn").addEventListener("click", () => {
    if (!appState.selectedPluginName || appState.selectedCases.size === 0) return;
    void triggerRun(
      appState.selectedPluginName,
      [...appState.selectedCases],
      collectRunOptions(),
    );
  });

  document.getElementById("stopRunBtn").addEventListener("click", async () => {
    if (!appState.activeRunId) return;
    try {
      await apiFetch(`/api/runs/${encodeURIComponent(appState.activeRunId)}/stop`, {
        method: "POST",
      });
      showToast("已发送停止信号", "info");
    } catch (err) {
      showToast(`停止失败：${err.message}`, "error");
    }
  });

  document.getElementById("copyLogBtn").addEventListener("click", async () => {
    const text = document.getElementById("liveTerminal").textContent || "";
    try {
      await navigator.clipboard.writeText(text);
      showToast("日志已复制到剪贴板", "success");
    } catch {
      showToast("复制失败，请手动选中复制", "error");
    }
  });

  document.getElementById("clearLogBtn").addEventListener("click", () => {
    document.getElementById("liveTerminal").textContent = "";
  });

  document.getElementById("closeHistoryLogBtn").addEventListener("click", () => {
    document.getElementById("historyLogCard").classList.add("hidden");
  });

  document.getElementById("rerunHistoryBtn").addEventListener("click", () => {
    const run = appState.selectedHistoryRun;
    if (!run) return;
    switchView("plugins");
    void triggerRun(run.plugin, run.cases, run.options || {});
  });

  document.getElementById("closeLightboxBtn").addEventListener("click", () => {
    document.getElementById("lightbox").classList.add("hidden");
  });
  document.getElementById("lightbox").addEventListener("click", (e) => {
    if (e.target.id === "lightbox") {
      document.getElementById("lightbox").classList.add("hidden");
    }
  });

  const autoToggle = document.getElementById("autoRefreshToggle");
  const startTimer = () => {
    if (appState.refreshTimer) clearInterval(appState.refreshTimer);
    if (!autoToggle.checked) return;
    appState.refreshTimer = setInterval(() => {
      if (document.hidden) return;
      if (appState.currentView === "overview") void refreshOverview();
      else if (appState.currentView === "state") void refreshState();
      else if (appState.currentView === "history") void refreshHistory();
    }, 5000);
  };
  autoToggle.addEventListener("change", startTimer);
  startTimer();
}

bindEvents();
void refreshCurrentView();
