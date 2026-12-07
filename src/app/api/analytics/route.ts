import { initializeDatabase, postgres } from "../../../lib/postgres";
import { isAdminAuthenticated } from "../../../lib/admin-auth";
import { requestRetryAfter, readLimitedJson, RequestBodyError } from "../../../lib/request-guard";

import {
    getVisitorIp, pruneVisitorStats,
    recordVisitorPageView, readVisitorStats,
} from "../../../lib/visitor-analytics";

export const runtime = "nodejs";

export async function POST(request: Request) {
    const retry = requestRetryAfter("analytics", request.headers);
    if (retry) return Response.json({ error: "rateLimited" }, { status: 429, headers: { "Retry-After": String(retry), "Cache-Control": "no-store" } });
    let parsed: unknown;
    try { parsed = await readLimitedJson(request, 4096); }
    catch (error) {
        if (error instanceof RequestBodyError) return Response.json({ error: error.code }, { status: error.status });
        return Response.json({ error: "invalidRequest" }, { status: 400 });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return Response.json({ error: "invalidRequest" }, { status: 400 });
    const body = parsed as Record<string, unknown>;
    if (body.toolName !== undefined && body.toolName !== null && (typeof body.toolName !== "string" || body.toolName.length > 128)) return Response.json({ error: "invalidRequest" }, { status: 400 });
    try {
        const eventType =
            body.eventType === "page_view" || body.eventType === "tool_use"
                ? body.eventType
                : null;
        const toolName =
            typeof body.toolName === "string" ? body.toolName : null;

        if (!eventType) {
            return Response.json(
                { error: "无效的事件类型" },
                { status: 400 }
            );
        }

        const ip = eventType === "page_view" ? getVisitorIp(request.headers) : null;
        await initializeDatabase();
        const client = await postgres().connect();
        try {
            await client.query("BEGIN");
            await client.query("INSERT INTO analytics_events (event_type, tool_name) VALUES ($1, $2)", [eventType, toolName]);
            await pruneVisitorStats(client);
            if (ip) await recordVisitorPageView(client, ip);
            await client.query("COMMIT");
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally { client.release(); }

        return Response.json({ ok: true });
    } catch {
        return Response.json(
            { error: "统计数据保存失败" },
            { status: 500 }
        );
    }
}

export async function GET() {
    const headers = { "Cache-Control": "no-store" };

    try {
        if (!(await isAdminAuthenticated())) {
            return Response.json(
                { error: "请先登录管理员账号。" },
                { status: 401, headers }
            );
        }

        await initializeDatabase();
        const totals = await postgres().query(`
            SELECT
                COUNT(*) FILTER (WHERE event_type = 'page_view')::text AS "pageViews",
                COUNT(*) FILTER (WHERE event_type = 'tool_use')::text AS "toolUses"
            FROM analytics_events
        `);

        const dailyToolUses = await postgres().query(`
    SELECT
        to_char(created_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD') AS date,
        COALESCE(NULLIF(tool_name, ''), '未命名工具') AS "toolName",
        COUNT(*) AS uses
    FROM analytics_events
    WHERE event_type = 'tool_use'
      AND created_at >= (((now() AT TIME ZONE 'Asia/Tokyo')::date - 29)::timestamp AT TIME ZONE 'Asia/Tokyo')
      AND created_at < ((((now() AT TIME ZONE 'Asia/Tokyo')::date + 1)::timestamp) AT TIME ZONE 'Asia/Tokyo')
    GROUP BY to_char(created_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD'),
             COALESCE(NULLIF(tool_name, ''), '未命名工具')
    ORDER BY date DESC, uses DESC, "toolName" ASC
`);
        const client = await postgres().connect();
        let visitorStats;
        try { visitorStats = await readVisitorStats(client); }
        finally { client.release(); }

        return Response.json(
            {
                pageViews: Number(totals.rows[0].pageViews),
                toolUses: Number(totals.rows[0].toolUses),
                dailyToolUses: dailyToolUses.rows.map(row => ({ ...row, uses: Number(row.uses) })),
                visitorStats,
                timeZone: "Asia/Tokyo",
            },
            { headers }
        );
    } catch {
        return Response.json(
            { error: "统计数据读取失败。" },
            { status: 500, headers }
        );
    }
}
