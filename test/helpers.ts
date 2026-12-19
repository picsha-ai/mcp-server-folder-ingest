import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockPicsha, TEST_KEY } from './mock-api.js';

// Fixtures live inside the repository: the uploader refuses system folders,
// and the OS temp folder (/var/folders, /tmp) is one.
const TMP_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tmp');

export function tempDir(label: string): string {
    const dir = path.join(TMP_ROOT, `${label}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

export function removeTemp(dir: string) {
    fs.rmSync(dir, { recursive: true, force: true });
}

export function writeTree(root: string, files: Record<string, Buffer | string>) {
    for (const [rel, content] of Object.entries(files)) {
        const file = path.join(root, ...rel.split('/'));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }
}

const bytes = (n: number) => crypto.randomBytes(n);

/**
 * The spec's fixture: 60 files in three top-level folders plus a few odd ones,
 * a branch nested three deep, five duplicates, junk, an empty file, an
 * unsupported type and non-ASCII names (one written in NFD, as macOS often does).
 */
export function specFixture(root: string) {
    const files: Record<string, Buffer | string> = {};
    const shared: Buffer[] = [];
    for (let i = 1; i <= 15; i++) {
        const b = bytes(1000 + i);
        if (i <= 5) shared.push(b);
        files[`Products/p-${String(i).padStart(2, '0')}.jpg`] = b;
        files[`Lifestyle/l-${String(i).padStart(2, '0')}.jpg`] = bytes(1100 + i);
        files[`Brand/b-${String(i).padStart(2, '0')}.png`] = bytes(1200 + i);
    }
    shared.forEach((b, i) => { files[`Brand/zz-dup-${i + 1}.png`] = b; }); // 5 duplicates of Products/p-01..05
    Object.assign(files, {
        'logo.png': bytes(900),
        'Products/boot.jpg': bytes(800),
        'Products/Jackets/Rain/teal.jpg': bytes(700),
        'Lifestyle/2026 Spring/hike.jpg': bytes(600),
        'Trip/DCIM/100CANON/IMG_0001.jpg': bytes(500),
        'Café/été.jpg': bytes(400), // NFD on disk
        'Lifestyle/naïve résumé.pdf': bytes(300),
        // Skipped
        '.DS_Store': 'junk',
        'Products/Thumbs.db': 'junk',
        'Products/._boot.jpg': 'junk',
        'Brand/~$draft.docx': 'junk',
        '.secret/hidden.jpg': bytes(10),
        'Products/empty.jpg': '',
        'notes.xyz': 'unsupported',
    });
    writeTree(root, files);
    return { uploadable: 45 + 5 + 7, duplicates: 5 };
}

/** Every file under root with its size and modified time, to prove a run changed nothing. */
export function snapshot(root: string): string {
    const lines: string[] = [];
    const visit = (dir: string) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) visit(p);
            else {
                const st = fs.statSync(p);
                lines.push(`${path.relative(root, p)} ${st.size} ${st.mtimeMs}`);
            }
        }
    };
    visit(root);
    return lines.join('\n');
}

export interface TestEnv {
    api: MockPicsha;
    home: string;
    folder: string;
    cleanup: () => Promise<void>;
}

export async function setupEnv(label: string): Promise<TestEnv> {
    const api = await new MockPicsha().start();
    const home = tempDir(`${label}-home`);
    const folder = tempDir(`${label}-src`);
    const saved = { ...process.env };
    process.env.PICSHA_HOME = home;
    process.env.PICSHA_API_URL = api.apiUrl;
    process.env.PICSHA_API_KEY = TEST_KEY;
    process.env.PICSHA_RETRY_BASE_MS = '1';
    delete process.env.PICSHA_ALLOWED_ROOTS;
    return {
        api, home, folder,
        cleanup: async () => {
            await api.stop();
            removeTemp(home);
            removeTemp(folder);
            for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
            Object.assign(process.env, saved);
        },
    };
}
