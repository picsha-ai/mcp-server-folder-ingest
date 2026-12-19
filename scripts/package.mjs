// Builds the two ways the tool is installed without npm:
//
// 1. plugin/server/picsha-folder-ingest.cjs: the whole CLI and MCP server as
//    one readable (unminified) CommonJS file, run with plain `node`. The Claude
//    plugin in plugin/ ships it, since plugin installs have no node_modules.
// 2. bundles/picsha-folder-ingest-<version>.mcpb: the Claude Desktop bundle,
//    the same file plus packaging/manifest.json and the icon.
//
// Usage: npm run package
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { bundleOptions, repoRoot as root, SERVER_FILE as serverFile } from './bundle-options.mjs';

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

// The version the server reports must match the package's.
const engineSrc = fs.readFileSync(path.join(root, 'src/core/engine.ts'), 'utf8');
const versionInSource = /export const VERSION = '([^']+)'/.exec(engineSrc)?.[1];
if (versionInSource !== pkg.version) {
    throw new Error(`src/core/engine.ts VERSION is ${versionInSource}, package.json is ${pkg.version}`);
}

// 1. One server file
const pluginServer = path.join(root, 'plugin/server', serverFile);
await build({ ...bundleOptions(pkg.version), outfile: pluginServer });
console.log(`built ${path.relative(root, pluginServer)} (${(fs.statSync(pluginServer).size / 1024).toFixed(0)} KiB)`);

// Keep the plugin's version in step
const pluginJsonPath = path.join(root, 'plugin/.claude-plugin/plugin.json');
const pluginJson = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
if (pluginJson.version !== pkg.version) {
    pluginJson.version = pkg.version;
    fs.writeFileSync(pluginJsonPath, JSON.stringify(pluginJson, null, 2) + '\n');
}

// 2. The .mcpb bundle
const stage = path.join(root, 'bundles/stage');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(path.join(stage, 'server'), { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packaging/manifest.json'), 'utf8'));
delete manifest.$schema;
manifest.version = pkg.version;
manifest.server.entry_point = `server/${serverFile}`;
manifest.server.mcp_config.args[0] = `\${__dirname}/server/${serverFile}`;
fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
fs.copyFileSync(pluginServer, path.join(stage, 'server', serverFile));
fs.copyFileSync(path.join(root, 'packaging/icon.png'), path.join(stage, 'icon.png'));
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(stage, 'LICENSE'));

const mcpb = path.join(root, 'node_modules/.bin/mcpb');
const out = path.join(root, 'bundles', `picsha-folder-ingest-${pkg.version}.mcpb`);
execFileSync(mcpb, ['validate', path.join(stage, 'manifest.json')], { stdio: 'inherit' });
execFileSync(mcpb, ['pack', stage, out], { stdio: 'inherit' });
fs.rmSync(stage, { recursive: true, force: true });
console.log(`packed ${path.relative(root, out)}`);
