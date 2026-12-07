import "server-only";
import { initializeDatabase, postgres } from "./postgres";

export const MAX_TRANSLATION_CHARACTERS = 2_000;
const REQUESTS_PER_MINUTE = 100;

type LimitResult =
    | { ok: true; refund: () => Promise<void> }
    | { ok: false; error: "rateLimited" | "quotaExceeded" };

function getMonthlyLimit() {
    const configured = process.env.TRANSLATION_MONTHLY_LIMIT;
    const limit = configured === undefined
        ? process.env.NODE_ENV === "production" ? 450_000 : 10_000
        : Number(configured);
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid translation monthly limit.");
    return limit;
}

export async function reserveTranslationUsage(characters: number): Promise<LimitResult> {
    if (!Number.isSafeInteger(characters) || characters < 1 || characters > MAX_TRANSLATION_CHARACTERS)
        throw new Error("Invalid translation character count.");
    await initializeDatabase();
    const client = await postgres().connect();
    try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(711002)");
        const now = Date.now();
        const month = new Date(now).toISOString().slice(0, 7);
        const usage = await client.query<{ characters: string }>(
            "SELECT characters FROM translation_monthly_usage WHERE month = $1", [month]);
        if (Number(usage.rows[0]?.characters ?? 0) + characters > getMonthlyLimit()) {
            await client.query("COMMIT");
            return { ok: false, error: "quotaExceeded" };
        }
        const rate = await client.query<{ window_started_at: string; requests: number }>(
            "SELECT window_started_at, requests FROM translation_request_limit WHERE id = 1");
        const row = rate.rows[0];
        const fresh = !row || now < Number(row.window_started_at) || now - Number(row.window_started_at) >= 60_000;
        if (!fresh && row.requests >= REQUESTS_PER_MINUTE) {
            await client.query("COMMIT");
            return { ok: false, error: "rateLimited" };
        }
        await client.query(`INSERT INTO translation_request_limit (id, window_started_at, requests)
            VALUES (1, $1, $2) ON CONFLICT (id) DO UPDATE SET
            window_started_at = EXCLUDED.window_started_at, requests = EXCLUDED.requests`,
            [fresh ? now : Number(row.window_started_at), fresh ? 1 : row.requests + 1]);
        await client.query(`INSERT INTO translation_monthly_usage (month, characters)
            VALUES ($1, $2) ON CONFLICT (month) DO UPDATE SET
            characters = translation_monthly_usage.characters + EXCLUDED.characters`, [month, characters]);
        await client.query("COMMIT");
        let refund: Promise<void> | undefined;
        return { ok: true, refund: () => {
            refund ??= postgres().query(`UPDATE translation_monthly_usage
                SET characters = characters - $1 WHERE month = $2 AND characters >= $1`, [characters, month])
                .then(() => undefined);
            return refund;
        } };
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally { client.release(); }
}
