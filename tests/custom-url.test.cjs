const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const root = path.resolve(__dirname, "..");

// Loads the plugin in a bare context. `prefs` backs Zotero.Prefs, `fetchImpl`
// records every request so tests can assert on the URL that was really called.
function setup({ prefs = {}, fetchImpl } = {}) {
  const requests = [];
  const scope = {
    Zotero: {
      debug() {},
      Prefs: { get: (k) => prefs[k], set: (k, v) => { prefs[k] = v; } },
    },
    fetch: async (url, init) => {
      requests.push({ url, init });
      return fetchImpl ? fetchImpl(url, init) : jsonResponse(200, {});
    },
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout() {},
    Services: {},
  };
  vm.createContext(scope);
  vm.runInContext(fs.readFileSync(path.join(root, "content/scripts/reading-bilingual.js"), "utf8"), scope);
  return { plugin: scope.ReadingBilingual, requests, prefs };
}

function jsonResponse(status, body, statusText = "") {
  return { ok: status >= 200 && status < 300, status, statusText, json: async () => body };
}

const chatOk = jsonResponse(200, { choices: [{ message: { content: "【P1】你好" } }] });

test("chat endpoint: Base URL variants and full Chat Completions URLs resolve to the same endpoint", () => {
  const { plugin } = setup();
  const expected = "https://api.example.com/v1/chat/completions";
  for (const input of [
    "https://api.example.com/v1",
    "https://api.example.com/v1/",
    "https://api.example.com/v1///",
    "  https://api.example.com/v1  ",
    "https://api.example.com/v1/chat/completions",
    "https://api.example.com/v1/chat/completions/",
    "  https://api.example.com/v1/chat/completions  \n",
    "https://api.example.com/v1/models",
    "https://api.example.com/v1/chat/completions/models",
  ]) {
    assert.equal(plugin.buildChatCompletionsEndpoint(input), expected, JSON.stringify(input));
  }
});

test("models endpoint is derived without duplicating /chat/completions", () => {
  const { plugin } = setup();
  const expected = "https://api.example.com/v1/models";
  for (const input of [
    "https://api.example.com/v1",
    "https://api.example.com/v1/",
    "https://api.example.com/v1/chat/completions",
    "https://api.example.com/v1/chat/completions/",
    "https://api.example.com/v1/models",
    "https://api.example.com/v1/models/",
  ]) {
    assert.equal(plugin.buildModelsEndpoint(input), expected, input);
  }
});

test("hosts without /v1 and non-/v1 paths are kept as typed", () => {
  const { plugin } = setup();
  assert.equal(plugin.buildChatCompletionsEndpoint("https://api.example.com"), "https://api.example.com/chat/completions");
  assert.equal(plugin.buildChatCompletionsEndpoint("https://api.example.com/"), "https://api.example.com/chat/completions");
  assert.equal(plugin.buildChatCompletionsEndpoint("https://api.example.com/chat/completions"), "https://api.example.com/chat/completions");
  assert.equal(plugin.buildModelsEndpoint("https://api.example.com/chat/completions"), "https://api.example.com/models");
  assert.equal(
    plugin.buildChatCompletionsEndpoint("https://open.bigmodel.cn/api/paas/v4/chat/completions"),
    "https://open.bigmodel.cn/api/paas/v4/chat/completions"
  );
  assert.equal(plugin.buildModelsEndpoint("https://open.bigmodel.cn/api/paas/v4"), "https://open.bigmodel.cn/api/paas/v4/models");
  assert.equal(
    plugin.buildChatCompletionsEndpoint("https://gw.example.com/openai/v1/chat/completions"),
    "https://gw.example.com/openai/v1/chat/completions"
  );
  assert.equal(
    plugin.buildModelsEndpoint("https://gw.example.com/openai/v1/chat/completions"),
    "https://gw.example.com/openai/v1/models"
  );
  assert.equal(
    plugin.buildChatCompletionsEndpoint("https://res.openai.azure.com/openai/deployments/gpt4"),
    "https://res.openai.azure.com/openai/deployments/gpt4/chat/completions"
  );
});

test("suffix matching is case-insensitive but only touches the trailing segment", () => {
  const { plugin } = setup();
  assert.equal(plugin.normalizeOpenAIBaseUrl("https://api.example.com/V1/Chat/Completions"), "https://api.example.com/V1");
  assert.equal(plugin.normalizeOpenAIBaseUrl("https://api.example.com/V1/MODELS/"), "https://api.example.com/V1");
  // "models" / "completions" elsewhere in the path or inside a segment are not suffixes to strip
  assert.equal(plugin.normalizeOpenAIBaseUrl("https://api.example.com/models/v1"), "https://api.example.com/models/v1");
  assert.equal(plugin.normalizeOpenAIBaseUrl("https://api.example.com/v1/mymodels"), "https://api.example.com/v1/mymodels");
  assert.equal(plugin.normalizeOpenAIBaseUrl("https://api.example.com/v1/completions"), "https://api.example.com/v1/completions");
  assert.equal(plugin.normalizeOpenAIBaseUrl(""), "");
  assert.equal(plugin.normalizeOpenAIBaseUrl(null), "");
  assert.equal(plugin.normalizeOpenAIBaseUrl("   "), "");
});

