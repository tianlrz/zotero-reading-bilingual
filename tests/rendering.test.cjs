const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { JSDOM } = require("jsdom");

const root = path.resolve(__dirname, "..");
function setup() {
  const loads = [];
  const prefs = new Map();
  const scope = {
    Zotero: { debug() {}, Prefs: { get(key) { return prefs.get(key); }, set(key, value) { prefs.set(key, value); } } },
    Services: { appShell: { hiddenDOMWindow: { atob } }, scriptloader: { loadSubScript(filename, target) {
      loads.push(filename);
      // Gecko evaluates into the target while globalThis refers to a separate object.
      target.globalThis = scope;
      vm.runInNewContext(fs.readFileSync(filename, "utf8"), target);
    } } },
    setTimeout() {},
    clearTimeout() {},
  };
  vm.createContext(scope);
  for (const file of ["translation-renderer.js", "reading-bilingual.js"]) {
    vm.runInContext(fs.readFileSync(path.join(root, "content/scripts", file), "utf8"), scope);
  }
  scope.ZRBTranslationRenderer.init(root + path.sep);
  const doc = new JSDOM("<!doctype html><html><head></head><body></body></html>").window.document;
  const renderer = scope.ZRBTranslationRenderer;
  const plugin = scope.ReadingBilingual;
  const render = (source) => {
    const card = plugin.createCardElement({}, doc, "original", source);
    doc.body.appendChild(card);
    return card.querySelector(".zrb-card-content");
  };
  return { doc, renderer, plugin, render, loads, prefs };
}

test("plain cached paragraphs keep line breaks without loading rendering libraries", () => {
  const { plugin, renderer, render, loads } = setup();
  const source = "第一行\n第二行\n\n第三行";
  const cleaned = plugin.cleanTypography(source);
  assert.equal(cleaned, source);
  const content = render(cleaned);
  assert.equal(content.textContent, source);
  assert.equal(renderer.getSource(content), source);
  assert.equal(loads.length, 0);
});

test("Markdown renders emphasis, hard breaks, lists, headings and tables", () => {
  const { render, renderer } = setup();
  const source = "## 标题\n\n**重点**\n下一行\n\n- 条目一\n- 条目二\n\n| 参数 | 值 |\n| --- | --- |\n| 学习率 | 0.01 |";
  const content = render(source);
  assert.equal(content.querySelector("h2").textContent, "标题");
  assert.equal(content.querySelector("strong").textContent, "重点");
  assert.ok(content.querySelector("br"));
  assert.equal(content.querySelectorAll("li").length, 2);
  assert.equal(content.querySelector("td").textContent, "学习率");
  assert.equal(renderer.getSource(content), source);
  assert.ok(render("参数 | 值\n--- | ---\n学习率 | 0.01").querySelector("table"));
});


