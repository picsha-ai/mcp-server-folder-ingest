# Picsha Folder Ingest

`@picsha-ai/mcp-ingest-folder`. The command is `picsha-ai-mcp-ingest-folder`, with `picsha` as a short alias.

Uploads a folder tree from this computer into a Picsha library. Folders become collections and tags, and files the library already holds are skipped. An interrupted import resumes where it stopped.

It comes in two forms that share one core:

- **`picsha`**: a command-line tool.
- **`picsha mcp`**: a local MCP server with six tools (`sign_in`, `scan_folder`, `ingest_folder`, `get_ingest_status`, `list_ingest_jobs`, `cancel_ingest`) for Claude Desktop, Claude Code or any MCP client.

## Status

Version 0.1.2, on npm as [`@picsha-ai/mcp-ingest-folder`](https://www.npmjs.com/package/@picsha-ai/mcp-ingest-folder). The Claude Desktop bundle is on the [releases page](https://github.com/picsha-ai/mcp-server-folder-ingest/releases). It is listed on the [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=ai.picsha/folder-ingest) as `ai.picsha/folder-ingest`. It needs Picsha API 1.0.178 or later.

## Install

Node 20 or later.

```bash
npm install -g @picsha-ai/mcp-ingest-folder   # puts `picsha` on your PATH
```

Or run it without installing: `npx @picsha-ai/mcp-ingest-folder scan ~/Pictures/Brand`.

## Build from source

```bash
npm install
npm run build
npm link            # puts `picsha` on your PATH
```

## Signing in

`picsha login` signs in to Picsha the way the hosted Picsha connectors do. It shows a link and a code, opens the browser, and waits for you to approve. Then it asks which library imports go to; the default is the one the Picsha connector uses, so imports show up there. In Claude the `sign_in` tool does the same: Claude shows you the link and code.

- The sign-in is saved in `~/.picsha/credentials.json` (mode 600) and refreshed automatically. `picsha logout` revokes it.
- An API key still works and takes priority: `PICSHA_API_KEY`, or `picsha login --key`. A key belongs to one library.
- `picsha library "<name>"` (or `sign_in` with `library`) switches the library for later imports. A running import keeps its library.
- Signing in needs Picsha API 1.0.178 (`GET /v1/me/libraries`).

## Command line

```bash
picsha login                          # sign in in the browser and choose a library
picsha login --key                    # or paste an API key (sk_...); saved to ~/.picsha/config.json, mode 600
picsha library                        # your libraries; `picsha library "<name>"` switches
picsha whoami                         # which library imports go to
picsha logout                         # sign out and forget a stored key
picsha scan ~/Pictures/Brand          # the plan; uploads nothing
picsha ingest ~/Pictures/Brand        # asks, then uploads with a progress bar; Ctrl-C stops, re-run resumes
picsha status                         # latest job
picsha jobs
picsha cancel <jobId>
```

Options for `scan` and `ingest`:

| Option | Effect |
| --- | --- |
| `--mapping` | One of `collections-and-tags` (default), `top-level`, `tags-only`, `single-collection` or `none`. |
| `--collection <name>` | Names the collection for files at the top of the folder. |
| `--include` / `--exclude <glob>` | Limit which files are taken. Both can be repeated. |
| `--duplicates skip\|upload` | Sets what happens to duplicates. |
| `--no-analysis` | Turns off AI analysis. |
| `--concurrency <n>` | Number of files uploaded at once. |
| `--include-cloud-only` | Also takes online-only files. |
| `--max-files <n>` | Caps the number of files. |
| `--yes` | Skips the confirmation. |
| `--json` | Prints JSON output. |

Exit codes: 0 means done, 1 means some files failed or the run was cancelled, and 2 means a usage, path or key problem.

### How folders map

With the default `collections-and-tags`, each file goes into the collection named by its folder path. For example, `animals/cats/tabby.jpg` goes into **animals/cats** and `animals/cat.jpg` into **animals**. Each file also gets one tag per folder name. A collection name is reused, never duplicated: importing more of `animals` later adds to the same collection. Camera folders such as `DCIM` and `100CANON` are dropped from the path.

## Install in Claude

There are two packages, both built by `npm run package`:

- **Claude plugin:** the `plugin/` folder, listed by `.claude-plugin/marketplace.json`. This is the route to Claude's plugin directory. In Claude Code:

  ```
  /plugin marketplace add picsha-ai/mcp-server-folder-ingest
  /plugin install picsha-folder-ingest@picsha-ai
  ```

  With Claude Code 2.1.275 or later, `/plugin install picsha-folder-ingest --marketplace picsha-ai/mcp-server-folder-ingest` does both in one step.

  The plugin asks for the folders Claude may import and, optionally, an API key (kept in Claude's credential store). Without a key, Claude signs in with the `sign_in` tool. Its README is what the directory shows.
- **Claude Desktop bundle:** `bundles/picsha-folder-ingest-<version>.mcpb`. Open the file to install it in Claude Desktop. The directory no longer lists `.mcpb` bundles, so this is for direct installs, for example from a GitHub release.

Both run the same single file, `plugin/server/picsha-folder-ingest.cjs`, with plain `node` (20 or later). It is built from `src/` and committed so that plugin installs need no `npm install`. After changing `src/`, run `npm run package`: a test fails if the committed file is out of date.

## MCP server

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "picsha-ingest-folder": {
      "command": "picsha",
      "args": ["mcp", "/Users/you/Pictures/Brand"]
    }
  }
}
```

Claude Code:

```bash
claude mcp add picsha-ingest-folder -- picsha mcp ~/Pictures/Brand
```

Without a global install, use `npx` as the command:

```json
{
  "mcpServers": {
    "picsha-ingest-folder": {
      "command": "npx",
      "args": ["-y", "@picsha-ai/mcp-ingest-folder", "mcp", "/Users/you/Pictures/Brand"]
    }
  }
}
```

The server uses the sign-in from `picsha login` (or Claude signs in with `sign_in`). To use an API key instead, add `PICSHA_API_KEY` to its environment.

The server reads only folders inside its allowed roots. These come from the `mcp` arguments, `PICSHA_ALLOWED_ROOTS` (separated by `:`, or `;` on Windows) and `allowedRoots` in `~/.picsha/config.json`. Some folders are always refused: the filesystem root, the home folder itself, dot-folders and system folders. Logs go to stderr and `~/.picsha/logs/mcp.log`.

## Settings

| Variable | Default |
| --- | --- |
| `PICSHA_API_KEY` | from `~/.picsha/config.json`; without one, the saved sign-in |
| `PICSHA_API_URL` | `https://api.picsha.ai/v1` |
| `PICSHA_OAUTH_ISSUER` | `https://clerk.picsha.ai` |
| `PICSHA_OAUTH_CLIENT_ID` | the built-in "Picsha Folder Ingest" client |
| `PICSHA_ALLOWED_ROOTS` | none |
| `PICSHA_HOME` | `~/.picsha` (config, job records, logs) |

