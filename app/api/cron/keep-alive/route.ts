import type { NextRequest } from "next/server";
import { createAdminClient } from "@/app/lib/supabase/admin";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  const authorization = request.headers.get("authorization");

  if (!cronSecret || authorization !== `Bearer ${cronSecret}`) {
    return Response.json(
      { ok: false, error: "Unauthorized" },
      {
        status: 401,
        headers: { "Cache-Control": "no-store" },
      },
    );
  }

  try {
    const supabase = createAdminClient();
    // Supabase evaluates sustained user database activity, not merely whether a
    // project received one request during the seven-day window. Keep these as
    // small real reads instead of HEAD-only probes so every daily run produces
    // representative database activity without transferring meaningful data.
    const checks = await Promise.all(
      ["profiles", "entries", "games"].map(async (table) => {
        const { data, error } = await supabase.from(table).select("id").limit(1);
        return { table, rows: data?.length ?? 0, error };
      }),
    );
    const failedCheck = checks.find((check) => check.error);

    if (failedCheck) {
      console.error(
        `Supabase keep-alive failed for ${failedCheck.table}:`,
        failedCheck.error,
      );
      return Response.json(
        {
          ok: false,
          error: "Database health check failed",
          table: failedCheck.table,
        },
        {
          status: 503,
          headers: { "Cache-Control": "no-store" },
        },
      );
    }

    return Response.json(
      {
        ok: true,
        database: "reachable",
        checks: checks.map(({ table, rows }) => ({ table, rows })),
        checkedAt: new Date().toISOString(),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("Supabase keep-alive failed:", error);
    return Response.json(
      { ok: false, error: "Database health check failed" },
      {
        status: 503,
        headers: { "Cache-Control": "no-store" },
      },
    );
  }
}