test("reader display mode selector remembers translation-only mode and preserves figures", async () => {
  const { doc, plugin, prefs } = setup();
  const sdt = doc.createElement("div");
  sdt.id = "sdt-content";
  const source = doc.createElement("p");
  source.textContent = "Original paragraph ";
  const image = doc.createElement("img");
  image.alt = "chart";
  source.appendChild(image);
  sdt.appendChild(source);
  doc.body.appendChild(sdt);
  const card = plugin.createCardElement({}, doc, "Original paragraph", "译文");
  source.insertAdjacentElement("afterend", card);

  const toolbarDoc = new JSDOM("<!doctype html><html><head></head><body><div class='toolbar'><div class='end'><button class='toolbar-button find'></button></div></div></body></html>").window.document;
  const reader = { _iframeWindow: { document: toolbarDoc } };
  plugin.getRealContentDoc = () => doc;
  const displayStyle = doc.createElement("style");
  displayStyle.textContent = plugin.getGeneratedCSS();
  doc.head.appendChild(displayStyle);
  plugin.injectToolbarButton(reader, toolbarDoc);

  const selector = toolbarDoc.getElementById("zrb-display-mode");
  assert.ok(selector);
  assert.deepEqual(Array.from(selector.options).map((option) => option.value), ["original", "bilingual", "translation"]);
  selector.value = "translation";
  selector.dispatchEvent(new toolbarDoc.defaultView.Event("change", { bubbles: true }));
  await new Promise(setImmediate);

  assert.equal(prefs.get(plugin.PREF_READER_DISPLAY_MODE), "translation");
  assert.equal(doc.documentElement.dataset.zrbDisplayMode, "translation");
  assert.ok(doc.documentElement.classList.contains("zrb-translation-only"));
  assert.equal(source.querySelector(".zrb-original-text").textContent, "Original paragraph ");
  assert.equal(doc.defaultView.getComputedStyle(source.querySelector(".zrb-original-text")).display, "none");
  assert.equal(source.querySelector("img"), image);
  assert.notEqual(doc.defaultView.getComputedStyle(image).display, "none");
  assert.equal(selector.value, "translation");

  const reopened = new JSDOM("<!doctype html><html><body><div id='sdt-content'><p>Reopened PDF text</p></div></body></html>").window.document;
  plugin.restoreReaderDisplayMode(reopened);
  assert.equal(reopened.documentElement.dataset.zrbDisplayMode, "translation");
  assert.ok(reopened.documentElement.classList.contains("zrb-translation-only"));

  await plugin.setReaderDisplayMode(reader, "bilingual");
  assert.equal(doc.documentElement.classList.contains("zrb-translation-only"), false);
  assert.notEqual(doc.defaultView.getComputedStyle(source.querySelector(".zrb-original-text")).display, "none");
  await plugin.setReaderDisplayMode(reader, "original");
  assert.equal(doc.documentElement.classList.contains("zrb-display-original"), true);
  assert.equal(doc.defaultView.getComputedStyle(card).display, "none");
  assert.equal(prefs.get(plugin.PREF_READER_DISPLAY_MODE), "original");
});


test("reader mode returns to original when translation yields no cards", async () => {
  const { doc, plugin, prefs } = setup();
  const sdt = doc.createElement("div");
  sdt.id = "sdt-content";
  doc.body.appendChild(sdt);
  const reader = {};
  plugin.getRealContentDoc = () => doc;
  plugin.syncToolbarDisplayMode = () => {};
  plugin.translateActiveReader = async () => {};

  const applied = await plugin.setReaderDisplayMode(reader, "translation");
  assert.equal(applied, false);
  assert.equal(doc.documentElement.dataset.zrbDisplayMode, "original");
  assert.equal(prefs.get(plugin.PREF_READER_DISPLAY_MODE), "original");
});

// A reader view with one source paragraph and a toolbar holding the selector.
function displayModeFixture(options = {}) {
  const fixture = setup();
  const { doc, plugin, prefs } = fixture;
  prefs.set(plugin.PREF_AUTO_TRANSLATE, !!options.autoTranslate);
  if (options.preferred) prefs.set(plugin.PREF_READER_DISPLAY_MODE, options.preferred);
  const sdt = doc.createElement("div");
  sdt.id = "sdt-content";
  const source = doc.createElement("p");
  source.textContent = "Original paragraph";
  sdt.appendChild(source);
  doc.body.appendChild(sdt);
  const style = doc.createElement("style");
  style.textContent = plugin.getGeneratedCSS();
  doc.head.appendChild(style);
  let card = null;
  if (options.withCard) {
    card = plugin.createCardElement({}, doc, "Original paragraph", "译文");
    source.insertAdjacentElement("afterend", card);
  }
  const toolbarDoc = new JSDOM("<!doctype html><html><head></head><body><div class='toolbar'><div class='end'><button class='toolbar-button find'></button></div></div></body></html>").window.document;
  const reader = { _iframeWindow: { document: toolbarDoc } };
  plugin.getRealContentDoc = () => doc;
  plugin.injectToolbarButton(reader, toolbarDoc);
  const hidden = () => doc.defaultView.getComputedStyle(doc.querySelector(".zrb-original-text") || source).display === "none";
  return { ...fixture, source, card, reader, toolbarDoc, selector: toolbarDoc.getElementById("zrb-display-mode"), hidden };
}

test("remembered translation-only mode never hides the original of an untranslated document", () => {
  const { doc, plugin, prefs, selector, source, hidden } = displayModeFixture({ preferred: "translation" });
  assert.equal(doc.documentElement.dataset.zrbDisplayMode, "original");
  assert.equal(selector.value, "original");
  assert.equal(hidden(), false);
  assert.equal(source.textContent, "Original paragraph");
  assert.equal(doc.querySelector(".zrb-original-text"), null);
  // The saved choice is kept so it still applies once there is a translation.
  assert.equal(prefs.get(plugin.PREF_READER_DISPLAY_MODE), "translation");
});

