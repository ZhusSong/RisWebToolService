import "server-only";
import type { PoolClient } from "pg";
import { isIP } from "node:net";

// Enable only when Nginx overwrites X-Real-IP and the backend is not public.
export function visitorTrackingEnabled(): boolean {
    return process.env.ANALYTICS_TRUST_PROXY === "true";
}

export function getVisitorIp(headers: Headers): string | null {
    if (!visitorTrackingEnabled()) return null;
    const value = headers.get("x-real-ip")?.trim();
    if (!value || value.length > 45 || value.includes("%")) return null;
    const version = isIP(value);
    if (version === 4) return value;
    if (version !== 6) return null;
    const normalized = new URL("http://[" + value + "]/").hostname.slice(1, -1);
    const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(normalized);
    if (!mapped) return normalized;
    const high = parseInt(mapped[1], 16);
    const low = parseInt(mapped[2], 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export async function pruneVisitorStats(db: PoolClient) {
    await db.query("DELETE FROM visitor_ip_daily WHERE day < (now() AT TIME ZONE 'Asia/Tokyo')::date - 29");
}

export async function recordVisitorPageView(db: PoolClient, ip: string) {
    await db.query(`
        INSERT INTO visitor_ip_daily (day, ip)
        VALUES ((now() AT TIME ZONE 'Asia/Tokyo')::date, $1)
        ON CONFLICT(day, ip) DO UPDATE SET
            page_views = visitor_ip_daily.page_views + 1,
            last_seen = now()
    `, [ip]);
}

export async function readVisitorStats(db: PoolClient) {
        await pruneVisitorStats(db);
        const summary = await db.query(`
            SELECT COUNT(DISTINCT ip)::integer AS "uniqueIps",
                   COALESCE(SUM(page_views), 0)::text AS "pageViews"
            FROM visitor_ip_daily
            WHERE day >= (now() AT TIME ZONE 'Asia/Tokyo')::date - 29
              AND day <= (now() AT TIME ZONE 'Asia/Tokyo')::date
        `);
        const rows = await db.query(`
            SELECT ip, SUM(page_views)::text AS "pageViews",
                   MAX(last_seen) AS "lastSeen"
            FROM visitor_ip_daily
            WHERE day >= (now() AT TIME ZONE 'Asia/Tokyo')::date - 29
              AND day <= (now() AT TIME ZONE 'Asia/Tokyo')::date
            GROUP BY ip
            ORDER BY MAX(last_seen) DESC, ip ASC
            LIMIT 100
        `);
        return {
            uniqueIps: summary.rows[0].uniqueIps,
            pageViews: Number(summary.rows[0].pageViews),
            rows: rows.rows.map(row => ({ ip: row.ip as string, pageViews: Number(row.pageViews), lastSeen: (row.lastSeen as Date).toISOString().replace('.000Z', 'Z') })),
            enabled: visitorTrackingEnabled(),
        };
}
