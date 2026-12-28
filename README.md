# Gemini Native

**简体中文** | [English](./README.en.md)

基于 Google 官方 Gen AI SDK 的 DeepSeek Harness 插件，支持官方 Gemini API 及各类兼容接口。

## 特性

- **原生体验**：支持流式回复、深度思考（Thinking）、图片输入与多轮工具调用。
- **灵活接入**：支持自定义 API 地址，一键拉取服务端可用模型，也可按需配置上下文窗口与最大输出上限。
- **限流自动重试**：遇到 `429` 限流、临时配额不足或网络波动时自动按指数退避重试。
- **可选防降智**：微调系统提示词首句分隔，避免 Gemini 上游对 DeepSeek Harness 默认提示词触发模型路由降级。

## 安装与配置

支持 **DeepSeek Harness 0.4.x**（从 `0.4.0-rc.1` 起），同时兼容 **0.3.x**（从 `0.3.0-rc.1` 起）和 **0.2.x**（从 `0.2.1-rc.3` 起）。桌面版自带运行时；命令行版 `0.4.0-rc.1` 需要 Node.js `^24.22.3 || >=26.13.1`。

**通过「发现」安装和更新（推荐）**

1. 打开 **插件 → 发现 → 管理索引源 → 添加索引源**。如果没有「发现」，先在实验性插件中启用自定义插件索引。
2. 粘贴 `https://github.com/AliceRabbit/dsh-gemini-native`，索引文件路径和 Git 引用留空。也可直接使用 [JSON 索引](https://raw.githubusercontent.com/AliceRabbit/dsh-gemini-native/main/index.json) 的地址。
3. 选中该索引，在 **Gemini Native** 卡片上点击 **安装** 并启用。以后在 **发现** 中刷新该索引，有兼容的新版本时点击 **更新**。

索引从 `v2.2.0` 起收录正式版，每个版本固定到完整 Git 提交。原先从本地目录、压缩包或未固定提交的仓库地址安装的用户，请先确认「发现」里能看到插件，记下自定义设置，再卸载旧副本并从「发现」安装一次。仅添加索引不会改变已有安装来源。

**其他安装方式（手动更新）**

没有「发现」的版本可在 **插件 → 添加插件** 中选择从 [Releases](https://github.com/AliceRabbit/dsh-gemini-native/releases/latest) 下载的 `.tgz`，也可使用命令行：

```bash
dsh plugin --profile <profile> add https://github.com/AliceRabbit/dsh-gemini-native
```

**接入配置**

1. 前往 **设置 → 模型 → Gemini → 编辑**，填入 API 密钥（或留空读取 `GEMINI_API_KEY` 环境变量）。
2. 如使用第三方兼容服务，展开 **自定义设置** 修改 **API 地址** 并保存，即可在会话中选用 Gemini 模型。

> 本插件用于文本与多模态理解对话，不包含图片、音频或视频生成能力。

## 自定义设置

- **模型列表**：默认包含 Gemini 4 Hydrogen、Neon、Carbon 等模型。已自定义列表时，可点击 **获取模型列表** 从当前接口添加新模型，无需重置现有配置。
- **推理等级**：在会话中选择模型后调整。Hydrogen 和 Neon 默认 `high`，最高 `xhigh`；Carbon 和 Argon 默认 `medium`，最高 `high`；Gemini 3.5 Flash-Lite 默认 `minimal`。
- **限流与错误重试**：默认开启（最多重试 5 次，等待 5–30 秒），可在自定义设置中调整次数与间隔，或关闭以恢复默认策略。

## 防降智（可选）

防降智默认**关闭**，可在 **设置 → 模型 → Gemini → 自定义设置 → 防降智** 中一键开启：

- 仅合并 DeepSeek Harness 默认系统提示词首句分隔，避免 Gemini 上游对默认提示词触发模型路由降级。
- **零额外 token 开销**，不影响隐式前缀缓存，保存后对后续请求生效。

如果你通过配置文件管理插件，也可以直接在 `llm-gemini-native` 配置中开启：

```yaml
- id: llm-gemini-native
  config:
    routingShield: true
```

## 许可证

[MIT](./LICENSE)
