// XMP sidecars. `photo.xmp` (or `photo.cr3.xmp`) beside `photo.cr3` is not an
// asset of its own: it is uploaded after its photo and registered with
// `metadata.sidecar_of` naming the photo's asset. Picsha then pairs the two:
// the XMP's tags are merged into the photo's file metadata, its keywords added
// to the photo's, its title and description fill the photo's empty fields, and
// it becomes the photo's sidecar.
//
// The matching rules mirror the server's sidecar pairing, limited to the same
// folder, so the tool and the server agree on which file a sidecar describes.
import path from 'node:path';
import type { PlanFile } from './plan.js';

const DELIVERY_FORMATS = /\.(jpe?g|png|webp|gif|heic|heif|avif)$/i;

export function isSidecarName(name: string): boolean {
    return /\.xmp$/i.test(name);
}

function withoutExtension(name: string): string {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(0, dot) : name;
}

/** 2 when the sidecar names the whole file (`photo.cr3.xmp`), 1 when it names its stem (`photo.xmp`), 0 otherwise. */
export function sidecarMatch(sidecarName: string, fileName: string): 0 | 1 | 2 {
    const base = sidecarName.replace(/\.xmp$/i, '').toLowerCase();
    const file = fileName.toLowerCase();
    if (!base || !file || isSidecarName(file)) return 0;
    if (file === base) return 2;
    return withoutExtension(file) === base ? 1 : 0;
}

/**
 * Gives each sidecar the file it describes in the same folder (`sidecarOf`):
 * the file it names in full, else a raw or other working file over a JPEG of
 * the same name (a RAW+JPEG pair's sidecar is the raw's), else the first by
 * name. A file keeps one sidecar, the closest match. A sidecar with no file
 * is skipped. Sidecars get no collection and no tags: once paired, their
 * asset is folded into the photo's.
 */
export function pairSidecars(files: PlanFile[]): void {
    const byDir = new Map<string, PlanFile[]>();
    for (const f of files) {
        if (f.kind === 'sidecar') continue;
        const dir = path.posix.dirname(f.rel);
        let list = byDir.get(dir);
        if (!list) byDir.set(dir, (list = []));
        list.push(f);
    }

    const claimed = new Map<string, { sidecar: PlanFile; match: number }>();
    for (const sidecar of files) {
        if (sidecar.kind !== 'sidecar') continue;
        sidecar.mapping = { ...sidecar.mapping, collection: null, tags: [] };
        const name = path.posix.basename(sidecar.rel);
        const partner = (byDir.get(path.posix.dirname(sidecar.rel)) ?? [])
            .map(c => ({ c, match: sidecarMatch(name, path.posix.basename(c.rel)), working: DELIVERY_FORMATS.test(c.rel) ? 0 : 1 }))
            .filter(s => s.match > 0)
            .sort((a, b) => b.match - a.match || b.working - a.working || a.c.rel.localeCompare(b.c.rel))[0];
        if (!partner) {
            sidecar.action = 'skip';
            sidecar.reason = 'sidecar_without_file';
            continue;
        }
        sidecar.sidecarOf = partner.c.rel;
        const held = claimed.get(partner.c.rel);
        if (held && held.match >= partner.match) {
            sidecar.action = 'skip';
            sidecar.reason = 'sidecar_without_file';
        } else {
            if (held) { held.sidecar.action = 'skip'; held.sidecar.reason = 'sidecar_without_file'; }
            claimed.set(partner.c.rel, { sidecar, match: partner.match });
        }
    }
}

/** A sidecar is skipped when its file is (a duplicate, filtered out, or skipped for any other reason). */
export function settleSidecars(files: PlanFile[]): void {
    const byRel = new Map(files.map(f => [f.rel, f]));
    for (const f of files) {
        if (f.kind !== 'sidecar' || f.action === 'skip' || !f.sidecarOf) continue;
        if (byRel.get(f.sidecarOf)?.action === 'skip') {
            f.action = 'skip';
            f.reason = 'sidecar_file_skipped';
        }
    }
}