test("remembered translation-only mode is applied when translated cards already exist", () => {
  const { doc, selector, hidden } = displayModeFixture({ preferred: "translation", withCard: true });
  assert.equal(doc.documentElement.dataset.zrbDisplayMode, "translation");
  assert.equal(selector.value, "translation");
  assert.equal(hidden(), true);
  assert.equal(doc.querySelector(".zotero-bilingual-card").classList.contains("zotero-bilingual-hidden"), false);
});

test("with auto-translate on the remembered mode applies while the original stays visible until cards exist", () => {
  const { doc, selector, hidden } = displayModeFixture({ preferred: "translation", autoTranslate: true });
  assert.equal(doc.documentElement.dataset.zrbDisplayMode, "translation");
  assert.equal(selector.value, "translation");
  assert.equal(hidden(), false);
});

test("choosing a translated mode on an untranslated document starts translation and then hides the original", async () => {
  for (const mode of ["bilingual", "translation"]) {
    const { doc, plugin, prefs, selector, source, hidden } = displayModeFixture({ preferred: "translation" });
    const calls = [];
    plugin.translateActiveReader = async (_reader, _win, preserve) => {
      calls.push(preserve);
      const card = plugin.createCardElement({}, doc, "Original paragraph", "译文");
      source.insertAdjacentElement("afterend", card);
      plugin.markSourceForTranslationOnly(source);
    };
    selector.value = mode;
    selector.dispatchEvent(new selector.ownerDocument.defaultView.Event("change", { bubbles: true }));
    await new Promise(setImmediate);
    assert.deepEqual(calls, [true], mode);
    assert.equal(prefs.get(plugin.PREF_READER_DISPLAY_MODE), mode);
    assert.equal(selector.value, mode);
    assert.equal(hidden(), mode === "translation", mode);
  }
});

test("a failed translation leaves the original visible and the selector on original", async () => {
  const { doc, plugin, prefs, selector, hidden } = displayModeFixture({ preferred: "original" });
  plugin.translateActiveReader = async () => {};
  selector.value = "translation";
  selector.dispatchEvent(new selector.ownerDocument.defaultView.Event("change", { bubbles: true }));
  await new Promise(setImmediate);
  assert.equal(selector.value, "original");
  assert.equal(doc.documentElement.dataset.zrbDisplayMode, "original");
  assert.equal(hidden(), false);
  assert.equal(prefs.get(plugin.PREF_READER_DISPLAY_MODE), "original");
});

test("explicit translate commands reveal translations using the remembered view", () => {
  const { doc, plugin, prefs } = displayModeFixture({ preferred: "translation" });
  assert.equal(plugin.getReaderDisplayMode(doc), "original");
  plugin.revealTranslationsForExplicitTranslate(doc);
  assert.equal(doc.documentElement.dataset.zrbDisplayMode, "translation");

  const second = displayModeFixture({ preferred: "original" });
  second.plugin.revealTranslationsForExplicitTranslate(second.doc);
  assert.equal(second.doc.documentElement.dataset.zrbDisplayMode, "bilingual");
  assert.equal(prefs.get(plugin.PREF_READER_DISPLAY_MODE), "translation");
});

test("an automatic translation that yields no cards reverts to original without losing the saved choice", () => {
  const { doc, plugin, prefs, reader, selector } = displayModeFixture({ preferred: "translation", autoTranslate: true });
  assert.equal(selector.value, "translation");
  plugin.fallBackToOriginalWithoutCards(reader, doc);
  assert.equal(doc.documentElement.dataset.zrbDisplayMode, "original");
  assert.equal(selector.value, "original");
  assert.equal(prefs.get(plugin.PREF_READER_DISPLAY_MODE), "translation");
});

test("toolbar cleanup removes the selector and any control from an older version", () => {
  const { plugin, toolbarDoc, selector } = displayModeFixture();
  const old = toolbarDoc.createElement("button");
  old.id = "zotero-reading-bilingual-btn";
  toolbarDoc.body.appendChild(old);
  assert.ok(selector);
  plugin.removeToolbarDisplayControls(toolbarDoc);
  assert.equal(toolbarDoc.getElementById("zrb-display-mode"), null);
  assert.equal(toolbarDoc.getElementById("zotero-reading-bilingual-btn"), null);
});

