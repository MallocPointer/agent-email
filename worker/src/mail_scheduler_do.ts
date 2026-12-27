import { DurableObject } from "cloudflare:workers";
import { getNextScheduledRun, runDueScheduledMails } from "./scheduled_mails";

/**
 * Singleton Durable Object that owns the next wake-up alarm for scheduled mail.
 *
 * It stores no business data: D1 is the source of truth for all rules and
 * next_run_at values. The object normally sleeps (hibernates/inactive) and is
 * woken by Cloudflare at the alarm time to process due rules, then re-arms.
 */
export class MailScheduler extends DurableObject<Bindings> {
    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (request.method === "POST" && url.pathname === "/reschedule") {
            await this.reschedule();
            return new Response("ok");
        }
        if (request.method === "GET" && url.pathname === "/status") {
            const alarm = await this.ctx.storage.getAlarm();
            return Response.json({ alarm });
        }
        return new Response("not found", { status: 404 });
    }

    async reschedule(): Promise<void> {
        const next = await getNextScheduledRun(this.env);
        if (next) {
            await this.ctx.storage.setAlarm(next.getTime());
            console.log("MailScheduler alarm set", next.toISOString());
        } else {
            await this.ctx.storage.deleteAlarm();
            console.log("MailScheduler alarm cleared");
        }
    }

    async alarm(): Promise<void> {
        console.log("MailScheduler alarm fired", new Date().toISOString());
        try {
            await runDueScheduledMails(this.env);
        } catch (error) {
            console.error("MailScheduler alarm run failed", error);
        } finally {
            try {
                await this.reschedule();
            } catch (error) {
                console.error("MailScheduler reschedule failed", error);
            }
        }
    }
}

export async function getMailSchedulerStatus(env: Bindings): Promise<{ alarm: number | null }> {
    const stub = env.MAIL_SCHEDULER.get(env.MAIL_SCHEDULER.idFromName("mail-scheduler"));
    const response = await stub.fetch("https://mail-scheduler/status");
    if (!response.ok) {
        throw new Error(`MailScheduler status failed: ${response.status}`);
    }
    return await response.json() as { alarm: number | null };
}

/**
 * Ask the scheduler to recalculate its next alarm from D1.
 * Failure is logged but does not fail the admin write; the daily fallback
 * cron will repair the alarm later if needed.
 */
export async function notifyMailScheduler(env: Bindings): Promise<void> {
    try {
        const stub = env.MAIL_SCHEDULER.get(env.MAIL_SCHEDULER.idFromName("mail-scheduler"));
        const response = await stub.fetch("https://mail-scheduler/reschedule", { method: "POST" });
        if (!response.ok) {
            console.error("MailScheduler reschedule request failed", response.status);
        }
    } catch (error) {
        console.error("Failed to notify MailScheduler", error);
    }
}
