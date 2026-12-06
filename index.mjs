// Rudder.chat (Token Harbor) for Magpie.
//
// Rudder is an auto-routing chat site: the page exposes a single "TH-Rudder"
// model and sends every message to whichever backend scored best for that
// task. The web app talks to two endpoints:
//
//   POST /api/direct-chat/sessions  -> create a server-side conversation
//   POST /api/direct-chat/stream    -> SSE (citation / thinking / chunk / done)
//
// This plugin turns that into the OpenAI Chat Completions shape Magpie uses.
// Sessions are kept per conversation so the server-side history is reused
// instead of flattening the whole transcript on every turn.
import { createHash, randomUUID } from "node:crypto";
import { chromeCookieHeader, cookieHeaderOf, hasSession } from "./src/cookies.mjs";

const ID = "rudder";
const ORIGIN = "https://rudder.chat";
const BASE = `${ORIGIN}/api/direct-chat`;
const NPM = "@ai-sdk/openai-compatible";
const MODEL_TTL = 60 * 60 * 1000;
const SESSION_LIMIT = 128;
const SYSTEM_LIMIT = 1_500;
const EXPIRED = "Rudder 登录已失效，请重新登录（浏览器登录态或 Cookie）。";

const FALLBACK = [{ id: "th-rudder:free", label: "TH-Rudder" }];

function modelKey(id) {
  return String(id).replace(/:free$/, "");
}

function modelConfig(entry) {
  return {
    name: entry.label || entry.id,
    api: { id: entry.id, url: BASE, npm: NPM },
    limit: { context: 200_000, output: 4_096 },
    reasoning: true,
    tool_call: false,
    temperature: true,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: false,
      toolcall: false,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  };
}

function fallbackModels() {
  return Object.fromEntries(FALLBACK.map((entry) => [modelKey(entry.id), modelConfig(entry)]));
}

function errorResponse(status, message, signIn, headers = {}) {
  const type = status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error" : status >= 500 ? "api_error" : "invalid_request_error";
  return new Response(JSON.stringify({ error: { type, message } }), {
    status,
    headers: { "content-type": "application/json", ...(signIn ? { "X-Magpie-Sign-In": signIn } : {}), ...headers },
  });
}