test("query strings (e.g. Azure api-version) survive on the derived endpoint", () => {
  const { plugin } = setup();
  const url = "https://res.openai.azure.com/openai/deployments/gpt4/chat/completions?api-version=2024-02-01";
  assert.equal(
    plugin.buildChatCompletionsEndpoint(url),
    "https://res.openai.azure.com/openai/deployments/gpt4/chat/completions?api-version=2024-02-01"
  );
  assert.equal(
    plugin.buildModelsEndpoint(url),
    "https://res.openai.azure.com/openai/deployments/gpt4/models?api-version=2024-02-01"
  );
  assert.equal(plugin.normalizeOpenAIBaseUrl(url), "https://res.openai.azure.com/openai/deployments/gpt4");
});

test("resolveOpenAIBaseUrl keeps every preset and the DeepSeek fallback", () => {
  const { plugin } = setup();
  const presets = {
    deepseek: "https://api.deepseek.com/v1",
    siliconflow: "https://api.siliconflow.cn/v1",
    openrouter: "https://openrouter.ai/api/v1",
    moonshot: "https://api.moonshot.cn/v1",
    qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    openai: "https://api.openai.com/v1",
  };
  for (const [provider, url] of Object.entries(presets)) {
    assert.equal(plugin.resolveOpenAIBaseUrl(provider, ""), url);
    assert.equal(plugin.buildChatCompletionsEndpoint(plugin.resolveOpenAIBaseUrl(provider, "")), `${url}/chat/completions`);
    assert.equal(plugin.buildModelsEndpoint(plugin.resolveOpenAIBaseUrl(provider, "")), `${url}/models`);
  }
  assert.equal(plugin.resolveOpenAIBaseUrl("custom", ""), "https://api.deepseek.com/v1");
  assert.equal(plugin.resolveOpenAIBaseUrl("custom", "  https://x.example/v1 "), "https://x.example/v1");
});

test("resolveOpenAIBaseUrl prefers the argument, then the saved preference", () => {
  const { plugin } = setup({ prefs: { "extensions.zotero.reading-bilingual.baseUrl": "https://saved.example/v1" } });
  assert.equal(plugin.resolveOpenAIBaseUrl("openai", ""), "https://saved.example/v1");
  assert.equal(plugin.resolveOpenAIBaseUrl("openai", "https://arg.example/v1"), "https://arg.example/v1");
});

test("sanitizeUrlForDisplay keeps origin + pathname only", () => {
  const { plugin } = setup();
  assert.equal(
    plugin.sanitizeUrlForDisplay("https://api.example.com/v1/chat/completions?key=sk-secret&token=abc#frag"),
    "https://api.example.com/v1/chat/completions"
  );
  assert.equal(
    plugin.sanitizeUrlForDisplay("https://user:pass@api.example.com:8443/v1/chat/completions"),
    "https://api.example.com:8443/v1/chat/completions"
  );
  assert.equal(
    plugin.sanitizeUrlForDisplay("https://tok@api.example.com/v1?api-key=zzz"),
    "https://api.example.com/v1"
  );
  assert.equal(plugin.sanitizeUrlForDisplay("https://api.example.com?key=1"), "https://api.example.com");
  assert.equal(plugin.sanitizeUrlForDisplay("api.example.com/v1?key=1"), "api.example.com/v1");
  assert.equal(plugin.sanitizeUrlForDisplay(""), "");
  assert.equal(plugin.sanitizeUrlForDisplay(undefined), "");
  const out = plugin.sanitizeUrlForDisplay("https://a:b@h.example/p?x=sk-live-123");
  assert.ok(!out.includes("sk-live-123") && !out.includes("a:b"));
});

test("formatHttpError adds the URL hint on 404 only", () => {
  const { plugin } = setup();
  const msg = plugin.formatHttpError(404, "Not Found", "https://api.example.com/v1/chat/completions?key=secret");
  assert.match(msg, /^HTTP 404: Not Found/);
  assert.ok(msg.includes("Base URL"));
  assert.ok(msg.includes("/chat/completions"));
  assert.ok(msg.includes("Chat Completions"));
  assert.ok(msg.includes("Responses API"));
  assert.ok(msg.includes("实际请求地址：https://api.example.com/v1/chat/completions"));
  assert.ok(!msg.includes("secret"));
  assert.ok(!msg.includes("?key"));

  assert.equal(plugin.formatHttpError(404, "", "https://a.example/v1/models").startsWith("HTTP 404\n"), true);
  assert.equal(plugin.formatHttpError(401, "bad key", "https://a.example/v1/chat/completions"), "HTTP 401: bad key");
  assert.equal(plugin.formatHttpError(500, "", "https://a.example/v1/chat/completions"), "HTTP 500");
});