test("retranslating one paragraph bypasses its cached result and updates only that card", async () => {
  const { plugin, doc } = setup();
  const source = "One source paragraph";
  const card = plugin.createCardElement({}, doc, source, "旧译文");
  plugin.addRetranslateButton(card, {}, doc);
  doc.body.appendChild(card);
  const other = plugin.createCardElement({}, doc, "Another paragraph", "另一段");
  plugin.addRetranslateButton(other, {}, doc);
  doc.body.appendChild(other);
  const requests = [], saved = [];
  plugin.getProvider = () => "gemini";
  plugin.getApiKey = () => "test-key";
  plugin.getModel = () => "gemini-test";
  plugin.getBaseUrl = () => "";
  plugin.loadCache = async () => { throw new Error("The old translation must not be read"); };
  plugin.callGeminiBatch = async paragraphs => { requests.push(paragraphs); return ["新的译文"]; };
  plugin.callOpenAIBatch = async () => { throw new Error("Gemini must use its provider-specific path"); };
  plugin.saveCache = async (_reader, entries) => saved.push(entries);

  assert.equal(card.querySelectorAll(".zrb-btn-retranslate").length, 1);
  card.querySelector(".zrb-btn-retranslate").click();
  await new Promise(setImmediate);
  // The plugin runs in a separate vm realm, so compare plain JSON values.
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [[source]]);
  assert.equal(card.querySelector(".zrb-card-content").textContent, "新的译文");
  assert.equal(other.querySelector(".zrb-card-content").textContent, "另一段");
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), [{ [source]: "新的译文" }]);
  assert.equal(card.querySelector(".zrb-btn-retranslate").disabled, false);
});

test("retranslate button is limited to ordinary paragraph cards", async () => {
  const { plugin, doc } = setup();
  const reader = {};
  const paragraph = plugin.createCardElement(reader, doc, "Paragraph", "段落");
  plugin.addRetranslateButton(paragraph, reader, doc);
  assert.equal(paragraph.querySelectorAll(".zrb-btn-retranslate").length, 1);
  plugin.addRetranslateButton(paragraph, reader, doc);
  assert.equal(paragraph.querySelectorAll(".zrb-btn-retranslate").length, 1, "must not add a duplicate button");

  const table = plugin.createCardElement(reader, doc, "A B 1 2", "| A | B |\n| 1 | 2 |");
  table.classList.add("zotero-bilingual-table-card");
  const pending = plugin.createCardElement(reader, doc, "Pending", "", true);
  const selection = plugin.createCardElement(reader, doc, "Selected text", "选中文本");
  selection.classList.add("zotero-bilingual-selection-card");
  for (const card of [table, pending, selection]) {
    plugin.addRetranslateButton(card, reader, doc);
    assert.equal(card.querySelector(".zrb-btn-retranslate"), null);
  }

  // Even if a button were forced onto them, the guard must stop any request or cache write.
  doc.body.append(table, pending, selection);
  plugin.callGeminiBatch = async () => { throw new Error("Only paragraph cards may be retranslated"); };
  plugin.callOpenAIBatch = plugin.callGeminiBatch;
  plugin.saveCache = async () => { throw new Error("Only paragraph cards may update the cache"); };
  const tableBefore = table.innerHTML;
  for (const card of [table, pending, selection]) await plugin.retranslateCard(card, reader, doc);
  assert.equal(table.innerHTML, tableBefore);

  // Concurrent clicks on one card send a single request.
  doc.body.appendChild(paragraph);
  let calls = 0, release;
  plugin.getProvider = () => "openai";
  plugin.getApiKey = () => "k"; plugin.getModel = () => "m"; plugin.getBaseUrl = () => "";
  plugin.callOpenAIBatch = () => { calls++; return new Promise(resolve => { release = () => resolve(["新译文"]); }); };
  plugin.saveCache = async () => {};
  const first = plugin.retranslateCard(paragraph, reader, doc);
  const second = plugin.retranslateCard(paragraph, reader, doc);
  assert.equal(paragraph.querySelector(".zrb-btn-retranslate").disabled, true);
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(paragraph.querySelector(".zrb-card-content").textContent, "新译文");
});

