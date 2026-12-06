# magpie-rudder-auth

把 [Rudder.chat](https://rudder.chat/)（Token Harbor）接进 Magpie，provider id 为 `rudder`。

## Rudder 的模型是什么

Rudder 不是一个让你从模型菜单里挑模型的聊天站，而是 **自动路由**：

- 页面只暴露一个模型：`TH-Rudder`（接口 id `th-rudder:free`，family `tokenharbor`，tier `high`）。
- 官方 About 页说明：每条消息先判断任务类型（日常、数学、编程、复杂推理），再发给 Rudder 自己的评测里该类型得分最高的模型；评测每 3 小时跑一次，每轮 32 道题，由两个不同家族的独立评审打分；每 4 小时检查新模型。
- 所以站点不公开底层模型名称。`/api/me/free-tier` 会列出免费额度池的 4 个内部 id：`deepseek-v4-flash`、`mimo-v2.6-flash`、`mimo-v2.5`、`deepseek-v4.1-flash`；但模型的页面 props 和会话接口只暴露 `th-rudder:free`。
- 用接口逐个尝试上面这些 id，以及 `th-rudder-pro`、`th-rudder`，服务端都会把 session 归一成 `th-rudder:free`，`done.model` 始终返回 `th-rudder`，billing 为 `free`。因此插件不去伪造多个模型，只展示服务端真正列出的模型。
- 当前免费账号的模型页只有这一项；插件会从账号的聊天页 props 读取实际可用模型，付费账号如果列出了 `th-rudder-pro` 也会自动出现。

模型能力（插件声明）：文本输入输出、4k 输出、200k 上下文、支持思考（SSE `thinking` 事件），**不支持工具调用和图片附件**（网页端支持图片，但插件 v0.1 未实现上传；先按文本使用）。

## 走哪条接口

Rudder 网页聊天使用自己的会话 API：

```text
POST https://rudder.chat/api/direct-chat/sessions   # 创建会话
PATCH https://rudder.chat/api/direct-chat/sessions/{id}  # system_prompt / temperature / top_p / max_output_tokens
POST https://rudder.chat/api/direct-chat/stream     # SSE: citation / thinking / chunk / done
```

插件把 OpenAI Chat Completions 转成这套接口：

- Magpie 传入的 `messages` 先按“前缀”匹配已有 Rudder 会话；命中就只发最新一条 user 消息，让服务端复用上下文。
- 没命中就新建会话，并把完整对话压平成一条消息。
- `thinking` 增量映射为 `reasoning_content`，`chunk` 映射为 `content`，`done.usage` 映射为 OpenAI usage。
- `webSearch` 固定为 `auto`，和网页默认一致；时区取本机。

## 登录

`magpie login rudder` 有两种方式：

1. **本机 Chrome（自动读取）**：macOS 下会自动扫描 Chrome / Edge / Brave 的 profile，用 Keychain 里的 `Chrome Safe Storage` 解密 `sb-auth-auth-token.0/.1`。只要本机浏览器登录过 rudder.chat，这一步无需粘贴。
2. **Rudder Cookie**：粘贴 Cookie header 或整段 cURL。只需要：

```text
sb-auth-auth-token.0=...; sb-auth-auth-token.1=...
```

从 Chrome DevTools → Network → 任一 `rudder.chat` 请求 → Copy as cURL，整段粘进来也可以。插件只保留 Supabase 登录 Cookie 和少量站点 Cookie，不会保存 `_ga` 等分析 Cookie。

Windows 下 Chrome 的 Cookie 加密方式不同，自动读取会提示失败；请用 Cookie 粘贴。多账号：一个 Cookie 一个账号，Magpie 会自动分账号。

## 安装

```sh
magpie plugin add /path/to/magpie-rudder-auth
magpie plugin login rudder
magpie plugin list | grep rudder
magpie provider test rudder th-rudder
```

## 用量

账号卡片读取：

- `GET /api/me/profile` → 邮箱、订阅级别
- `GET /api/me/chat-quotas` → 搜索 / 图片 / 视频 / 会话配额
- `GET /api/me/free-tier` → 免费额度重置时间

站点 About 页写的免费限制：每分钟 10 条、每小时 200 条消息；搜索 200 次/天、图片 10 张/天、视频 5 个/天、会话 200 个。

## 已知限制

- 不支持 OpenAI tools / function calling；Rudder 的网页 API 本身没有 tools 字段。
- 不支持图片、文件附件（网页 API 需要先调 `/api/direct-chat/upload`，暂未接）。
- Rudder 的 `system_prompt` 最多 1500 字符；插件会截断到 1500，避免上游 400。Codex 这类超长系统提示只有前 1500 字符会生效。
- `citation` 事件不会拼进回答正文；模型通常会在正文里自己引用来源。
- 会话是服务端临时会话（`temporary: true`），插件进程重启后无法关联旧会话，会新建一个。
