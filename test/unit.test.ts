import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fileTypeOf, isJunk } from '../src/core/filetypes.js';
import { ignoreMatcher, mapFile, normalizeCollectionName, normalizeRelativePath } from '../src/core/mapping.js';
import { checkFolder, refusedReason } from '../src/core/paths.js';
import { partSize } from '../src/core/engine.js';
import { pairSidecars, settleSidecars, sidecarMatch } from '../src/core/sidecars.js';
import type { PlanFile } from '../src/core/plan.js';
import { removeTemp, tempDir } from './helpers.js';

const ignored = ignoreMatcher();

describe('folder-to-category mapping', () => {
    it.each([
        ['logo.png', 'Brand Assets', [], ''],
        ['Products/boot.jpg', 'Products', ['Products'], 'Products'],
        ['Products/Jackets/Rain/teal.jpg', 'Products/Jackets/Rain', ['Products', 'Jackets', 'Rain'], 'Products/Jackets/Rain'],
        ['Lifestyle/2026 Spring/hike.jpg', 'Lifestyle/2026 Spring', ['Lifestyle', '2026 Spring'], 'Lifestyle/2026 Spring'],
        ['Trip/DCIM/100CANON/IMG_1.jpg', 'Trip', ['Trip'], 'Trip'],
    ])('maps %s the way the spec example does', (file, collection, tags, categoryPath) => {
        const m = mapFile(file, 'collections-and-tags', 'Brand Assets', ignored);
        expect(m).toEqual({ collection, tags, categoryPath, sourcePath: file });
    });

    it('puts animals/cat.jpg in animals and animals/cats/tabby.jpg in animals/cats', () => {
        expect(mapFile('animals/cat.jpg', 'collections-and-tags', 'root', ignored).collection).toBe('animals');
        expect(mapFile('animals/cats/tabby.jpg', 'collections-and-tags', 'root', ignored).collection).toBe('animals/cats');
    });

    it('applies the other modes', () => {
        const rel = 'Products/Jackets/teal.jpg';
        expect(mapFile(rel, 'top-level', 'Root', ignored)).toMatchObject({ collection: 'Products', tags: ['Products', 'Jackets'] });
        expect(mapFile(rel, 'tags-only', 'Root', ignored)).toMatchObject({ collection: null, tags: ['Products', 'Jackets'] });
        expect(mapFile(rel, 'single-collection', 'Root', ignored)).toMatchObject({ collection: 'Root', tags: ['Products', 'Jackets'] });
        expect(mapFile(rel, 'none', 'Root', ignored)).toMatchObject({ collection: null, tags: [], categoryPath: 'Products/Jackets' });
    });

    it('normalises to NFC and forward slashes, and trims folder names', () => {
        const m = mapFile('Café\\ Spring /x.jpg', 'collections-and-tags', 'r', ignored);
        expect(m.sourcePath).toBe('Café/ Spring /x.jpg');
        expect(m.collection).toBe('Café/Spring');
        expect(m.tags).toEqual(['Café', 'Spring']);
        expect(normalizeRelativePath('a\\b\\c.jpg')).toBe('a/b/c.jpg');
        expect(normalizeCollectionName(' a / b /')).toBe('a/b');
    });

    it('honours the ignore list, including camera folders and a custom list', () => {
        expect(['DCIM', 'dcim', '100CANON', '101_PANA', 'untitled folder', 'New Folder'].every(ignored)).toBe(true);
        expect(['100canon', 'Holiday', '2026'].some(ignored)).toBe(false);
        const custom = ignoreMatcher(['Exports', '/^tmp-/']);
        expect(custom('exports')).toBe(true);
        expect(custom('tmp-1')).toBe(true);
        expect(custom('DCIM')).toBe(false);
    });
});

describe('file filters', () => {
    it('knows the upload types and their content types', () => {
        expect(fileTypeOf('a.JPG')).toEqual({ ext: 'jpg', kind: 'image', contentType: 'image/jpeg' });
        expect(fileTypeOf('a.CR3')?.kind).toBe('raw');
        expect(fileTypeOf('clip.mov')?.contentType).toBe('video/quicktime');
        expect(fileTypeOf('notes.xyz')).toBeNull();
        expect(fileTypeOf('noext')).toBeNull();
        expect(fileTypeOf('.jpg')).toBeNull();
    });

    it('recognises junk', () => {
        for (const n of ['.DS_Store', 'Thumbs.db', 'desktop.ini', '._IMG.jpg', '~$doc.docx', 'x.tmp', 'y.part']) expect(isJunk(n)).toBe(true);
        expect(isJunk('photo.jpg')).toBe(false);
    });

    it('picks part sizes that stay under the part limit', () => {
        expect(partSize(10 * 1024 ** 3)).toBe(64 * 1024 ** 2);
        expect(Math.ceil((2 * 1024 ** 4) / partSize(2 * 1024 ** 4))).toBeLessThanOrEqual(10_000);
    });
});