async function apiJson(path, cookie, { method = "GET", body, signal, fetchImpl = globalThis.fetch } = {}) {
  const response = await fetchImpl(`${ORIGIN}${path}`, {
    method,
    headers: {
      cookie,
      accept: "application/json",
      ...(body ? { "content-type": "application/json", origin: ORIGIN } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal,
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { response, data, text };
}

async function profileOf(cookie, options = {}) {
  const { response, data } = await apiJson("/api/me/profile", cookie, options);
  if (response.status === 401) return { error: EXPIRED, expired: true };
  if (!response.ok) return { error: `Rudder answered HTTP ${response.status} for the profile` };
  if (!data?.ok || typeof data.email !== "string") return { error: "Rudder returned no profile for this cookie" };
  return { email: data.email, tier: typeof data.subscription_tier === "string" ? data.subscription_tier : "" };
}

function modelsInPage(html) {
  const text = String(html).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  const marker = '"models":';
  const at = text.indexOf(marker);
  if (at < 0) return null;
  const start = at + marker.length;
  if (text[start] !== "[") return null;
  let depth = 0;
  for (let index = start; index < text.length; index++) {
    if (text[index] === "[") depth++;
    else if (text[index] === "]") {
      depth--;
      if (depth === 0) {
        const parsed = JSON.parse(text.slice(start, index + 1));
        return Array.isArray(parsed) ? parsed : null;
      }
    }
  }
  return null;
}

async function modelsFromCookie(cookie, { signal, fetchImpl = globalThis.fetch } = {}) {
  const list = await apiJson("/api/direct-chat/sessions", cookie, { signal, fetchImpl });
  if (!list.response.ok) return null;
  const sessionId = list.data?.sessions?.[0]?.id;
  if (!sessionId) return null;
  const response = await fetchImpl(`${ORIGIN}/chat/${sessionId}`, {
    headers: { cookie, accept: "text/html" },
    signal,
  });
  if (!response.ok) return null;
  const entries = modelsInPage(await response.text());
  if (!entries?.length) return null;
  return Object.fromEntries(
    entries
      .filter((entry) => entry && typeof entry.id === "string")
      .map((entry) => [modelKey(entry.id), modelConfig(entry)]),
  );
}

let catalog = { key: "", at: 0, models: null };

async function fetchModels(cookie, options = {}) {
  const key = createHash("sha256").update(cookie).digest("hex");
  if (catalog.models && catalog.key === key && Date.now() - catalog.at < MODEL_TTL) return catalog.models;
  try {
    const models = await modelsFromCookie(cookie, options);
    if (!models) return catalog.key === key ? catalog.models : null;
    catalog = { key, at: Date.now(), models };
    return models;
  } catch {
    return catalog.key === key ? catalog.models : null;
  }
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && (part.type === "text" || part.type === "input_text"))
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("\n");
}

function conversationOf(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = messages
    .filter((message) => message?.role === "system" || message?.role === "developer")
    .map((message) => textOf(message.content))
    .filter(Boolean)
    .join("\n\n");
  const turns = messages
    .filter((message) => message?.role !== "system" && message?.role !== "developer")
    .map((message) => ({ role: String(message?.role ?? "user"), text: textOf(message?.content) }))
    .filter((turn) => turn.text);
  return { system, turns };
}

function flatten(turns) {
  if (turns.length === 1 && turns[0].role === "user") return turns[0].text;
  return turns.map((turn) => `${turn.role === "assistant" ? "Assistant" : turn.role === "tool" ? "Tool" : "User"}: ${turn.text}`).join("\n\n");
}

function keyOf(system, turns) {
  return createHash("sha256")
    .update(system.slice(0, SYSTEM_LIMIT))
    .update("\n")
    .update(turns.map((turn) => `${turn.role}:${turn.text}`).join("\n"))
    .digest("hex");
}

function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > SESSION_LIMIT) map.delete(map.keys().next().value);
}

function apiModelOf(model) {
  return model === "th-rudder" ? "th-rudder:free" : model;
}

async function readBody(input, init) {
  let raw = init?.body;
  if (raw == null && input instanceof Request) raw = await input.text();
  if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) raw = new TextDecoder().decode(raw);
  if (typeof raw !== "string") raw = raw == null ? "" : String(raw);
  return JSON.parse(raw || "{}");
}

async function createSession(cookie, model, signal) {
  const { response, data, text } = await apiJson("/api/direct-chat/sessions", cookie, {
    method: "POST",
    body: { model, temporary: true },
    signal,
  });
  if (response.status === 401) return { error: EXPIRED, expired: true };
  if (!response.ok || !data?.session?.id) {
    return { error: `Rudder could not create a chat (HTTP ${response.status}): ${text.slice(0, 200)}` };
  }
  return { id: data.session.id };
}

async function configureSession(cookie, sessionId, { system, body }, options = {}) {
  const patch = {};
  if (system) patch.system_prompt = system.slice(0, SYSTEM_LIMIT);
  if (body.temperature != null && Number.isFinite(Number(body.temperature))) {
    patch.temperature = Math.max(0, Math.min(2, Number(body.temperature)));
  }
  if (body.top_p != null && Number.isFinite(Number(body.top_p))) {
    patch.top_p = Math.max(0, Math.min(1, Number(body.top_p)));
  }
  const max = Number(body.max_completion_tokens ?? body.max_tokens);
  if (Number.isFinite(max) && max > 0) patch.max_output_tokens = Math.min(Math.floor(max), 32_768);
  if (!Object.keys(patch).length) return;
  const { response, text } = await apiJson(`/api/direct-chat/sessions/${sessionId}`, cookie, {
    method: "PATCH",
    body: patch,
    ...options,
  });
  if (!response.ok) {
    const error = new Error(`Rudder rejected session settings (HTTP ${response.status}): ${text.slice(0, 200)}`);
    error.status = response.status;
    throw error;
  }
}