## Privacy Policy

Picsha AI's privacy policy covers this tool: https://www.picsha.ai/privacy.

The tool sends data to three places:

- **Picsha's sign-in service** (`clerk.picsha.ai`), only when signing in or refreshing a sign-in: the OAuth client id, device code and refresh token.
- **The Picsha API** (`api.picsha.ai`): the API key or sign-in token, the chosen library, file hashes, file names and the metadata below.
- **Picsha's storage** (`picsha-assets.s3.us-east-1.amazonaws.com`): the file bytes, through presigned URLs that never see the key.

Each asset records this metadata: `source_path` (relative to the imported folder), `source_root` (the folder's name), `category_path`, `content_sha256` and `ingest_job`. The full local path is not sent. Nothing else leaves the computer, and the tool only reads the folder. It does not send telemetry. The key and sign-in tokens are never written to job records, logs or tool results.

## XMP sidecars

An `.xmp` file goes with the file of the same name in the same folder, matched the way Picsha's ingest matches them:
- `photo.cr3.xmp` names the whole file.
- `photo.xmp` names the stem. It goes with the raw rather than the JPEG of a RAW+JPEG pair.

The sidecar is uploaded after its file and tagged with the file's asset. Picsha then:
- merges the XMP into the file's metadata;
- adds its keywords;
- fills an empty title and description (never one a person typed);
- keeps it as the file's sidecar.

An `.xmp` with no file of that name, or whose file is skipped (a duplicate, for instance), is not uploaded.

## License

[MIT](LICENSE)

## Development

```bash
npm test           # unit tests + integration tests against a local mock of the Picsha API
npm run typecheck
```

`npm run package` builds the single-file server and the `.mcpb`. Check the plugin with `claude plugin validate plugin --profile directory --strict`.

Tests never call the real API. The fixtures are generated under `test/tmp/`, which is gitignored.
