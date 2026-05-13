# opencode-chat-file-saver

> OpenCode plugin that saves user-uploaded files to disk — even when the model can't read them.

When you attach a file (image, document, etc.) to an OpenCode chat, some models reject it with errors like *"this model does not support image input"*. The file data vanishes — or so it seems. OpenCode still stores it in its internal database, but nothing saves it to your project.

**opencode-file-saver** ensures every file you upload is persisted to disk, regardless of whether the model accepts it:

- **On success** — saves files from `chat.message` parts to `.opencode/uploads/<session>/`
- **On rejection** — scans OpenCode's SQLite database for file parts the model never processed and recovers them
- **After saving** — injects the file paths into the system prompt so the model knows where to find them on disk

## How it works

```
User attaches photo.jpeg
       ↓
Model supports images?
   YES → chat.message hook fires → file saved to .opencode/uploads/
                                    ↓
                              system.transform injects path into prompt
                                    ↓
                              Model can reference the file path in tools

   NO  → Model rejects ✗
       ↓
       session.error fires
       ↓
       Plugin scans opencode.db for file data
       ↓
       File recovered to .opencode/uploads/<session>/
       ↓
       system.transform injects path on next message
```

## Hooks used

| Hook | Purpose |
|------|---------|
| `chat.message` | Saves file parts from successful messages |
| `experimental.chat.system.transform` | Injects saved file paths into the system prompt |
| `event` (`session.deleted`) | Cleans up files when a session is deleted |
| `event` (`session.error`) | Scans OpenCode's database for rejected/unsaved file parts |

## Installation

### From npm (recommended)

```bash
opencode plugin opencode-file-saver
```

Or add to your `opencode.json`:

```json
{
  "plugin": ["opencode-file-saver"]
}
```

### From source

1. Clone the repo and build:

```bash
git clone https://github.com/ruizlenato/opencode-file-saver.git
cd opencode-file-saver
npm install && npm run build
```

2. Copy the compiled plugin to OpenCode's plugin directory:

```bash
cp dist/index.js ~/.opencode/plugins/file-saver.js
```

Or install as an npm package locally:

```bash
npm install ./opencode-file-saver --save
```

## Configuration

No configuration needed. The plugin works out of the box.

Files are saved to `.opencode/uploads/<session-id>/` within your project directory. The directory structure looks like:

```
.opencode/
  uploads/
    ses_abc123/
      1747145600000_photo.jpeg
      1747145600000_prt_xxx_screenshot.png
    _archived/
```

## DB Recovery

When a model rejects a file attachment, OpenCode stores the file data in its SQLite database (`~/.local/share/opencode/opencode.db`) before attempting to send it to the model. This plugin detects `session.error` events and queries that database for any file parts that were never delivered, recovering them to disk.

The scanner supports two backends:

1. **Bun's built-in `Database`** — used automatically when running in Bun
2. **`sqlite3` CLI** — fallback if Bun's SQLite API is unavailable

## License

MIT