# Picsha Folder Ingest

Upload folders from your computer into a [Picsha AI](https://www.picsha.ai) library by asking Claude. Each folder path becomes a collection ("animals/cats") and each folder name a tag. Files the library already holds are skipped. An XMP sidecar next to a photo supplies its title, description and keywords. Imports run in the background and resume after an interruption.

## Install

In Claude Code:

```
/plugin marketplace add picsha-ai/mcp-server-folder-ingest
/plugin install picsha-folder-ingest@picsha-ai
```

With Claude Code 2.1.275 or later, `/plugin install picsha-folder-ingest --marketplace picsha-ai/mcp-server-folder-ingest` does both in one step.

In the Claude desktop app, add the marketplace `picsha-ai/mcp-server-folder-ingest` under **Add plugins** and install **Picsha Folder Ingest**.

## Setup

When you enable the plugin, Claude asks for:

- **Folder Claude may import**: Claude can read only folders inside this one.
- **More folders** (optional): other folders, separated by `:` on macOS or `;` on Windows.
- **Picsha API key** (optional): leave it empty to sign in instead. A key (`sk_...`) from the Picsha dashboard is kept in Claude's credential store, and files go to the library it belongs to.

Your home folder itself, system folders and hidden (dot) folders are always refused.

**Signing in.** The first time Claude needs Picsha, it gives you a link and a code. Open the link, check the code and approve. Imports then go to the same library as the Picsha connector; say "import into my personal library" (or another library's name) to switch. The sign-in is saved in `~/.picsha/credentials.json`, readable only by you, and renews itself.

## Use

Ask Claude, for example:

- "Scan ~/Pictures/Brand and tell me what would be imported." This is a dry run: it shows the library, file counts, skipped files, duplicates, collections and tags, and uploads nothing.
- "Import ~/Pictures/Brand into Picsha with AI analysis off."
- "How is the import going?" or "Stop the import."

## Tools

| Tool | What it does |
| --- | --- |
| `sign_in` | Signs in to Picsha in the browser, and shows or switches the library imports go to. |
| `scan_folder` | Dry run: the import plan for a folder. |
| `ingest_folder` | Starts the import in the background, or resumes an unfinished one. |
| `get_ingest_status` | Progress: counts, bytes, rate, time left and failures. |
| `list_ingest_jobs` | Recent imports on this computer. |
| `cancel_ingest` | Stops an import. Uploaded files stay; importing again resumes it. |

## What it runs, reads and sends

- **Runs:** `node server/picsha-folder-ingest.cjs mcp`, a local MCP server built from the TypeScript source in this repository (`src/`). It needs Node.js 20 or later.
- **Reads:** only files inside the folders you allowed. It never changes, moves or deletes them.
- **Writes on this computer:** your sign-in (`credentials.json`, readable only by you), import records and a log in `~/.picsha/` (`%USERPROFILE%\.picsha\` on Windows). Records and logs never contain the API key or sign-in tokens.
- **Sends to Picsha's sign-in service** (`clerk.picsha.ai`), only when signing in or renewing the sign-in: the plugin's client id, the sign-in code and the refresh token.
- **Sends to the Picsha API** (`api.picsha.ai`), over HTTPS with your sign-in or API key and the library you chose:
  - each file's SHA-256 hash, to skip files the library already holds;
  - the collection names to create;
  - for each uploaded file: its name, its path relative to the imported folder, the folder's name, its hash, and the import id.
- **Sends to Picsha's storage** (`picsha-assets.s3.us-east-1.amazonaws.com`): the file contents, uploaded through short-lived presigned URLs. These requests carry no API key or sign-in token.
- **Changes in Picsha:** it only adds assets and collections. It deletes nothing, except an extra copy Picsha creates when two imports upload the same file at once.
- **Sends nothing else:** no telemetry, and the full path on your computer is not sent.

## Privacy Policy

Picsha AI's privacy policy covers this plugin: https://www.picsha.ai/privacy. In short, the plugin sends Picsha only what is listed above, to upload your files into your own library.

## Licence

MIT. Source, issues and the command-line version of this tool: https://github.com/picsha-ai/mcp-server-folder-ingest
