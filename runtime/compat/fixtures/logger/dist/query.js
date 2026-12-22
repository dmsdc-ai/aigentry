// Query reader — scans per-emitter daily NDJSON files in the telemetry
// directory, applies filters (kind / role / since / until / emitter),
// optionally extracts a dot-path via a minimal jq-subset expression,
// and returns matched rows.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { telemetryDir } from './paths.js';
import { parseSinceFlag } from './since.js';
const FILE_RE = /^(?<emitter>.+)-(?<date>\d{4}-\d{2}-\d{2})\.ndjson$/;
function listNdjsonFiles(dir) {
    if (!existsSync(dir))
        return [];
    const out = [];
    for (const name of readdirSync(dir)) {
        const m = FILE_RE.exec(name);
        if (!m?.groups)
            continue;
        out.push({ path: join(dir, name), emitter: m.groups['emitter'], date: m.groups['date'] });
    }
    return out;
}
function applyJq(event, expr) {
    const trimmed = expr.trim();
    if (trimmed === '.' || trimmed === '')
        return event;
    if (!trimmed.startsWith('.')) {
        throw new Error(`jq filter must start with '.': ${JSON.stringify(expr)}`);
    }
    const segments = trimmed.slice(1).split('.');
    let cur = event;
    for (const seg of segments) {
        if (seg === '')
            continue;
        if (cur === null || typeof cur !== 'object')
            return undefined;
        cur = cur[seg];
    }
    return cur;
}
export function query(opts = {}) {
    const dir = telemetryDir(opts.baseDir);
    const now = opts.now ?? (() => new Date());
    const since = opts.since ? parseSinceFlag(opts.since, now()) : null;
    const until = opts.until ? parseSinceFlag(opts.until, now()) : null;
    const limit = opts.limit ?? Infinity;
    const files = listNdjsonFiles(dir)
        .filter((f) => (opts.emitter ? f.emitter === opts.emitter : true))
        .filter((f) => {
        if (!since)
            return true;
        const fileEnd = new Date(`${f.date}T23:59:59.999Z`);
        return fileEnd >= since;
    })
        .filter((f) => {
        if (!until)
            return true;
        const fileStart = new Date(`${f.date}T00:00:00.000Z`);
        return fileStart <= until;
    })
        .sort((a, b) => a.date.localeCompare(b.date) || a.emitter.localeCompare(b.emitter));
    const rows = [];
    let scanned = 0;
    outer: for (const f of files) {
        const content = readFileSync(f.path, 'utf8');
        for (const raw of content.split('\n')) {
            if (raw.trim() === '')
                continue;
            scanned += 1;
            let event;
            try {
                event = JSON.parse(raw);
            }
            catch {
                continue;
            }
            if (opts.kind && event.kind !== opts.kind)
                continue;
            if (opts.role && event.role !== opts.role)
                continue;
            const emittedAt = new Date(event.emitted_at);
            if (since && emittedAt < since)
                continue;
            if (until && emittedAt > until)
                continue;
            rows.push(opts.jqFilter ? applyJq(event, opts.jqFilter) : event);
            if (rows.length >= limit)
                break outer;
        }
    }
    return { rows, matched: rows.length, scanned };
}
//# sourceMappingURL=query.js.map