test("table translation pipe rows render as a semantic grid and malformed rows stay readable", () => {
  const { doc, plugin, renderer } = setup();
  const card = doc.createElement("div");
  card.className = "zotero-bilingual-card zotero-bilingual-table-card";
  const content = doc.createElement("div");
  content.className = "zrb-card-content";
  card.appendChild(content);
  doc.body.appendChild(card);
  const source = "| 参数 | 值 |\n| --- | --- |\n| 学习率 | 0.001 |\n| 批大小 | 32 |";
  plugin.setTranslationContent(content, source);
  assert.equal(content.querySelectorAll("thead th").length, 2);
  assert.equal(content.querySelectorAll("tbody tr").length, 2);
  assert.equal(content.querySelector("tbody th[scope='row']").textContent, "学习率");
  assert.equal(content.querySelectorAll("tbody td")[0].textContent, "0.001");
  assert.equal(renderer.getSource(content), source);

  const malformed = doc.createElement("div");
  renderer.renderInto(malformed, "项目 | 值\n学习率 | 0.001 | 多余值", { table: true });
  assert.equal(malformed.querySelector("table"), null);
  assert.equal(malformed.textContent, "项目 | 值\n学习率 | 0.001 | 多余值");
});

test("image and unknown source crops cannot enter table translation or retain old table cards", async () => {
  const { plugin, doc } = setup();
  doc.body.innerHTML = '<figure class="sdt-source-crop" data-ref-path="0"><img><span>Architecture labels</span></figure><div class="zotero-bilingual-card zotero-bilingual-table-card">Wrong cached table</div><figcaption>Figure 1 Architecture</figcaption><figure class="sdt-source-crop" data-ref-path="1"></figure><figure class="sdt-source-crop" data-ref-path="2"></figure><figure class="sdt-source-crop"></figure>';
  const reader = { _internalReader: { _sdt: { structure: { content: [{ type: "image" }, { type: "table" }, { type: "math" }] } } } };
  const crops = doc.querySelectorAll("figure");
  assert.equal(plugin.isTableTranslationSource(reader, crops[0]), false);
  assert.equal(plugin.isTableTranslationSource(reader, crops[1]), true);
  assert.equal(plugin.isTableTranslationSource(reader, crops[2]), false);
  assert.equal(plugin.isTableTranslationSource(reader, crops[3]), false);
  assert.equal(plugin.isTableTranslationSource({}, crops[1]), false);
  plugin.loadCache = async () => { throw new Error("Image must not read a table translation"); };
  plugin.callModelText = async () => { throw new Error("Image must not request a table translation"); };
  plugin.removeMisclassifiedTableCards(reader, doc);
  await plugin.translateTableBlock({ element: crops[0], text: "Architecture labels" }, reader, doc);
  assert.equal(doc.querySelectorAll(".zotero-bilingual-table-card").length, 0);
  assert.equal(doc.querySelectorAll("img,figcaption").length, 2);
});

test("card styles preserve plain line breaks and allow rendered Markdown and editing", () => {
  const { doc, render, plugin } = setup();
  const style = doc.createElement("style");
  style.textContent = plugin.getGeneratedCSS();
  doc.head.appendChild(style);
  const plain = render("第一行\n第二行");
  const rich = render("**重点**\n第二行");
  assert.equal(doc.defaultView.getComputedStyle(plain).whiteSpace, "pre-wrap");
  assert.equal(doc.defaultView.getComputedStyle(rich).whiteSpace, "normal");
  rich.parentElement.querySelector(".zrb-btn-edit").click();
  assert.equal(doc.defaultView.getComputedStyle(rich).display, "none");
});

