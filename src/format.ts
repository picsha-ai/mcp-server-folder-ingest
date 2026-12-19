import type { JobStatus } from './core/engine.js';
import type { PlanSummary } from './core/plan.js';

export function bytes(n: number): string {
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function duration(seconds: number): string {
    if (seconds < 60) return `${Math.round(seconds)}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
    return `${Math.floor(seconds / 3600)}h ${Math.round((seconds % 3600) / 60)}m`;
}

const REASONS: Record<string, string> = {
    hidden: 'hidden files and folders',
    symlink: 'links (not followed)',
    junk: 'system junk files',
    empty: 'empty files',
    unsupported_type: 'file types not uploaded',
    too_large: 'too large',
    excluded: 'excluded by pattern',
    not_included: 'not matching include',
    cloud_only: 'online-only (not downloaded)',
    unreadable: 'unreadable',
    duplicate_in_folder: 'duplicates within the folder',
    duplicate_in_library: 'already in the library',
    changed: 'changed while reading',
    sidecar_without_file: 'XMP sidecars with no file of the same name',
    sidecar_file_skipped: 'XMP sidecars of skipped files',
    sidecar_not_applied: 'XMP sidecars Picsha could not pair',
};

export function formatPlan(plan: PlanSummary): string {
    const lines: string[] = [];
    lines.push(`Library:   ${plan.library}`);
    lines.push(`Folder:    ${plan.folder}`);
    lines.push(`Mapping:   ${plan.mapping}${plan.analysis === 'off' ? ' · AI analysis off' : ''}`);
    lines.push('');
    lines.push(`To upload: ${plan.toUpload.files.toLocaleString('en-US')} files, ${bytes(plan.toUpload.bytes)}`);
    for (const [kind, v] of Object.entries(plan.toUpload.byKind)) lines.push(`  ${kind.padEnd(9)} ${String(v!.files).padStart(7)}  ${bytes(v!.bytes)}`);
    const skipped = Object.entries(plan.skipped);
    if (skipped.length) {
        lines.push('Skipped:');
        for (const [reason, n] of skipped) lines.push(`  ${String(n).padStart(7)}  ${REASONS[reason] ?? reason}`);
    }
    if (plan.collections) {
        lines.push(`Collections: ${plan.collections.create} to create, ${plan.collections.reuse} existing to add to`);
        const show = (label: string, names: string[], total: number) => {
            if (!names.length) return;
            lines.push(`  ${label}: ${names.slice(0, 8).join(', ')}${total > 8 ? `, and ${total - 8} more` : ''}`);
        };
        show('new', plan.collections.names.create, plan.collections.create);
        show('existing', plan.collections.names.reuse, plan.collections.reuse);
    }
    if (plan.tags.length) lines.push(`Tags:      ${plan.tags.slice(0, 12).join(', ')}${plan.tags.length > 12 ? ', …' : ''}`);
    if (plan.samples.length) {
        lines.push('Examples:');
        for (const s of plan.samples.slice(0, 5)) lines.push(`  ${s.file}  →  ${s.collection ?? '(no collection)'}${s.tags.length ? `  [${s.tags.join(', ')}]` : ''}`);
    }
    for (const note of plan.notes) lines.push(`Note: ${note}`);
    return lines.join('\n');
}

export function formatStatus(s: JobStatus): string {
    const lines = [
        `Job ${s.jobId}: ${s.state}${s.state === 'running' ? ` (${s.phase.replace(/_/g, ' ')})` : ''}`,
        `Folder:   ${s.folder}`,
        `Library:  ${s.library}`,
        `Uploaded: ${s.counts.uploaded} of ${s.counts.planned} files, ${bytes(s.bytes.uploaded)} of ${bytes(s.bytes.total)}`
            + (s.counts.processed !== null ? ` · processed by Picsha: ${s.counts.processed}` : ''),
        `Skipped:  ${s.counts.skipped} · Failed: ${s.counts.failed}`,
    ];
    if (s.hashed) lines.push(`Hashing:  ${s.hashed.done} of ${s.hashed.total}`);
    if (s.rateBytesPerSecond) lines.push(`Rate:     ${bytes(s.rateBytesPerSecond)}/s${s.etaSeconds !== null ? ` · about ${duration(s.etaSeconds)} left` : ''}`);
    if (s.collections) lines.push(`Collections: ${s.collections.created} created, ${s.collections.reused} reused`);
    for (const f of s.failures) lines.push(`  failed: ${f.file}: ${f.error}`);
    if (s.error) lines.push(`Error: ${s.error.message} ${s.error.hint}`);
    return lines.join('\n');
}

export function progressLine(s: JobStatus): string {
    if (s.phase === 'hashing' && s.hashed) return `Hashing ${s.hashed.done}/${s.hashed.total} files`;
    if (s.phase !== 'uploading') return `${s.phase.replace(/_/g, ' ')}…`;
    const pct = s.bytes.total ? Math.floor((s.bytes.uploaded / s.bytes.total) * 100) : 100;
    const width = 24;
    const bar = '█'.repeat(Math.round((pct / 100) * width)).padEnd(width, '░');
    const rate = s.rateBytesPerSecond ? ` · ${bytes(s.rateBytesPerSecond)}/s` : '';
    const eta = s.etaSeconds !== null ? ` · ${duration(s.etaSeconds)} left` : '';
    return `${bar} ${pct}% · ${s.counts.uploaded} uploaded, ${s.counts.failed} failed · ${bytes(s.bytes.uploaded)}/${bytes(s.bytes.total)}${rate}${eta}`;
}