test("callOpenAIBatch posts to the right URL for a pasted full Chat Completions URL", async () => {
  const { plugin, requests } = setup({ fetchImpl: () => chatOk });
  const out = await plugin.callOpenAIBatch(["Hello"], "sk-test", "m", "https://api.example.com/v1/chat/completions");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://api.example.com/v1/chat/completions");
  assert.equal(requests[0].init.headers.Authorization, "Bearer sk-test");
  assert.equal(out[0], "你好");
});

test("callOpenAIBatch still builds preset and Base URL endpoints as before", async () => {
  const a = setup({ prefs: { "extensions.zotero.reading-bilingual.provider": "openai" }, fetchImpl: () => chatOk });
  await a.plugin.callOpenAIBatch(["Hello"], "k", "m", "");
  assert.equal(a.requests[0].url, "https://api.openai.com/v1/chat/completions");

  const b = setup({ fetchImpl: () => chatOk });
  await b.plugin.callOpenAIBatch(["Hello"], "k", "m", "https://api.example.com/v1/");
  assert.equal(b.requests[0].url, "https://api.example.com/v1/chat/completions");

  const c = setup({ fetchImpl: () => chatOk });
  await c.plugin.callOpenAIBatch(["Hello"], "k", "m", "https://api.example.com");
  assert.equal(c.requests[0].url, "https://api.example.com/chat/completions");
});

test("callOpenAIBatch 404 surfaces the hint and the sanitized final URL", async () => {
  const { plugin, requests } = setup({ fetchImpl: () => jsonResponse(404, { error: { message: "no route" } }) });
  await assert.rejects(
    plugin.callOpenAIBatch(["Hello"], "sk-test", "m", "https://u:p@api.example.com/v1?key=sk-leak"),
    (err) => {
      assert.match(err.message, /^HTTP 404: no route/);
      assert.ok(err.message.includes("Base URL"));
      assert.ok(err.message.includes("实际请求地址：https://api.example.com/v1/chat/completions"));
      assert.ok(!err.message.includes("sk-leak") && !err.message.includes("u:p"));
      return true;
    }
  );
  // the real request is untouched: only the displayed URL is sanitized
  assert.equal(requests[0].url, "https://u:p@api.example.com/v1/chat/completions?key=sk-leak");
});

test("callOpenAIBatch non-404 errors keep the plain message, even without a JSON body", async () => {
  const { plugin } = setup({
    fetchImpl: () => ({ ok: false, status: 502, statusText: "Bad Gateway", json: async () => { throw new Error("not json"); } }),
  });
  await assert.rejects(plugin.callOpenAIBatch(["Hello"], "k", "m", "https://a.example/v1"), { message: "HTTP 502" });
});

test("fetchAvailableModels requests /models for a pasted full URL and reports 404 with the hint", async () => {
  const ok = setup({ fetchImpl: () => jsonResponse(200, { data: [{ id: "model-a" }] }) });
  const models = await ok.plugin.fetchAvailableModels("sk-test", "custom", "https://api.example.com/v1/chat/completions");
  assert.equal(ok.requests[0].url, "https://api.example.com/v1/models");
  assert.deepEqual(models.map((m) => m.id), ["model-a"]);

  const bad = setup({ fetchImpl: () => jsonResponse(404, {}, "Not Found") });
  await assert.rejects(
    bad.plugin.fetchAvailableModels("sk-test", "custom", "https://api.example.com/v1/chat/completions"),
    (err) => {
      assert.match(err.message, /^HTTP 404: Not Found/);
      assert.ok(err.message.includes("实际请求地址：https://api.example.com/v1/models"));
      return true;
    }
  );
});

test("fetchAvailableModels keeps preset URLs for built-in providers", async () => {
  const { plugin, requests } = setup({ fetchImpl: () => jsonResponse(200, { data: [{ id: "x" }] }) });
  await plugin.fetchAvailableModels("k", "qwen", "");
  assert.equal(requests[0].url, "https://dashscope.aliyuncs.com/compatible-mode/v1/models");
  await plugin.fetchAvailableModels("k", "custom", "");
  assert.equal(requests[1].url, "https://api.deepseek.com/v1/models");
});

test("callModelText (custom provider) posts to the right URL and reports 404 with the hint", async () => {
  const prefs = {
    "extensions.zotero.reading-bilingual.provider": "custom",
    "extensions.zotero.reading-bilingual.apiKey": "sk-test",
    "extensions.zotero.reading-bilingual.baseUrl": "https://api.example.com/v4/chat/completions",
  };
  const okCase = setup({ prefs: { ...prefs }, fetchImpl: () => jsonResponse(200, { choices: [{ message: { content: " hi " } }] }) });
  assert.equal(await okCase.plugin.callModelText("p"), "hi");
  assert.equal(okCase.requests[0].url, "https://api.example.com/v4/chat/completions");

  const bad = setup({ prefs: { ...prefs }, fetchImpl: () => jsonResponse(404, {}) });
  await assert.rejects(bad.plugin.callModelText("p"), (err) => {
    assert.match(err.message, /^HTTP 404\n/);
    assert.ok(err.message.includes("实际请求地址：https://api.example.com/v4/chat/completions"));
    return true;
  });
});
