// All model/user strings are rendered as text or escaped HTML, never executed.
const aiUi = { selectedId: null, timer: null };
const aiStatus = {
  queued: "等待开始",
  planning: "生成计划",
  validating: "校验计划",
  executing: "执行测试",
  analyzing: "分析结果",
  completed: "已完成",
  blocked: "已阻塞",
  failed: "任务失败",
  cancelled: "已取消",
};
const aiDone = (status) =>
  ["completed", "blocked", "failed", "cancelled"].includes(status);
const aiEscape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
async function aiFetch(url, options) {
  const res = await fetch(url, options);
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}
function aiRender(task) {
  const e = aiEscape;
  const analysis = task.analysis;
  const verdict = { passed: "通过", failed: "未通过", blocked: "阻塞" }[
    analysis?.verdict
  ];
  document
    .getElementById("aiCancel")
    .classList.toggle("hidden", aiDone(task.status));
  document.getElementById("aiTaskDetail").innerHTML = `
    <h3>${e(aiStatus[task.status])}${verdict ? ` · ${e(verdict)}` : ""}</h3>
    <p>${e(task.requirement)}</p>
    <p class="muted small-text">任务 ${e(task.id)} · ${task.mode === "demo" ? "规则演示，无模型调用" : "AI 模型"} · ${e(task.contextVersion)}</p>
    <p class="muted small-text">${task.events.map((s) => e(aiStatus[s.status])).join(" → ")}</p>
    ${task.error ? `<p class="ai-error">${e(task.error)}</p>` : ""}
    ${
      task.plan
        ? `<h3>生成的测试计划</h3><p>${e(task.plan.title)}</p>
      ${task.plan.assumptions.map((s) => `<p class="muted">假设：${e(s)}</p>`).join("")}
      ${task.plan.blockers.map((s) => `<p class="ai-error">阻塞：${e(s)}</p>`).join("")}
      <ol>${task.plan.steps.map((s) => `<li>${e(s.role)} · ${e(s.action)}${s.expected ? ` · 预期 ${e(s.expected)}` : ""}</li>`).join("")}</ol>`
        : ""
    }
    ${
      task.execution
        ? `<h3>执行证据</h3><p>运行 ${e(task.execution.result.runId)} · ${e(task.execution.result.outcome)} · 清理 ${e(task.execution.result.cleanup)}</p>
      <div class="table-wrap"><table class="data-table"><thead><tr><th>步骤</th><th>动作 / 角色</th><th>预期</th><th>实际</th><th>状态</th></tr></thead><tbody>
      ${task.execution.steps.map((s) => `<tr id="${e(s.evidenceId)}"><td>${e(s.id)}</td><td>${e(s.action)} / ${e(s.role)}</td><td>${e(s.expected ?? "—")}</td><td>${e(s.actual ?? "—")}</td><td>${e(s.status)}</td></tr>`).join("")}
      </tbody></table></div><p id="${e(task.execution.cleanupEvidenceId)}">清理证据：剩余资源 ${e(task.execution.remainingResources)} · ${e(task.execution.result.cleanup)}</p>`
        : ""
    }
    ${
      analysis
        ? `<h3>结果分析</h3><p>${e(analysis.summary)}</p>
      <ul>${analysis.findings.map((f) => `<li>${e(f.message)} ${f.evidenceIds.map((id) => `<a href="#${e(id)}">[证据]</a>`).join(" ")}</li>`).join("")}</ul>
      ${analysis.modelCommentary ? `<h3>AI 证据解读（不改变断言判定）</h3><p>${e(analysis.modelCommentary.summary)}</p><p>${analysis.modelCommentary.evidenceIds.map((id) => `<a href="#${e(id)}">${e(id)}</a>`).join(" · ")}</p>` : ""}
      ${analysis.modelWarning ? `<p class="ai-error">${e(analysis.modelWarning)}</p>` : ""}
      <ul class="muted">${analysis.limitations.map((s) => `<li>${e(s)}</li>`).join("")}</ul>`
        : ""
    }
    <p><a href="/api/ai/tasks/${e(task.id)}" target="_blank" rel="noopener">查看完整 JSON 报告</a></p>`;
}
async function aiHistory() {
  const { tasks } = await aiFetch("/api/ai/tasks");
  document.getElementById("aiTaskHistory").innerHTML =
    tasks
      .map(
        (t) =>
          `<button class="btn secondary ai-history-item" type="button" data-ai-task="${aiEscape(t.id)}">${aiEscape(aiStatus[t.status])} · ${aiEscape(t.requirement)} · ${aiEscape(new Date(t.createdAt).toLocaleString())}</button>`,
      )
      .join("") || "暂无任务";
}
async function aiSelect(id) {
  clearTimeout(aiUi.timer);
  aiUi.selectedId = id;
  try {
    const { task } = await aiFetch(`/api/ai/tasks/${encodeURIComponent(id)}`);
    if (aiUi.selectedId !== id) return;
    aiRender(task);
    if (!aiDone(task.status))
      aiUi.timer = setTimeout(() => void aiSelect(id), 500);
    else await aiHistory();
  } catch (err) {
    document.getElementById("aiRequestStatus").textContent = err.message;
  }
}
async function aiInit() {
  try {
    const context = await aiFetch("/api/ai/context");
    document.getElementById("aiModelStatus").textContent =
      context.modelAvailable
        ? "模型已配置；自由文本将发送到服务端配置的模型服务。"
        : "模型未配置，可直接体验规则演示。";
    document.querySelector('#aiMode option[value="model"]').disabled =
      !context.modelAvailable;
    document.getElementById("aiRequirement").value =
      context.demoRequirements[1];
    const examples = document.getElementById("aiExamples");
    context.demoRequirements.forEach((requirement, i) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn secondary small";
      button.textContent = ["两人审批", "审批与隐私隔离", "提交后状态"][i];
      button.addEventListener("click", () => {
        document.getElementById("aiRequirement").value = requirement;
      });
      examples.appendChild(button);
    });
    await aiHistory();
  } catch (err) {
    document.getElementById("aiRequestStatus").textContent = err.message;
  }
}
document
  .getElementById("aiTaskForm")
  .addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = document.getElementById("aiSubmit");
    submit.disabled = true;
    document.getElementById("aiRequestStatus").textContent = "正在创建任务…";
    try {
      const { task } = await aiFetch("/api/ai/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requirement: document.getElementById("aiRequirement").value,
          mode: document.getElementById("aiMode").value,
        }),
      });
      document.getElementById("aiRequestStatus").textContent = "任务已创建";
      await aiSelect(task.id);
      await aiHistory();
    } catch (err) {
      document.getElementById("aiRequestStatus").textContent = err.message;
    } finally {
      submit.disabled = false;
    }
  });
document.getElementById("aiCancel").addEventListener("click", async () => {
  if (!aiUi.selectedId) return;
  try {
    await aiFetch(
      `/api/ai/tasks/${encodeURIComponent(aiUi.selectedId)}/cancel`,
      { method: "POST" },
    );
    await aiSelect(aiUi.selectedId);
  } catch (err) {
    document.getElementById("aiRequestStatus").textContent = err.message;
  }
});
document.getElementById("aiTaskHistory").addEventListener("click", (event) => {
  const button = event.target.closest("[data-ai-task]");
  if (button) void aiSelect(button.dataset.aiTask);
});
void aiInit();