describe('XMP sidecars', () => {
    const plan = (...rels: string[]): PlanFile[] => rels.map(rel => ({
        rel, abs: rel, size: 1, mtimeMs: 1, kind: rel.endsWith('.xmp') ? 'sidecar' : 'image', contentType: 'x',
        mapping: { collection: 'c', tags: ['t'], categoryPath: 'c', sourcePath: rel }, action: 'upload',
    }));
    const byRel = (files: PlanFile[]) => Object.fromEntries(files.map(f => [f.rel, f]));

    it('matches as Picsha ingest does', () => {
        expect(sidecarMatch('IMG_1.xmp', 'IMG_1.CR3')).toBe(1);
        expect(sidecarMatch('img_1.cr3.xmp', 'IMG_1.CR3')).toBe(2);
        expect(sidecarMatch('IMG_1.xmp', 'IMG_10.CR3')).toBe(0);
        expect(sidecarMatch('IMG_1.xmp', 'other.xmp')).toBe(0);
    });

    it('pairs within the folder, prefers the raw of a RAW+JPEG pair, and skips orphans', () => {
        const files = plan('a/IMG_1.CR3', 'a/IMG_1.jpg', 'a/IMG_1.xmp', 'b/IMG_1.xmp', 'a/IMG_2.jpg', 'a/IMG_2.jpg.xmp', 'a/IMG_2.xmp');
        pairSidecars(files);
        const f = byRel(files);
        expect(f['a/IMG_1.xmp']).toMatchObject({ sidecarOf: 'a/IMG_1.CR3', action: 'upload', mapping: { collection: null, tags: [] } });
        expect(f['b/IMG_1.xmp']).toMatchObject({ action: 'skip', reason: 'sidecar_without_file' });
        // One sidecar per file: the one naming it in full wins.
        expect(f['a/IMG_2.jpg.xmp']).toMatchObject({ sidecarOf: 'a/IMG_2.jpg', action: 'upload' });
        expect(f['a/IMG_2.xmp']).toMatchObject({ action: 'skip', reason: 'sidecar_without_file' });
    });

    it('skips a sidecar whose file is skipped', () => {
        const files = plan('a/x.jpg', 'a/x.xmp');
        pairSidecars(files);
        files[0].action = 'skip';
        settleSidecars(files);
        expect(files[1]).toMatchObject({ action: 'skip', reason: 'sidecar_file_skipped' });
    });
});

describe('path checks', () => {
    const root = tempDir('paths');
    fs.mkdirSync(path.join(root, 'photos', '.ssh'), { recursive: true });
    fs.mkdirSync(path.join(root, 'other'), { recursive: true });
    fs.writeFileSync(path.join(root, 'file.txt'), 'x');
    afterAll(() => removeTemp(root));

    it('accepts a folder inside an allowed root and resolves it', () => {
        expect(checkFolder(path.join(root, 'photos'), { allowedRoots: [root] })).toBe(fs.realpathSync(path.join(root, 'photos')));
    });

    it('refuses a folder outside the allowed roots, and every folder when none are set', () => {
        expect(() => checkFolder(path.join(root, 'other'), { allowedRoots: [path.join(root, 'photos')] })).toThrow(expect.objectContaining({ code: 'PATH_NOT_ALLOWED' }));
        expect(() => checkFolder(path.join(root, 'photos'), { allowedRoots: [] })).toThrow(expect.objectContaining({ code: 'PATH_NOT_ALLOWED' }));
    });

    it('refuses a dot-folder inside an allowed root', () => {
        expect(() => checkFolder(path.join(root, 'photos', '.ssh'), { allowedRoots: [root] })).toThrow(expect.objectContaining({ code: 'PATH_NOT_ALLOWED' }));
    });

    it('refuses a link that leads out of the allowed root', () => {
        const link = path.join(root, 'photos', 'escape');
        fs.symlinkSync(path.join(root, 'other'), link);
        expect(() => checkFolder(link, { allowedRoots: [path.join(root, 'photos')] })).toThrow(expect.objectContaining({ code: 'PATH_NOT_ALLOWED' }));
    });

    it('refuses the root, the home folder and system folders whatever the roots say', () => {
        expect(refusedReason(path.parse(process.cwd()).root)).toMatch(/root/);
        expect(refusedReason(os.homedir())).toMatch(/home/);
        expect(refusedReason(path.join(os.homedir(), '.aws'))).toMatch(/dot-folder/);
        if (process.platform !== 'win32') expect(refusedReason('/usr/local/share')).toMatch(/operating-system/);
        expect(refusedReason(path.join(os.homedir(), 'Pictures'))).toBeNull();
    });

    it('reports a missing path or a file as not found, and a relative path when absolute is required', () => {
        expect(() => checkFolder(path.join(root, 'nope'))).toThrow(expect.objectContaining({ code: 'PATH_NOT_FOUND' }));
        expect(() => checkFolder(path.join(root, 'file.txt'))).toThrow(expect.objectContaining({ code: 'PATH_NOT_FOUND' }));
        expect(() => checkFolder('photos', { requireAbsolute: true })).toThrow(expect.objectContaining({ code: 'PATH_NOT_FOUND' }));
    });
});
