// The file types the tool uploads. The Picsha API publishes no type list and
// accepts anything, so this allowlist is the tool's own: media and documents
// Picsha analyses, nothing that is likely to be a stray system or app file.

export type Kind = 'image' | 'raw' | 'video' | 'audio' | 'document' | 'sidecar';

const TYPES: Record<string, [Kind, string]> = {
    // Images
    jpg: ['image', 'image/jpeg'],
    jpeg: ['image', 'image/jpeg'],
    png: ['image', 'image/png'],
    gif: ['image', 'image/gif'],
    webp: ['image', 'image/webp'],
    tif: ['image', 'image/tiff'],
    tiff: ['image', 'image/tiff'],
    bmp: ['image', 'image/bmp'],
    heic: ['image', 'image/heic'],
    heif: ['image', 'image/heif'],
    avif: ['image', 'image/avif'],
    svg: ['image', 'image/svg+xml'],
    psd: ['image', 'image/vnd.adobe.photoshop'],
    // Camera RAW
    cr2: ['raw', 'image/x-canon-cr2'],
    cr3: ['raw', 'image/x-canon-cr3'],
    nef: ['raw', 'image/x-nikon-nef'],
    arw: ['raw', 'image/x-sony-arw'],
    dng: ['raw', 'image/x-adobe-dng'],
    orf: ['raw', 'image/x-olympus-orf'],
    rw2: ['raw', 'image/x-panasonic-rw2'],
    raf: ['raw', 'image/x-fuji-raf'],
    srw: ['raw', 'image/x-samsung-srw'],
    pef: ['raw', 'image/x-pentax-pef'],
    // Video
    mp4: ['video', 'video/mp4'],
    m4v: ['video', 'video/x-m4v'],
    mov: ['video', 'video/quicktime'],
    avi: ['video', 'video/x-msvideo'],
    mkv: ['video', 'video/x-matroska'],
    webm: ['video', 'video/webm'],
    mxf: ['video', 'application/mxf'],
    mts: ['video', 'video/mp2t'],
    m2ts: ['video', 'video/mp2t'],
    '3gp': ['video', 'video/3gpp'],
    wmv: ['video', 'video/x-ms-wmv'],
    // Audio
    mp3: ['audio', 'audio/mpeg'],
    wav: ['audio', 'audio/wav'],
    aac: ['audio', 'audio/aac'],
    m4a: ['audio', 'audio/mp4'],
    flac: ['audio', 'audio/flac'],
    ogg: ['audio', 'audio/ogg'],
    aif: ['audio', 'audio/aiff'],
    aiff: ['audio', 'audio/aiff'],
    // Documents
    pdf: ['document', 'application/pdf'],
    doc: ['document', 'application/msword'],
    docx: ['document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ppt: ['document', 'application/vnd.ms-powerpoint'],
    pptx: ['document', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    xls: ['document', 'application/vnd.ms-excel'],
    xlsx: ['document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    txt: ['document', 'text/plain'],
    rtf: ['document', 'application/rtf'],
    csv: ['document', 'text/csv'],
    // Metadata for the file of the same name (sidecars.ts)
    xmp: ['sidecar', 'application/rdf+xml'],
};

export interface FileType {
    ext: string;
    kind: Kind;
    contentType: string;
}

/** The upload type for a filename, or null when the tool does not upload it. */
export function fileTypeOf(filename: string): FileType | null {
    const dot = filename.lastIndexOf('.');
    if (dot <= 0 || dot === filename.length - 1) return null;
    const ext = filename.slice(dot + 1).toLowerCase();
    const hit = TYPES[ext];
    return hit ? { ext, kind: hit[0], contentType: hit[1] } : null;
}

export const SUPPORTED_EXTENSIONS = Object.keys(TYPES);

const JUNK_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', 'ehthumbs.db', 'icon\r']);

/** Junk an operating system or an app leaves in folders. */
export function isJunk(filename: string): boolean {
    const lower = filename.toLowerCase();
    if (JUNK_NAMES.has(lower)) return true;
    return lower.startsWith('._') || lower.startsWith('~$') || lower.endsWith('.tmp') || lower.endsWith('.part')
        || lower.endsWith('.crdownload') || lower.endsWith('.download');
}
