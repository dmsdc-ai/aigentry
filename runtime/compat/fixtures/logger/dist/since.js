// Relative-time / ISO datetime parser for --since/--until flags.
//
// Accepts:
//   - 'Nd' / 'Nh' / 'Nm' / 'Ns' relative durations (subtracted from `now`)
//   - ISO 8601 timestamp (parsed directly)
const RELATIVE_RE = /^(\d+)([smhd])$/i;
export function parseSinceFlag(spec, now = new Date()) {
    const trimmed = spec.trim();
    const rel = RELATIVE_RE.exec(trimmed);
    if (rel) {
        const n = Number(rel[1]);
        const unit = rel[2].toLowerCase();
        const ms = unitToMs(unit) * n;
        return new Date(now.getTime() - ms);
    }
    const iso = new Date(trimmed);
    if (Number.isNaN(iso.getTime())) {
        throw new Error(`invalid --since value: ${JSON.stringify(spec)} (expected Nd/Nh/Nm/Ns or ISO 8601)`);
    }
    return iso;
}
function unitToMs(u) {
    switch (u) {
        case 's': return 1_000;
        case 'm': return 60_000;
        case 'h': return 3_600_000;
        case 'd': return 86_400_000;
        default: throw new Error(`unknown unit: ${u}`);
    }
}
//# sourceMappingURL=since.js.map