function sessionErrorResponse(error) {
  const status = error.expired ? 401 : error.status ?? 502;
  return errorResponse(status, error.message, error.expired ? "expired" : undefined);
}

function streamRequest(cookie, sessionId, content, model, signal) {
  return fetch(`${BASE}/stream`, {
    method: "POST",
    headers: {
      cookie,
      "content-type": "application/json",
      accept: "text/event-stream",
      origin: ORIGIN,
      referer: `${ORIGIN}/chat/${sessionId}`,
    },
    body: JSON.stringify({
      sessionId,
      content,
      model: apiModelOf(model),
      webSearch: "auto",
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    }),
    signal,
  });
}

async function* sseEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let cut;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      let event = "message";
      let data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).trimStart();
      }
      if (data) yield { event, data };
    }
  }
}

function usageOf(usage) {
  const input = Number(usage?.inputTokens ?? 0) + Number(usage?.cacheReadInputTokens ?? 0) + Number(usage?.cacheCreationInputTokens ?? 0);
  const output = Number(usage?.outputTokens ?? 0);
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    prompt_tokens_details: { cached_tokens: Number(usage?.cacheReadInputTokens ?? 0) },
  };
}

function chunkOf(id, model, created, delta, finish = null, usage) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
}

const sse = (event) => `data: ${JSON.stringify(event)}\n\n`;

function completionOf(id, model, created, text, thinking, usage) {
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text,
          ...(thinking ? { reasoning_content: thinking } : {}),
        },
        finish_reason: "stop",
      },
    ],
    usage,
  };
}

async function failure(response) {
  const text = (await response.text()).trim();
  let message = "";
  const raw = /event: error\ndata: (.+)/.exec(text)?.[1];
  if (raw) {
    try {
      message = String(JSON.parse(raw).message ?? "");
    } catch {
      message = "";
    }
  }
  if (!message) message = text.slice(0, 800) || `Rudder answered HTTP ${response.status}`;
  if (response.status === 401) return errorResponse(401, EXPIRED, "expired");
  if (response.status === 429 || /quota|rate limit|too many|limit exceeded/i.test(message)) {
    return errorResponse(429, message, "", { "retry-after": "60" });
  }
  return errorResponse(response.status >= 500 ? 502 : response.status, message);
}

function streamErrorResponse(error) {
  const message = String(error?.message ?? error);
  if (/quota|rate limit|too many|limit exceeded/i.test(message)) {
    return errorResponse(429, message, "", { "retry-after": "60" });
  }
  return errorResponse(502, message);
}

