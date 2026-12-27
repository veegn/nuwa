export interface AgentToolPillState {
  id: string;
  label: string;
  state: "active" | "done";
}

export interface AgentReferenceCardItem {
  id: string;
  provider: string;
  title: string;
  author?: string;
  license: string;
  attribution: string;
  thumbnailUrl: string;
  supportsKitbash: boolean;
}

export interface AgentArtifactAction {
  label: string;
  href?: string;
  testId?: string;
  disabled?: boolean;
  onClick?: () => void;
}

export interface AgentRegressionNotice {
  title: string;
  detail: string;
  bestLabel: string;
  isViewingBest: boolean;
  onRollback: () => void;
  onCompare?: () => void;
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Lightweight, XSS-safe Markdown-to-HTML formatter for Agent replies (`**bold**`, `` `code` ``, bullet lists).
 */
export function formatAgentMarkdown(raw: string): string {
  const escaped = escapeHtml(raw.trim());
  const formatInline = (line: string): string =>
    line
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

  const lines = escaped.split(/\r?\n/);
  const htmlParts: string[] = [];
  let inList = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^[-*•]\s+/.test(trimmed)) {
      if (!inList) {
        htmlParts.push('<ul class="chat-reply-list">');
        inList = true;
      }
      htmlParts.push(`<li>${formatInline(trimmed.replace(/^[-*•]\s+/, ""))}</li>`);
    } else {
      if (inList) {
        htmlParts.push("</ul>");
        inList = false;
      }
      if (trimmed) {
        htmlParts.push(`<p>${formatInline(trimmed)}</p>`);
      }
    }
  }
  if (inList) htmlParts.push("</ul>");
  return htmlParts.join("");
}

export function createUserBubbleElement(text: string, tags: string[] = []): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "chat-msg user";

  const bubble = document.createElement("div");
  bubble.className = "chat-user-bubble";
  bubble.textContent = text;
  wrap.appendChild(bubble);

  if (tags.length > 0) {
    const tagsRow = document.createElement("div");
    tagsRow.className = "chat-user-tags";
    for (const tag of tags) {
      const span = document.createElement("span");
      span.className = "chat-user-tag";
      span.textContent = tag;
      tagsRow.appendChild(span);
    }
    wrap.appendChild(tagsRow);
  }
  return wrap;
}

export interface AgentTurnView {
  el: HTMLElement;
  setJobId: (jobId: string) => void;
  setReply: (markdownText: string) => void;
  ensureRunCard: (title: string, initialViewMode?: "code" | "log") => void;
  setRunTitle: (title: string) => void;
  setRunDot: (state: "running" | "done" | "error") => void;
  setTimer: (text: string) => void;
  setStep: (stepKey: "route" | "code" | "compile" | "qa" | "done") => void;
  upsertToolPill: (id: string, label: string, state: "active" | "done") => void;
  setParts: (parts?: string[]) => void;
  appendLog: (stage: string, message: string) => void;
  clearLogs: () => void;
  setCode: (codeText: string) => void;
  setViewMode: (mode: "code" | "log") => void;
  getHasReceivedCode: () => boolean;
  setThought: (thoughtText: string) => void;
  addSnapshot: (url: string, label: string, onClick?: () => void) => void;
  getHitlSlot: () => HTMLElement;
  clearHitlSlot: () => void;
  renderReferences: <T extends AgentReferenceCardItem>(
    items: T[],
    getSelectedId: () => string | null,
    onPick: (item: T) => void,
    resolveUrl?: (url: string) => string,
    onPreview?: (item: T) => void,
  ) => void;
  renderArtifacts: (actions: AgentArtifactAction[], noteText?: string) => void;
  renderRegressionBanner: (notice: AgentRegressionNotice | null) => void;
  renderSuggestions: (
    items: Array<{ label: string; prompt: string }>,
    onPick: (prompt: string) => void,
  ) => void;
}

/**
 * Create a structured Assistant Turn Card inside `#agent-chat-thread`.
 */
