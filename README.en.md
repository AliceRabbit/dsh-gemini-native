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

**Install and update via Discover (recommended)**

1. Open **Plugins → Discover → Manage indexes → Add index**. If Discover is missing, enable custom plugin indexes under experimental plugins first.
2. Paste `https://github.com/AliceRabbit/dsh-gemini-native` and leave the index path and Git ref blank. Alternatively, use the [raw JSON index](https://raw.githubusercontent.com/AliceRabbit/dsh-gemini-native/main/index.json) URL.
3. Select the index, install **Gemini Native**, and enable it. Refresh this index in **Discover** and choose **Update** when a newer compatible release appears.

The index lists stable releases starting at `v2.2.0`, each pinned to its full Git commit. If you installed from a local directory, archive, or unpinned repository URL, confirm the plugin appears in Discover, note your custom settings, then uninstall the old copy and install once through Discover. Adding the index alone does not change your installation source.

**Other installation methods (manual updates)**

Without Discover, use **Plugins → Add plugin** with a `.tgz` from [Releases](https://github.com/AliceRabbit/dsh-gemini-native/releases/latest), or run:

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