test("all four math delimiters render locally and preserve TeX through typography cleanup", () => {
  const { render, renderer, plugin, doc, loads } = setup();
  const source = "损失 $L_i = \\alpha_i^2$ 与 \\(x+y\\)。\n\n$$\n\\sum_{i=1}^{n} i\n$$\n\n\\[\\frac{a}{b}\\]";
  assert.equal(plugin.cleanTypography(source), source);
  const content = render(source);
  assert.equal(content.querySelectorAll(".katex").length, 4);
  assert.equal(content.querySelectorAll(".katex-display").length, 2);
  assert.equal(renderer.getSource(content), source);
  assert.equal(doc.querySelectorAll("#zrb-katex-style").length, 1);
  assert.equal(doc.querySelector("#zrb-katex-style").getAttribute("href"), "chrome://readingbilingual-render/content/katex/katex.min.css");
  render("缓存中的公式 $a_1+b_2$。");
  assert.equal(doc.querySelectorAll("#zrb-katex-style").length, 1);
  assert.equal(loads.length, 2);
});

test("display formulas can contain blank lines and Markdown markup inside TeX", () => {
  const { render } = setup();
  const content = render("$$\n\\begin{aligned}\na_1 &= b_2 \\\\\n\n c_3 &= d_4\n\\end{aligned}\n$$");
  assert.equal(content.querySelectorAll(".katex-display").length, 1);
});

test("currency, escaped dollars and inline/fenced code remain literal", () => {
  const { render, plugin } = setup();
  const source = "价格 $5 and $10；转义 \\$x\\$；代码 `$x_i$`。\n\n```python\nif ok:\n    value = '$a$'\n```";
  assert.equal(plugin.cleanTypography(source), source);
  const content = render(source);
  assert.equal(content.querySelectorAll(".katex").length, 0);
  assert.ok(content.textContent.includes("$5 and $10"));
  assert.ok(content.textContent.includes("$x$"));
  assert.equal(content.querySelector("code").textContent, "$x_i$");
  assert.ok(content.querySelector("pre code").textContent.includes("    value"));
});

test("invalid formulas remain readable and HTML, image and TeX input cannot inject active content", () => {
  const { render } = setup();
  const invalid = "$\\unknowncommand{a}$";
  assert.ok(render(invalid).textContent.includes(invalid));
  const content = render('<script>alert(1)</script>\n<img src="https://example.com/leak">\n![remote](https://example.com/image)\n[bad](javascript:alert(1))\n$\\href{javascript:alert(1)}{x}$');
  assert.equal(content.querySelectorAll("script, img, iframe").length, 0);
  assert.equal(content.querySelectorAll('[href^="javascript:"]').length, 0);
});

test("editing and copying a rendered card preserve source and save re-rendered changes", async () => {
  const { doc, plugin, renderer } = setup();
  const source = "**损失** $L_i=\\alpha_i$\n第二行";
  const card = plugin.createCardElement({}, doc, "original", source);
  doc.body.appendChild(card);
  const saved = [];
  plugin.saveCache = async (_reader, entries) => saved.push(entries);
  let copied;
  Object.defineProperty(doc.defaultView.navigator, "clipboard", { value: {
    writeText: async (text) => { copied = text; },
  } });
  card.querySelector(".zrb-btn-copy").click();
  assert.equal(copied, source);
  card.querySelector(".zrb-btn-edit").click();
  const textarea = card.querySelector("textarea");
  assert.equal(textarea.value, source);
  const changed = "第一行\n第二行 $x_1^2$";
  textarea.value = changed;
  card.querySelector(".zrb-save-edit-btn").click();
  await new Promise(setImmediate);
  const content = card.querySelector(".zrb-card-content");
  assert.equal(renderer.getSource(content), changed);
  assert.equal(content.querySelectorAll(".katex").length, 1);
  assert.equal(saved[0].original, changed);
  assert.equal(card.querySelector("textarea"), null);
  card.querySelector(".zrb-btn-copy").click();
  assert.equal(copied, changed);
});

test("a pending card renders the completed result without leaking rendered text into the cache", () => {
  const { doc, plugin, renderer } = setup();
  const card = plugin.createCardElement({}, doc, "original", "正在翻译…", true);
  const content = card.querySelector(".zrb-card-content");
  const result = "结果 $x_1$\n新的一行";
  plugin.setTranslationContent(content, result);
  assert.equal(content.querySelectorAll(".katex").length, 1);
  assert.equal(renderer.getSource(content), result);
  plugin.setTranslationContent(content, "[翻译失败: 错误]", true);
  assert.equal(content.querySelectorAll(".katex").length, 0);
  assert.equal(renderer.getSource(content), "[翻译失败: 错误]");
});
