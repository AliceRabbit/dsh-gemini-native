# Gemini Native

[简体中文](./README.md) | **English**

A Gemini provider plugin for DeepSeek Harness built on Google's official Gen AI SDK, supporting both the official Gemini API and compatible endpoints.

## Features

- **Native capabilities**: Streaming responses, thinking summaries, image understanding, and tool calling.
- **Flexible endpoints & models**: Custom API URLs, one-click model fetching, and per-model context window and output limits.
- **Rate-limit retries**: Automatic exponential backoff for `429` rate limits, temporary quota errors, and transient network failures.
- **Optional routing shield**: Adjusts the default DeepSeek Harness prompt opening to avoid Gemini upstream model routing downgrades.

## Installation & Setup

Supports **DeepSeek Harness 0.2.x** (from `0.2.1-rc.3`) and **0.3.x** (from `0.3.0-rc.1`). Desktop bundles its runtime. For the CLI, follow the Node.js requirements of your DSH version: `0.3.0-rc.1` requires Node.js `^24.22.3 || >=26.13.1`.

**GUI (Recommended)**

1. Open **Plugins** in the left sidebar and click **Add plugin**.
2. Enter `https://github.com/AliceRabbit/dsh-gemini-native` (or `dsh-gemini-native` if published on npm, or the local path to a `.tgz` archive from [Releases](https://github.com/AliceRabbit/dsh-gemini-native/releases/latest)) and confirm.

**CLI**

```bash
dsh plugin --profile <profile> add https://github.com/AliceRabbit/dsh-gemini-native
```

**Setup**

1. Open **Settings → Models → Gemini → Edit** and enter your API key (or leave it blank to use the `GEMINI_API_KEY` environment variable).
2. If using a compatible gateway, expand **Customized settings**, set your **API endpoint**, and save, then select a Gemini model in the conversation composer.

> Supports text and image input only; image, audio, and video generation are not included.

## Configuration

- **Models**: The default list includes Gemini 4 Hydrogen, Neon, and Carbon. If you have a custom list, use **Fetch models** to add models from your endpoint without resetting your settings.
- **Thinking levels**: Choose a level after selecting a model in the conversation. Hydrogen and Neon default to `high` and go up to `xhigh`; Carbon and Argon default to `medium` and go up to `high`; Gemini 3.5 Flash-Lite defaults to `minimal`.
- **Rate-limit & error retries**: Enabled by default (up to 5 retries, 5–30s backoff). Adjust the limits in **Customized settings**, or turn it off to use the default Harness retry policy.

## Routing shield (optional)

Routing shield is **off** by default and can be toggled under **Settings → Models → Gemini → Customized settings → Routing shield**:

- Joins the opening sentences of the default DeepSeek Harness system prompt to avoid Gemini upstream routing downgrades.
- **Zero extra token overhead** and fully prefix-cache friendly. Saved changes apply to subsequent requests.

You can also enable `routingShield` in Cordis configuration:

```yaml
- id: llm-gemini-native
  config:
    routingShield: true
```

## License

[MIT](./LICENSE)
