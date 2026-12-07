import "server-only";
import { initializeDatabase, postgres } from "./postgres";

export async function allowAdminLoginAttempt(): Promise<boolean> {
    await initializeDatabase();
    const client = await postgres().connect();
    try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(711001)");
        const now = Date.now();
        const result = await client.query<{ window_started_at: string; attempts: number }>(
            "SELECT window_started_at, attempts FROM admin_login_limit WHERE id = 1"
        );
        const row = result.rows[0];
        const fresh = !row || now - Number(row.window_started_at) >= 15 * 60_000;
        if (!fresh && row.attempts >= 10) {
            await client.query("COMMIT");
            return false;
        }
        await client.query(`INSERT INTO admin_login_limit (id, window_started_at, attempts)
            VALUES (1, $1, $2) ON CONFLICT (id) DO UPDATE SET
            window_started_at = EXCLUDED.window_started_at, attempts = EXCLUDED.attempts`,
            [fresh ? now : Number(row.window_started_at), fresh ? 1 : row.attempts + 1]);
        await client.query("COMMIT");
        return true;
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally { client.release(); }
}
