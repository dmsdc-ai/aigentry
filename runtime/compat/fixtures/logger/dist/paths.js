import { homedir } from 'node:os';
import { join } from 'node:path';
const EMITTER_SANITIZE_RE = /[^a-zA-Z0-9._-]/g;
export function telemetryDir(base) {
    return base ?? join(homedir(), '.aigentry', 'telemetry');
}
export function sanitizeEmitter(emitter) {
    const cleaned = emitter.replace(EMITTER_SANITIZE_RE, '_');
    if (cleaned.length === 0)
        throw new Error(`emitter name produces empty path after sanitization: ${JSON.stringify(emitter)}`);
    return cleaned;
}
export function dateStamp(date) {
    return date.toISOString().slice(0, 10);
}
export function ndjsonPathFor(emitter, date = new Date(), base) {
    return join(telemetryDir(base), `${sanitizeEmitter(emitter)}-${dateStamp(date)}.ndjson`);
}
//# sourceMappingURL=paths.js.map