/* Runtime tools: image-gen__run_model and image-gen__get_generation_result.
   Reports and temporary generation tickets use the site's shared app-data store. */
(() => {
  const dialog = document.getElementById("insightsDialog");
  const scopes = document.getElementById("insightsScopes");
  const content = document.getElementById("insightsContent");
  const reportsCollection = "trend_insights_reports";
  const jobsCollection = "trend_insights_jobs";
  const shared = { scope: "shared" };
  const requests = new Map();
  const attempts = new Map();
  const runtimeVersion = 2;
  let selectedScope = "all";
  let activeReport;
  let requestNumber = 0;

  function escapeHTML(value) {
    const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return String(value ?? "").replace(/[&<>"']/g, character => entities[character]);
  }

  function plainText(value) {
    return new DOMParser().parseFromString(String(value ?? ""), "text/html").body.textContent.trim();
  }

  function canonicalJSON(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJSON(value[key])}`).join(",")}}`;
    }
    return JSON.stringify(value);
  }

  async function fingerprintFor(board, config) {
    const bytes = new TextEncoder().encode(canonicalJSON({ board, config, runtimeVersion }));
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  }

  async function fetchJSON(path) {
    const response = await fetch(path, { cache: "no-store" });
    if (!response.ok) throw new Error(`Unable to load ${path}. Please try again.`);
    return response.json();
  }

  function validateBoard(board) {
    if (![board.categories, board.trends, board.products].every(Array.isArray)) {
      throw new Error("The latest board data could not be read.");
    }
    const categories = new Set(board.categories.map(category => category.id));
    const trends = new Map(board.trends.map(trend => [trend.id, trend.category]));
    const ids = new Set();
    for (const product of board.products) {
      if (!product.id || ids.has(product.id) || !categories.has(product.category) || trends.get(product.trend) !== product.category) {
        throw new Error("A product on the latest board has an invalid category, trend or ID.");
      }
      ids.add(product.id);
    }
  }

  function analysisBoard(board) {
    return {
      categories: board.categories.map(category => ({ id: category.id, name: plainText(category.name) })),
      trends: board.trends.map(trend => ({ id: trend.id, category: trend.category, name: plainText(trend.name), summary: plainText(trend.summary) })),
      products: board.products.map(product => ({
        id: product.id,
        category: product.category,
        trend: product.trend,
        brand: plainText(product.brand),
        name: plainText(product.name),
        features: (product.features || []).map(plainText),
        sales: plainText(product.sales),
        source: product.source || null,
        captions: (Array.isArray(product.media) ? product.media : [product.media]).filter(Boolean).map(media => plainText(media.alt)).filter(Boolean)
      }))
    };
  }

  function validateReport(report, board) {
    const products = new Map(board.products.map(product => [product.id, product]));
    const sections = [["all", report?.overall], ...board.categories.map(category => [category.id, report?.categories?.[category.id]])];
    const text = value => typeof value === "string" && value.trim().length > 0 && value.length < 5000;
    for (const [scope, section] of sections) {
      const available = scope === "all" ? board.products.length : board.products.filter(product => product.category === scope).length;
      if (!section || !text(section.title) || !text(section.summary) || !Array.isArray(section.themes)) {
        throw new Error("The generated report is incomplete. Please try again.");
      }
      if ((available > 0 && !section.themes.length) || section.themes.length > (scope === "all" ? 5 : 3)) {
        throw new Error("The generated report has an invalid section. Please try again.");
      }
      for (const theme of section.themes) {
        if (![theme.title, theme.summary, theme.implication].every(text) || !Array.isArray(theme.evidence) || theme.evidence.length < 1 || theme.evidence.length > 8) {
          throw new Error("A generated insight is missing its supporting examples. Please try again.");
        }
        const seen = new Set();
        theme.evidence = theme.evidence.filter(example => {
          const product = products.get(example.product);
          if (!product || seen.has(example.product) || !Number.isInteger(example.feature) || !product.features?.[example.feature] || (scope !== "all" && product.category !== scope)) {
            return false;
          }
          example.detail = plainText(product.features[example.feature]);
          seen.add(example.product);
          return true;
        });
        if (!theme.evidence.length) throw new Error("A generated insight could not be matched to product evidence. Please try again.");
      }
    }
    return report;
  }

  function applyEditorialStructure(report, board, config) {
    for (const hierarchy of config.hierarchies || []) {
      const section = report.categories[hierarchy.category];
      if (!section) continue;
      const products = board.products.filter(product => product.category === hierarchy.category);
      const parentIds = new Set(products.filter(product => hierarchy.parentTrends.includes(product.trend)).map(product => product.id));
      const childIds = new Set(products.filter(product => hierarchy.childTrends.includes(product.trend)).map(product => product.id));
      if (!parentIds.size || !childIds.size) continue;
      const subordinate = section.themes.filter(theme => theme.evidence.every(example => childIds.has(example.product)));
      const parent = section.themes.find(theme => theme.evidence.some(example => parentIds.has(example.product)));
      if (!subordinate.length) continue;
      if (!parent) throw new Error("The AI report did not follow the editorial grouping. Please try again.");
      if (!parent.evidence.some(example => childIds.has(example.product))) {
        parent.evidence = [...parent.evidence.slice(0, 3), subordinate[0].evidence[0]];
      }
      section.themes = section.themes.filter(theme => !subordinate.includes(theme));
    }
    for (const section of [report.overall, ...Object.values(report.categories)]) {
      for (const item of [section, ...section.themes]) {
        item.title = item.title.split(/\s+(?:drives?|boosts?|fuels?|increases?|improves?)\s+/i)[0];
      }
      for (const theme of section.themes) theme.evidence = theme.evidence.slice(0, 4);
    }
    return report;
  }

  function unwrapToolResult(result) {
    if (result?.isError) throw new Error(result.content?.find(item => item.type === "text")?.text || "The AI service could not complete this request.");
    if (result?.structuredContent) return result.structuredContent;
    const raw = result?.content?.find(item => item.type === "text")?.text;
    return raw ? JSON.parse(raw) : result;
  }

  function recordFrom(result) {
    return result?.doc ?? result;
  }

  async function readReport(fingerprint, board) {
    const records = await window.zuru.data.list(reportsCollection, { ...shared, where: { fingerprint }, limit: 1 });
    if (records.withheld?.count) throw new Error("The shared report is unavailable to this account.");
    const cached = records[0];
    if (!cached) return null;
    try {
      validateReport(cached.report, board);
      return cached;
    } catch {
      return null;
    }
  }

  const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

  async function withGenerationTicket(fingerprint, board, progress, generate) {
    const ticket = recordFrom(await window.zuru.data.add(jobsCollection, {
      fingerprint, choosing: true, number: 0, expiresAt: Date.now() + 180000
    }, shared));
    if (!ticket?.id) throw new Error("Unable to start a shared analysis request.");
    let heartbeat = Promise.resolve();
    let heartbeatError;
    const timer = setInterval(() => {
      heartbeat = heartbeat.then(() => window.zuru.data.update(jobsCollection, ticket.id, { expiresAt: Date.now() + 180000 })).catch(error => { heartbeatError = error; });
    }, 20000);
    try {
      const candidates = await window.zuru.data.list(jobsCollection, { ...shared, where: { fingerprint }, limit: 500 });
      const number = 1 + Math.max(0, ...candidates.filter(item => item.expiresAt > Date.now()).map(item => item.number || 0));
      await window.zuru.data.update(jobsCollection, ticket.id, { choosing: false, number });
      const deadline = Date.now() + 600000;
      while (Date.now() < deadline) {
        if (heartbeatError) throw heartbeatError;
        const cached = await readReport(fingerprint, board);
        if (cached) return cached;
        const others = await window.zuru.data.list(jobsCollection, { ...shared, where: { fingerprint }, limit: 500 });
        if (others.withheld?.count || others.length === 500) throw new Error("The analysis queue is busy. Please try again shortly.");
        const ahead = others.some(item => item.id !== ticket.id && item.expiresAt > Date.now() &&
          (item.choosing || item.number < number || (item.number === number && item.id < ticket.id)));
        if (!ahead) return await generate();
        progress("An analysis of these cards is already in progress. Waiting for the shared report…");
        await wait(2500);
      }
      throw new Error("The shared analysis is taking longer than expected. Please try again shortly.");
    } finally {
      clearInterval(timer);
      await heartbeat;
      await window.zuru.data.remove(jobsCollection, ticket.id).catch(error => console.warn("Unable to release analysis ticket", error));
    }
  }

  function attemptFor(fingerprint) {
    const key = `ptw-insights-${fingerprint}`;
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(key)); } catch { /* A new attempt can still run when storage is unavailable. */ }
    const attempt = saved || attempts.get(fingerprint) || { submissionKey: `ptw-${crypto.randomUUID()}` };
    return {
      ...attempt,
      save(update) {
        Object.assign(this, update);
        const saved = { submissionKey: this.submissionKey, generationId: this.generationId };
        attempts.set(fingerprint, saved);
        try { sessionStorage.setItem(key, JSON.stringify(saved)); } catch { /* Keep this request in memory. */ }
      },
      clear() {
        attempts.delete(fingerprint);
        try { sessionStorage.removeItem(key); } catch { /* The report is already persisted in the shared store. */ }
      }
    };
  }

  async function generateReport(snapshot, progress) {
    const { board, config, fingerprint } = snapshot;
    const attempt = attemptFor(fingerprint);
    attempt.save({});
    const input = {
      model: config.model,
      system_prompt: config.instructions.join("\n\n"),
      prompt: `Analyze the following current watchlist. Return the specified JSON report.\n${canonicalJSON(analysisBoard(board))}`,
      max_tokens: config.maxTokens,
      temperature: 0,
      reasoning: false,
      enable_web_search: false
    };
    progress("Reading the current product cards and writing overall and category insights…");
    let envelope = unwrapToolResult(await window.cowork.callConnectorTool(
      attempt.generationId ? "image-gen__get_generation_result" : "image-gen__run_model",
      attempt.generationId ? { generation_id: attempt.generationId } : {
        endpoint_id: config.endpoint, input, submission_key: attempt.submissionKey, override_reason: "capability"
      }
    ));
    while (String(envelope.status).toLowerCase() === "processing" && envelope.generation_id) {
      attempt.save({ generationId: envelope.generation_id });
      progress("The AI is still writing the report. This view will update when it is ready…");
      envelope = unwrapToolResult(await window.cowork.callConnectorTool("image-gen__get_generation_result", { generation_id: envelope.generation_id }));
    }
    const result = envelope.result;
    const status = String(envelope.status).toLowerCase();
    if (!result || result.partial || result.error || status !== "completed") {
      if (status === "failed" || result?.partial || result?.error) attempt.clear();
      throw new Error("The AI could not finish this report. Please try again.");
    }
    let report;
    try {
      const output = result.output.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
      report = applyEditorialStructure(validateReport(JSON.parse(output), board), board, config);
    } catch (error) {
      attempt.clear();
      if (error instanceof SyntaxError) throw new Error("The AI returned an incomplete report. Please try again.");
      throw error;
    }
    const document = { fingerprint, generatedAt: new Date().toISOString(), boardUpdated: board.updated || "", report };
    await window.zuru.data.set(reportsCollection, fingerprint, document, shared);
    attempt.clear();
    return document;
  }

  async function reportFor(snapshot, progress) {
    const { fingerprint, board } = snapshot;
    const cached = await readReport(fingerprint, board);
    if (cached) return cached;
    if (!requests.has(fingerprint)) {
      requests.set(fingerprint, withGenerationTicket(fingerprint, board, progress, () => generateReport(snapshot, progress)).finally(() => requests.delete(fingerprint)));
    }
    return requests.get(fingerprint);
  }

  function caseHTML(product, detail) {
    const media = Array.isArray(product.media) ? product.media[0] : product.media;
    const thumbnail = media?.type === "video" ? media.poster : media?.src;
    return `<li><a class="insights-case" href="#${escapeHTML(product.id)}" data-product="${escapeHTML(product.id)}">
      ${thumbnail ? `<img src="${escapeHTML(thumbnail)}" alt="" loading="lazy" width="54" height="54">` : ""}
      <span><strong>${escapeHTML(product.brand)} · ${escapeHTML(product.name)}</strong>
      <span class="insights-case-detail">${escapeHTML(detail)}</span></span></a></li>`;
  }

  function renderInsights() {
    if (!activeReport) return;
    const category = CATEGORIES.find(item => item.id === selectedScope);
    const products = category ? PRODUCTS.filter(product => product.category === category.id) : PRODUCTS;
    const section = category ? activeReport.report.categories[category.id] : activeReport.report.overall;
    const byId = new Map(products.map(product => [product.id, product]));
    const generated = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(activeReport.generatedAt));
    content.innerHTML = `<div class="insights-intro">
      <p class="insights-meta">Based on current product cards · Board updated ${escapeHTML(DATA_UPDATED)} · Generated ${escapeHTML(generated)}</p>
      <h3>${escapeHTML(section.title)}</h3><p>${escapeHTML(section.summary)}</p></div>
      <div class="insights-themes">${section.themes.map(theme => `<article class="insights-theme">
        <h4>${escapeHTML(theme.title)}</h4><p>${escapeHTML(theme.summary)}</p>
        <ul class="insights-evidence">${theme.evidence.map(example => caseHTML(byId.get(example.product), example.detail)).join("")}</ul>
        <p class="insights-implication"><strong>For Labs</strong> ${escapeHTML(theme.implication)}</p></article>`).join("") || "<p>No product examples in this category yet.</p>"}</div>
      <p class="insights-note">AI-generated from the board’s product descriptions and editorial groups. Examples quote the selected card features. Product and performance claims come from source listings. Select an example to open its card.</p>`;
  }

  function renderScopes() {
    scopes.innerHTML = [{ id: "all", name: "Overall" }, ...CATEGORIES].map(scope =>
      `<button type="button" class="insights-scope" data-scope="${escapeHTML(scope.id)}" aria-pressed="${scope.id === selectedScope}">${escapeHTML(scope.name)}</button>`
    ).join("");
  }

  async function openInsights() {
    const currentRequest = ++requestNumber;
    activeReport = undefined;
    selectedScope = activeCat;
    renderScopes();
    const progress = message => {
      if (currentRequest === requestNumber) content.innerHTML = `<p role="status">${escapeHTML(message)}</p>`;
    };
    progress("Checking the latest product cards…");
    if (!dialog.open) dialog.showModal();
    try {
      if (!window.zuru?.data || !window.cowork?.callConnectorTool) throw new Error("Automatic insights are available on the signed-in ZURU dashboard.");
      for (let pass = 0; pass < 3; pass++) {
        const [board, config] = await Promise.all([fetchJSON("data.json"), fetchJSON("insights-config.json")]);
        validateBoard(board);
        if (!Array.isArray(config.instructions) || !config.instructions.length || !config.endpoint || !config.model) throw new Error("The analysis settings could not be loaded.");
        if (!board.products.length) { progress("Add product cards to the board to generate insights."); return; }
        if (currentRequest !== requestNumber) return;
        applyBoardData(board);
        if (!CATEGORIES.some(category => category.id === selectedScope)) selectedScope = "all";
        renderScopes();
        const fingerprint = await fingerprintFor(board, config);
        const report = await reportFor({ board, config, fingerprint }, progress);
        const [latestBoard, latestConfig] = await Promise.all([fetchJSON("data.json"), fetchJSON("insights-config.json")]);
        if (fingerprint !== await fingerprintFor(latestBoard, latestConfig)) {
          progress("The board changed during analysis. Checking the new cards…");
          continue;
        }
        if (currentRequest !== requestNumber) return;
        activeReport = report;
        renderInsights();
        return;
      }
      throw new Error("The board is still being updated. Please try again when the edits are ready.");
    } catch (error) {
      console.error("Automatic insights failed", error);
      if (currentRequest !== requestNumber) return;
      const message = window.zuru?.isAccessDenied?.(error) ? "Your account could not access the shared analysis or AI service. Please contact the dashboard owner." : error.message || "Unable to generate insights. Please try again.";
      content.innerHTML = `<p role="alert">${escapeHTML(message)}</p><button type="button" class="insights-close" data-insights-retry>Try again</button>`;
    }
  }

  document.getElementById("insightsOpen").addEventListener("click", openInsights);
  scopes.addEventListener("click", event => {
    const button = event.target.closest("button[data-scope]");
    if (!button) return;
    selectedScope = button.dataset.scope;
    for (const item of scopes.querySelectorAll("button")) item.setAttribute("aria-pressed", String(item === button));
    renderInsights();
    dialog.scrollTop = 0;
  });
  content.addEventListener("click", event => {
    if (event.target.closest("[data-insights-retry]")) { openInsights(); return; }
    const link = event.target.closest("a[data-product]");
    if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const product = PRODUCTS.find(item => item.id === link.dataset.product);
    if (!product) return;
    event.preventDefault();
    dialog.close();
    focusProduct(product);
  });
})();
