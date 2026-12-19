import path from 'node:path';
import { PicshaError } from './errors.js';
import { MAPPING_MODES, normalizeCollectionName, type MappingMode } from './mapping.js';
import { DEFAULT_MAX_FILES, DEFAULT_MAX_FILE_SIZE } from './walk.js';

export interface IngestOptions {
    mapping: MappingMode;
    /** Collection for files directly in the scanned folder, and for single-collection mode. */
    collection: string;
    include: string[];
    exclude: string[];
    duplicates: 'skip' | 'upload';
    analysis: 'default' | 'off';
    concurrency: number;
    maxFiles: number;
    maxFileSize: number;
    includeCloudOnly: boolean;
    ignoreFolders?: string[];
}

export type IngestOptionsInput = Partial<IngestOptions>;

/** Files above this size upload in parts. S3 refuses a single PUT over 5 GB. */
export function multipartThreshold(): number {
    return Number(process.env.PICSHA_MULTIPART_THRESHOLD || 5 * 1024 ** 3);
}

export function resolveOptions(folder: string, input: IngestOptionsInput = {}, ignoreFolders?: string[]): IngestOptions {
    const mapping = input.mapping ?? 'collections-and-tags';
    if (!MAPPING_MODES.includes(mapping)) {
        throw new PicshaError('INVALID_OPTIONS', `Unknown mapping "${mapping}". Use one of: ${MAPPING_MODES.join(', ')}.`);
    }
    const duplicates = input.duplicates ?? 'skip';
    if (duplicates !== 'skip' && duplicates !== 'upload') throw new PicshaError('INVALID_OPTIONS', `duplicates must be "skip" or "upload".`);
    const analysis = input.analysis ?? 'default';
    if (analysis !== 'default' && analysis !== 'off') throw new PicshaError('INVALID_OPTIONS', `analysis must be "default" or "off".`);
    const concurrency = input.concurrency ?? 4;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
        throw new PicshaError('INVALID_OPTIONS', 'concurrency must be a whole number from 1 to 16.');
    }
    const collection = normalizeCollectionName(input.collection ?? path.basename(folder));
    if (!collection) throw new PicshaError('INVALID_OPTIONS', 'collection must not be empty.');

    return {
        mapping,
        collection,
        include: input.include ?? [],
        exclude: input.exclude ?? [],
        duplicates,
        analysis,
        concurrency,
        maxFiles: input.maxFiles ?? DEFAULT_MAX_FILES,
        maxFileSize: input.maxFileSize ?? DEFAULT_MAX_FILE_SIZE,
        includeCloudOnly: input.includeCloudOnly ?? false,
        ignoreFolders: input.ignoreFolders ?? ignoreFolders,
    };
}

/** The `config` sent with each registration, or undefined for Picsha's defaults. */
export function analysisConfig(analysis: IngestOptions['analysis']): Record<string, boolean> | undefined {
    if (analysis === 'default') return undefined;
    return { auto_tag: false, auto_summarize: false, vectorize: false, location_lookup: false };
}