async function answer(response, { model, stream, onComplete }) {
  const created = Math.floor(Date.now() / 1000);
  const id = `chatcmpl-rudder-${randomUUID()}`;
  let text = "";
  let thinking = "";
  let usage = null;
  const consume = async () => {
    for await (const event of sseEvents(response.body)) {
      const data = JSON.parse(event.data);
      if (event.event === "chunk") text += String(data.delta ?? "");
      else if (event.event === "thinking") thinking += String(data.delta ?? "");
      else if (event.event === "done") usage = usageOf(data.usage);
      else if (event.event === "error") {
        const error = new Error(String(data.message ?? "Rudder stream failed"));
        error.code = data.code;
        throw error;
      }
    }
  };

  if (!stream) {
    try {
      await consume();
    } catch (error) {
      return streamErrorResponse(error);
    }
    onComplete(text);
    return new Response(JSON.stringify(completionOf(id, model, created, text, thinking, usage ?? usageOf(null))), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode(sse(chunkOf(id, model, created, { role: "assistant", content: "" }))));
        for await (const event of sseEvents(response.body)) {
          const data = JSON.parse(event.data);
          if (event.event === "chunk") {
            const delta = String(data.delta ?? "");
            if (delta) {
              text += delta;
              controller.enqueue(encoder.encode(sse(chunkOf(id, model, created, { content: delta }))));
            }
          } else if (event.event === "thinking") {
            const delta = String(data.delta ?? "");
            if (delta) {
              thinking += delta;
              controller.enqueue(encoder.encode(sse(chunkOf(id, model, created, { reasoning_content: delta }))));
            }
          } else if (event.event === "done") {
            usage = usageOf(data.usage);
          } else if (event.event === "error") {
            throw new Error(String(data.message ?? "Rudder stream failed"));
          }
        }
        onComplete(text);
        controller.enqueue(encoder.encode(sse(chunkOf(id, model, created, {}, "stop", usage ?? usageOf(null)))));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

async function chat(input, init, cookie, sessions) {
  let body;
  try {
    body = await readBody(input, init);
  } catch {
    return errorResponse(400, "Request body must be JSON");
  }
  const model = String(body.model ?? "").replace(`${ID}/`, "") || "th-rudder";
  const { system, turns } = conversationOf(body);
  const last = turns.at(-1);
  if (!last || last.role !== "user") return errorResponse(400, "Rudder needs a final user message");
  const prefix = keyOf(system, turns.slice(0, -1));
  const stream = body.stream !== false;

  const start = async () => {
    const made = await createSession(cookie, apiModelOf(model), init.signal);
    if (made.error) return { error: made };
    try {
      await configureSession(cookie, made.id, { system, body }, { signal: init.signal });
    } catch (error) {
      return { error: { message: String(error?.message ?? error), status: error?.status } };
    }
    const response = await streamRequest(cookie, made.id, flatten(turns), model, init.signal);
    return { id: made.id, response };
  };

  let sessionId = sessions.get(prefix);
  let response;
  if (sessionId) {
    response = await streamRequest(cookie, sessionId, last.text, model, init.signal);
    if (response.status === 404) {
      await response.text();
      sessions.delete(prefix);
      const started = await start();
      if (started.error) return sessionErrorResponse(started.error);
      sessionId = started.id;
      response = started.response;
    }
  } else {
    const started = await start();
    if (started.error) return sessionErrorResponse(started.error);
    sessionId = started.id;
    response = started.response;
  }

  if (!response.ok) return failure(response);
  return answer(response, {
    model,
    stream,
    onComplete(text) {
      remember(sessions, keyOf(system, [...turns, { role: "assistant", text }]), sessionId);
    },
  });
}

async function usageOfAccount(cookie, options = {}) {
  const [profile, quotas, free] = await Promise.all([
    profileOf(cookie, options),
    apiJson("/api/me/chat-quotas", cookie, options),
    apiJson("/api/me/free-tier", cookie, options),
  ]);
  if (profile.error) return profile;
  if (!quotas.response.ok) return { error: `Rudder answered HTTP ${quotas.response.status} for usage` };
  const windows = [];
  const add = (name, used, limit, unit, span) => {
    if (!Number.isFinite(Number(limit)) || Number(limit) <= 0) return;
    const amount = Number(used) || 0;
    windows.push({ name, used: Math.min(100, (amount / Number(limit)) * 100), amount, limit: Number(limit), unit, ...(span ? { span } : {}) });
  };
  add("Web search", quotas.data?.searches?.used, quotas.data?.searches?.limit, "searches", 86_400);
  add("Images", quotas.data?.images?.used, quotas.data?.images?.limit, "images", 86_400);
  add("Videos", quotas.data?.videos?.used, quotas.data?.videos?.limit, "videos", 86_400);
  add("Conversations", quotas.data?.conversations?.held, quotas.data?.conversations?.limit, "conversations");
  return {
    plan: profile.tier ? `Rudder ${profile.tier[0].toUpperCase()}${profile.tier.slice(1)}` : "Rudder",
    user: profile.email,
    ...(free.data?.reset_at ? { until: free.data.reset_at } : {}),
    windows,
  };
}

export async function RudderPlugin(input = {}, _options = {}) {
  return {
    async config(cfg) {
      cfg.provider ??= {};
      cfg.provider[ID] ??= {
        name: "Rudder",
        npm: NPM,
        api: BASE,
        models: fallbackModels(),
      };
      cfg.provider[ID].models ??= fallbackModels();
    },

    provider: {
      id: ID,
      async models(provider, { auth } = {}) {
        const cookie = auth?.type === "oauth" ? auth.access : auth?.key;
        if (!hasSession(cookie)) return provider.models ?? fallbackModels();
        return (await fetchModels(cookie)) ?? provider.models ?? fallbackModels();
      },
    },

    auth: {
      provider: ID,
      maxConcurrency: 2,
      methods: [
        {
          type: "api",
          keyless: true,
          label: "本机 Chrome（自动读取）",
          labels: {
            zh: "本机 Chrome（自动读取）",
            "zh-TW": "本機 Chrome（自動讀取）",
            en: "Local Chrome (auto)",
          },
          async authorize() {
            let header;
            try {
              header = chromeCookieHeader();
            } catch (error) {
              return { type: "failed", error: String(error?.message ?? error).slice(0, 300) };
            }
            if (!header) {
              return {
                type: "failed",
                error: "没有在本机 Chrome / Edge / Brave 里找到 Rudder 登录态。请先登录 rudder.chat，或改用「Rudder Cookie」粘贴。",
              };
            }
            const profile = await profileOf(header);
            if (profile.error) return { type: "failed", error: profile.error };
            return {
              type: "success",
              key: header,
              accountId: profile.email,
              metadata: { mode: "chrome", email: profile.email, tier: profile.tier },
            };
          },
        },
        {
          type: "api",
          label: "Rudder Cookie",
          labels: { zh: "Rudder Cookie", "zh-TW": "Rudder Cookie", en: "Rudder Cookie" },
          prompts: [
            {
              key: "cookie",
              message: "Signed-in rudder.chat Cookie header (sb-auth-auth-token.0 / .1)",
              placeholder: "sb-auth-auth-token.0=...; sb-auth-auth-token.1=...",
              validate: (value) =>
                hasSession(cookieHeaderOf(value))
                  ? undefined
                  : "Cookie 里需要包含 sb-auth-auth-token.0 / .1；可以粘贴整个 Cookie header 或 cURL",
            },
          ],
          async authorize(inputs) {
            const header = cookieHeaderOf(inputs.cookie);
            if (!hasSession(header)) return { type: "failed", error: "Cookie 里没有 sb-auth-auth-token" };
            const profile = await profileOf(header);
            if (profile.error) return { type: "failed", error: profile.error };
            return {
              type: "success",
              key: header,
              accountId: profile.email,
              metadata: { mode: "cookie", email: profile.email, tier: profile.tier },
            };
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth();
        const cookie = auth?.type === "oauth" ? auth.access : auth?.key;
        if (!hasSession(cookie)) throw new Error("Rudder sign-in has no session cookie");
        const sessions = new Map();
        return {
          baseURL: BASE,
          apiKey: "rudder-cookie",
          fetch: async (input, init = {}) => {
            const url = input instanceof Request ? new URL(input.url) : new URL(String(input));
            if (url.pathname.endsWith("/chat/completions")) return chat(input, init, cookie, sessions);
            if (url.pathname.endsWith("/models")) {
              const models = (await fetchModels(cookie, { signal: init.signal })) ?? fallbackModels();
              return Response.json({
                object: "list",
                data: Object.keys(models).map((id) => ({ id, object: "model", owned_by: "rudder" })),
              });
            }
            return errorResponse(404, `Rudder plugin serves chat/completions only (got ${url.pathname})`);
          },
        };
      },

      async usage(getAuth, _provider, options = {}) {
        const auth = await getAuth();
        const cookie = auth?.type === "oauth" ? auth.access : auth?.key;
        if (!hasSession(cookie)) return { error: "Rudder sign-in has no session cookie", signIn: "expired" };
        const usage = await usageOfAccount(cookie, { signal: options.signal });
        if (usage.expired) return { error: usage.error, signIn: "expired" };
        return usage;
      },
    },
  };
}

export default RudderPlugin;