export function createAssistantTurnView(initialReply = ""): AgentTurnView {
  const el = document.createElement("div");
  el.className = "chat-msg assistant";

  const head = document.createElement("div");
  head.className = "chat-assistant-head";
  head.innerHTML = `<span class="chat-agent-avatar">N</span><span>Nuwa 3D Agent</span><button class="job-id-pill hidden" type="button" data-role="job-id" data-testid="chat-job-id" title="点击复制完整 Job ID"></button>`;
  el.appendChild(head);
  const jobIdPillEl = head.querySelector('[data-role="job-id"]') as HTMLButtonElement;
  let boundJobId = "";
  jobIdPillEl.addEventListener("click", () => {
    if (!boundJobId) return;
    void navigator.clipboard?.writeText(boundJobId).catch(() => undefined);
    jobIdPillEl.classList.add("copied");
    jobIdPillEl.textContent = `✓ 已复制 ${boundJobId}`;
    window.setTimeout(() => {
      jobIdPillEl.classList.remove("copied");
      jobIdPillEl.textContent = boundJobId;
    }, 1200);
  });

  const card = document.createElement("div");
  card.className = "chat-assistant-card";
  el.appendChild(card);

  const replyEl = document.createElement("div");
  replyEl.className = "chat-reply-text";
  if (initialReply) {
    replyEl.innerHTML = formatAgentMarkdown(initialReply);
  } else {
    replyEl.classList.add("hidden");
  }
  card.appendChild(replyEl);

  // Collapsible Agent execution block (hidden until attached to a job)
  const runCard = document.createElement("div");
  runCard.className = "chat-agent-run hidden";
  runCard.dataset.testid = "live-process-panel";
  card.appendChild(runCard);

  const runHeader = document.createElement("div");
  runHeader.className = "chat-run-header";
  runHeader.innerHTML = `
    <div class="chat-run-title-row">
      <span class="live-dot"></span>
      <span class="chat-run-title-text">准备中...</span>
    </div>
    <div class="chat-run-actions">
      <span class="live-timer">00:00</span>
      <button class="btn-link" type="button" data-role="toggle-view">日志</button>
      <button class="btn-icon-xs" type="button" data-role="toggle-collapse" title="展开/折叠详情">–</button>
    </div>
  `;
  runCard.appendChild(runHeader);

  const runBody = document.createElement("div");
  runBody.className = "chat-run-body";
  runCard.appendChild(runBody);

  const stepperEl = document.createElement("div");
  stepperEl.className = "live-stepper";
  stepperEl.innerHTML = `
    <span class="step-pill" data-step="route">1.路由</span>
    <span class="step-pill" data-step="code">2.脚本</span>
    <span class="step-pill" data-step="compile">3.编译</span>
    <span class="step-pill" data-step="qa">4.自检</span>
    <span class="step-pill" data-step="done">5.交付</span>
  `;
  runBody.appendChild(stepperEl);

  const toolPillsEl = document.createElement("div");
  toolPillsEl.className = "chat-tool-pills hidden";
  runBody.appendChild(toolPillsEl);

  const partsRowEl = document.createElement("div");
  partsRowEl.className = "live-parts-row hidden";
  runBody.appendChild(partsRowEl);

  const consoleWrap = document.createElement("div");
  consoleWrap.className = "chat-run-console";
  const codeEl = document.createElement("pre");
  codeEl.className = "live-code";
  codeEl.dataset.testid = "live-code";
  codeEl.textContent = "# 等待 Agent 生成 Sculta-Pipe 脚本...";
  const logEl = document.createElement("ul");
  logEl.className = "live-log hidden";
  logEl.dataset.testid = "live-log";
  consoleWrap.appendChild(codeEl);
  consoleWrap.appendChild(logEl);
  runBody.appendChild(consoleWrap);

  const thoughtEl = document.createElement("div");
  thoughtEl.className = "live-thought hidden";
  runBody.appendChild(thoughtEl);

  const snapshotsEl = document.createElement("div");
  snapshotsEl.className = "live-snapshots hidden";
  runBody.appendChild(snapshotsEl);

  const refsEl = document.createElement("div");
  refsEl.className = "chat-ref-cards hidden";
  card.appendChild(refsEl);

  const hitlSlotEl = document.createElement("div");
  hitlSlotEl.className = "chat-hitl-box hidden";
  hitlSlotEl.dataset.testid = "hitl-gate-card";
  card.appendChild(hitlSlotEl);

  const regressionEl = document.createElement("div");
  regressionEl.className = "chat-regression-banner hidden";
  regressionEl.dataset.testid = "regression-banner";
  card.appendChild(regressionEl);

  const artifactsRow = document.createElement("div");
  artifactsRow.className = "chat-artifacts-row hidden";
  card.appendChild(artifactsRow);

  const attributionEl = document.createElement("div");
  attributionEl.className = "attribution-note hidden";
  card.appendChild(attributionEl);

  const suggestionsRow = document.createElement("div");
  suggestionsRow.className = "chat-suggestions-row hidden";
  card.appendChild(suggestionsRow);

  const dotEl = runHeader.querySelector(".live-dot") as HTMLElement;
  const titleEl = runHeader.querySelector(".chat-run-title-text") as HTMLElement;
  const timerEl = runHeader.querySelector(".live-timer") as HTMLElement;
  const toggleViewBtn = runHeader.querySelector('[data-role="toggle-view"]') as HTMLButtonElement;
  const toggleCollapseBtn = runHeader.querySelector('[data-role="toggle-collapse"]') as HTMLButtonElement;

  let currentView: "code" | "log" = "code";
  let hasReceivedCode = false;
  const addedSnapshotUrls = new Set<string>();
  const toolPillMap = new Map<string, HTMLElement>();

  const setViewMode = (mode: "code" | "log") => {
    currentView = mode;
    codeEl.classList.toggle("hidden", mode !== "code");
    logEl.classList.toggle("hidden", mode !== "log");
    toggleViewBtn.textContent = mode === "code" ? "日志" : "代码";
  };

  toggleViewBtn.addEventListener("click", () => {
    setViewMode(currentView === "code" ? "log" : "code");
  });

  toggleCollapseBtn.addEventListener("click", () => {
    const collapsed = runCard.classList.toggle("collapsed");
    toggleCollapseBtn.textContent = collapsed ? "+" : "–";
  });

  return {
    el,
    setJobId(jobId: string) {
      boundJobId = jobId.trim();
      if (!boundJobId) {
        jobIdPillEl.classList.add("hidden");
        return;
      }
      jobIdPillEl.textContent = boundJobId;
      jobIdPillEl.classList.remove("hidden");
    },
    setReply(markdownText: string) {
      if (!markdownText.trim()) {
        replyEl.classList.add("hidden");
        return;
      }
      replyEl.classList.remove("hidden");
      replyEl.innerHTML = formatAgentMarkdown(markdownText);
    },
    ensureRunCard(title: string, initialViewMode: "code" | "log" = "code") {
      if (runCard.classList.contains("hidden")) {
        runCard.classList.remove("hidden", "collapsed");
        toggleCollapseBtn.textContent = "–";
        titleEl.textContent = title;
        setViewMode(initialViewMode);
      }
    },
    setRunTitle(title: string) {
      titleEl.textContent = title;
    },
    setRunDot(state: "running" | "done" | "error") {
      dotEl.className = state === "running" ? "live-dot" : `live-dot ${state}`;
    },
    setTimer(text: string) {
      timerEl.textContent = text;
    },
    setStep(stepKey) {
      const order = ["route", "code", "compile", "qa", "done"];
      const targetIdx = order.indexOf(stepKey);
      stepperEl.querySelectorAll<HTMLElement>(".step-pill").forEach((pill) => {
        const idx = order.indexOf(pill.dataset.step || "");
        pill.classList.toggle("done", idx >= 0 && (idx < targetIdx || stepKey === "done"));
        pill.classList.toggle("active", idx === targetIdx && stepKey !== "done");
      });
    },
    upsertToolPill(id: string, label: string, state: "active" | "done") {
      toolPillsEl.classList.remove("hidden");
      let pill = toolPillMap.get(id);
      if (!pill) {
        pill = document.createElement("span");
        toolPillMap.set(id, pill);
        toolPillsEl.appendChild(pill);
      }
      pill.className = `tool-pill ${state}`;
      pill.textContent = `${state === "done" ? "✓" : "◌"} ${label}`;
    },
    setParts(parts?: string[]) {
      if (!parts || parts.length === 0) return;
      partsRowEl.classList.remove("hidden");
      partsRowEl.innerHTML = "";
      for (const p of parts.slice(0, 14)) {
        const span = document.createElement("span");
        span.className = "part-chip";
        span.textContent = p;
        partsRowEl.appendChild(span);
      }
    },
    appendLog(stage: string, message: string) {
      const li = document.createElement("li");
      li.innerHTML = `<span class="log-stage">[${escapeHtml(stage)}]</span>${escapeHtml(message)}`;
      logEl.appendChild(li);
      consoleWrap.scrollTop = consoleWrap.scrollHeight;
    },
    clearLogs() {
      logEl.innerHTML = "";
    },
    setCode(codeText: string) {
      hasReceivedCode = true;
      codeEl.textContent = codeText;
      consoleWrap.scrollTop = consoleWrap.scrollHeight;
    },
    setViewMode,
    getHasReceivedCode: () => hasReceivedCode,
    setThought(thoughtText: string) {
      if (!thoughtText.trim()) {
        thoughtEl.classList.add("hidden");
        return;
      }
      thoughtEl.classList.remove("hidden");
      thoughtEl.textContent = thoughtText.slice(-220);
    },
    addSnapshot(url: string, label: string, onClick?: () => void) {
      if (addedSnapshotUrls.has(url)) return;
      addedSnapshotUrls.add(url);
      snapshotsEl.classList.remove("hidden");
      const a = document.createElement("a");
      a.className = "snap-card";
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.innerHTML = `<img src="${escapeHtml(url)}" alt="${escapeHtml(label)}" /><span>${escapeHtml(label)}</span>`;
      if (onClick) {
        a.addEventListener("click", (ev) => {
          ev.preventDefault();
          onClick();
        });
      }
      snapshotsEl.appendChild(a);
    },
    getHitlSlot: () => hitlSlotEl,
    clearHitlSlot() {
      hitlSlotEl.classList.add("hidden");
      hitlSlotEl.innerHTML = "";
    },
    renderReferences<T extends AgentReferenceCardItem>(
      items: T[],
      getSelectedId: () => string | null,
      onPick: (item: T) => void,
      resolveUrl?: (url: string) => string,
      onPreview?: (item: T) => void,
    ) {
      refsEl.innerHTML = "";
      if (items.length === 0) {
        refsEl.classList.add("hidden");
        return;
      }
      refsEl.classList.remove("hidden");
      const refreshSelection = () => {
        const cur = getSelectedId();
        refsEl.querySelectorAll<HTMLElement>(".ref-card").forEach((node) => {
          node.classList.toggle("selected", node.dataset.refId === cur);
        });
      };
      for (const item of items) {
        const div = document.createElement("div");
        div.className = "ref-card";
        div.dataset.refId = item.id;
        div.title = item.attribution;
        const badgeTag =
          item.provider === "image-llm"
            ? "AI 4-View"
            : item.provider === "custom-url"
              ? "Image Ref"
              : `${item.license}${item.supportsKitbash ? " · GLB" : ""}`;
        const providerTag =
          item.provider === "image-llm" ? item.author || "AI Image" : item.provider;
        const rawThumb = item.thumbnailUrl || "";
        const thumbUrl = rawThumb && resolveUrl ? resolveUrl(rawThumb) : rawThumb;
        div.innerHTML = `
          <button class="ref-zoom-btn" type="button" data-role="zoom-ref" title="查看大图">🔍 看大图</button>
          <img src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(item.title)}" loading="lazy" />
          <div class="ref-card-meta">
            <div class="ref-card-title">${escapeHtml(item.title)}</div>
            <div class="ref-card-sub">
              <span class="ref-license-tag">${escapeHtml(badgeTag)}</span>
              <span>${escapeHtml(providerTag)}</span>
            </div>
          </div>
        `;
        const zoomBtn = div.querySelector<HTMLButtonElement>('[data-role="zoom-ref"]');
        if (zoomBtn) {
          zoomBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            if (onPreview) onPreview(item);
            else if (thumbUrl) window.open(thumbUrl, "_blank", "noopener,noreferrer");
          });
        }
        div.addEventListener("click", () => {
          onPick(item);
          refreshSelection();
        });
        refsEl.appendChild(div);
      }
      refreshSelection();
    },
    renderArtifacts(actions: AgentArtifactAction[], noteText?: string) {
      artifactsRow.innerHTML = "";
      if (actions.length === 0) {
        artifactsRow.classList.add("hidden");
      } else {
        artifactsRow.classList.remove("hidden");
        for (const item of actions) {
          if (item.href) {
            const a = document.createElement("a");
            a.href = item.href;
            a.target = "_blank";
            a.rel = "noopener noreferrer";
            a.textContent = item.label;
            if (item.testId) a.dataset.testid = item.testId;
            artifactsRow.appendChild(a);
          } else {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.textContent = item.label;
            if (item.testId) btn.dataset.testid = item.testId;
            if (item.disabled) btn.disabled = true;
            if (item.onClick) btn.addEventListener("click", item.onClick);
            artifactsRow.appendChild(btn);
          }
        }
      }
      if (noteText) {
        attributionEl.classList.remove("hidden");
        attributionEl.textContent = noteText;
      } else {
        attributionEl.classList.add("hidden");
      }
    },
    renderRegressionBanner(notice: AgentRegressionNotice | null) {
      regressionEl.innerHTML = "";
      if (!notice) {
        regressionEl.classList.add("hidden");
        return;
      }
      regressionEl.classList.remove("hidden");
      const headEl = document.createElement("div");
      headEl.className = "regression-banner-title";
      headEl.textContent = notice.title;
      const detailEl = document.createElement("div");
      detailEl.className = "regression-banner-detail";
      detailEl.textContent = notice.detail;
      const actionsEl = document.createElement("div");
      actionsEl.className = "regression-banner-actions";

      const rollbackBtn = document.createElement("button");
      rollbackBtn.type = "button";
      rollbackBtn.className = notice.isViewingBest
        ? "btn-regression-rollback active"
        : "btn-regression-rollback";
      rollbackBtn.dataset.testid = "btn-rollback-best";
      rollbackBtn.disabled = notice.isViewingBest;
      rollbackBtn.textContent = notice.isViewingBest
        ? `✓ 当前正在使用最佳版本 (${notice.bestLabel})`
        : `↩ 切回最佳版本 (${notice.bestLabel})`;
      rollbackBtn.addEventListener("click", notice.onRollback);
      actionsEl.appendChild(rollbackBtn);

      if (notice.onCompare) {
        const cmpBtn = document.createElement("button");
        cmpBtn.type = "button";
        cmpBtn.className = "btn-regression-compare";
        cmpBtn.dataset.testid = "btn-regression-compare";
        cmpBtn.textContent = "⚖️ 对比差异";
        cmpBtn.addEventListener("click", notice.onCompare);
        actionsEl.appendChild(cmpBtn);
      }

      regressionEl.appendChild(headEl);
      regressionEl.appendChild(detailEl);
      regressionEl.appendChild(actionsEl);
    },
    renderSuggestions(items, onPick) {
      suggestionsRow.innerHTML = "";
      if (items.length === 0) {
        suggestionsRow.classList.add("hidden");
        return;
      }
      suggestionsRow.classList.remove("hidden");
      for (const s of items) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "chat-suggest-chip";
        btn.textContent = s.label;
        btn.title = s.prompt;
        btn.addEventListener("click", () => onPick(s.prompt));
        suggestionsRow.appendChild(btn);
      }
    },
  };
}
