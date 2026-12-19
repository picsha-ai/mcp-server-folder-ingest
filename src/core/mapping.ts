// Folder-to-category mapping: a file's path relative to the scanned folder
// decides its collection, tags and the category metadata. Pure functions.

export type MappingMode = 'collections-and-tags' | 'top-level' | 'tags-only' | 'single-collection' | 'none';
export const MAPPING_MODES: MappingMode[] = ['collections-and-tags', 'top-level', 'tags-only', 'single-collection', 'none'];

/** Folder names that never become a tag or part of a collection path. */
export const DEFAULT_IGNORE_FOLDERS = ['DCIM', 'untitled folder', 'New folder', '/^\\d{3}[A-Z0-9_]{5}$/'];

export interface Mapping {
    collection: string | null;
    tags: string[];
    categoryPath: string;
    sourcePath: string;
}

/** NFC, forward slashes, no leading or trailing slash. */
export function normalizeRelativePath(rel: string): string {
    return rel.normalize('NFC').replace(/\\/g, '/').split('/').filter(s => s !== '' && s !== '.').join('/');
}

/** Same rule as POST /v1/dam/groups/ensure: NFC, segments trimmed, empty ones dropped. */
export function normalizeCollectionName(name: string): string {
    return name.normalize('NFC').split('/').map(s => s.trim()).filter(Boolean).join('/');
}

export function collectionKey(name: string): string {
    return normalizeCollectionName(name).toLowerCase();
}

/**
 * A matcher for the ignore list. Entries are folder names compared ignoring
 * case, or regular expressions written as /pattern/ (case-sensitive).
 */
export function ignoreMatcher(entries: string[] = DEFAULT_IGNORE_FOLDERS): (name: string) => boolean {
    const names = new Set<string>();
    const patterns: RegExp[] = [];
    for (const entry of entries) {
        const re = /^\/(.+)\/([a-z]*)$/.exec(entry);
        if (re) patterns.push(new RegExp(re[1], re[2]));
        else names.add(entry.trim().toLowerCase());
    }
    return (name: string) => names.has(name.toLowerCase()) || patterns.some(p => p.test(name));
}

/**
 * The mapping for one file. `relPath` is the file's path relative to the
 * scanned folder, filename included; `rootCollection` is the collection for
 * files directly in the scanned folder and for single-collection mode.
 */
export function mapFile(relPath: string, mode: MappingMode, rootCollection: string, isIgnored: (name: string) => boolean): Mapping {
    const sourcePath = normalizeRelativePath(relPath);
    const segments = sourcePath.split('/');
    segments.pop(); // the filename
    const folders = segments.map(s => s.trim()).filter(s => s && !isIgnored(s));
    const categoryPath = folders.join('/');
    const root = normalizeCollectionName(rootCollection);

    switch (mode) {
        case 'collections-and-tags':
            return { collection: categoryPath || root, tags: folders, categoryPath, sourcePath };
        case 'top-level':
            return { collection: folders[0] || root, tags: folders, categoryPath, sourcePath };
        case 'tags-only':
            return { collection: null, tags: folders, categoryPath, sourcePath };
        case 'single-collection':
            return { collection: root, tags: folders, categoryPath, sourcePath };
        case 'none':
            return { collection: null, tags: [], categoryPath, sourcePath };
    }
}
