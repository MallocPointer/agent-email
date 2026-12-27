import { Context } from "hono";
import { reserveSendMailLimit, releaseSendMailLimit } from "./mails_api/send_mail_limit_utils";
import {
    attachmentObjectKey,
    deleteScheduledAttachmentObjects,
    parseScheduledAttachments,
} from "./scheduled_mail_attachments";

export const getScheduledSender = (env: Bindings): string =>
    (env.AGENT_ADDRESS || "agent@example.com").trim().toLowerCase();
export const MAX_SCHEDULED_RECIPIENTS = 50;
const MAX_ATTEMPTS = 5;
const RETRY_DELAY_MS = 5 * 60 * 1000;

export type ScheduledMailRow = {
    id: number;
    name: string;
    enabled: number;
    schedule_type: string;
    timezone: string;
    run_at: string | null;
    start_date: string | null;
    end_date: string | null;
    times: string;
    weekdays: string;
    group_ids: string;
    recipients: string;
    from_name: string;
    subject: string;
    content: string;
    is_html: number;
    attachments: string;
    next_run_at: string | null;
    last_run_at: string | null;
    last_status: string | null;
    last_error: string | null;
    attempts: number;
    auto_delete_days: number;
    completed_at: string | null;
};

export type ScheduleRuleTime = {
    schedule_type: string;
    run_at: string | null;
    timezone: string | null;
    start_date: string | null;
    end_date: string | null;
    times: string | null;
    weekdays: string | null;
};

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export const isValidEmail = (value: string): boolean => EMAIL_RE.test(value);

export const parseStringArray = (value: string | null | undefined): string[] => {
    if (!value) return [];
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
    } catch {
        return [];
    }
};

export const parseNumberArray = (value: string | null | undefined): number[] => {
    if (!value) return [];
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed)
            ? parsed.map((item) => Number(item)).filter((item) => Number.isFinite(item))
            : [];
    } catch {
        return [];
    }
};

export const isValidTimezone = (timeZone: string): boolean => {
    if (!timeZone) return false;
    try {
        new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
        return true;
    } catch {
        return false;
    }
};

const WEEKDAY_BY_NAME: Record<string, number> = {
    Sun: 7, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

const pad2 = (value: number): string => String(value).padStart(2, "0");

export const getZonedParts = (date: Date, timeZone: string) => {
    const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        weekday: "short",
        hourCycle: "h23",
    });
    const map: Record<string, string> = {};
    for (const part of formatter.formatToParts(date)) {
        if (part.type !== "literal") map[part.type] = part.value;
    }
    return {
        year: Number(map.year),
        month: Number(map.month),
        day: Number(map.day),
        hour: Number(map.hour),
        minute: Number(map.minute),
        second: Number(map.second),
        weekday: WEEKDAY_BY_NAME[map.weekday] || 1,
    };
};

export const formatLocalDate = (parts: { year: number; month: number; day: number }): string =>
    `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;

const parseLocalDate = (dateStr: string) => {
    const [year, month, day] = dateStr.split("-").map(Number);
    return { year, month, day };
};

const localDateToUtcMs = (dateStr: string): number => {
    const { year, month, day } = parseLocalDate(dateStr);
    return Date.UTC(year, month - 1, day);
};

const addDays = (dateStr: string, days: number): string => {
    const next = new Date(localDateToUtcMs(dateStr) + days * 86400000);
    return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`;
};

const weekdayOfDate = (dateStr: string): number => {
    const day = new Date(localDateToUtcMs(dateStr)).getUTCDay();
    return day === 0 ? 7 : day;
};

export const zonedTimeToUtc = (dateStr: string, timeStr: string, timeZone: string): Date => {
    const { year, month, day } = parseLocalDate(dateStr);
    const [hour, minute] = timeStr.split(":").map(Number);
    const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
    const offsetAt = (ms: number): number => {
        const date = new Date(ms);
        const parts = getZonedParts(date, timeZone);
        return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - date.getTime();
    };
    let utc = guess - offsetAt(guess);
    utc = guess - offsetAt(utc);
    return new Date(utc);
};

/**
 * Compute the next occurrence strictly after `now`.
 * Returns null when the rule has no future occurrence.
 */
export const computeNextRun = (rule: ScheduleRuleTime, now: Date): Date | null => {
    if (rule.schedule_type === "once") {
        if (!rule.run_at) return null;
        const runAt = new Date(rule.run_at);
        if (Number.isNaN(runAt.getTime())) return null;
        return runAt.getTime() > now.getTime() ? runAt : null;
    }

    const timeZone = rule.timezone || "Asia/Shanghai";
    let times = parseStringArray(rule.times).filter((value) => /^\d{2}:\d{2}$/.test(value));
    if (times.length === 0) times = ["08:00"];
    times.sort();

    let weekdays = parseNumberArray(rule.weekdays).filter((value) => value >= 1 && value <= 7);
    if (weekdays.length === 0) weekdays = [1, 2, 3, 4, 5, 6, 7];
    const weekdaySet = new Set(weekdays);

    const nowParts = getZonedParts(now, timeZone);
    const today = formatLocalDate(nowParts);
    const start = rule.start_date && rule.start_date > today ? rule.start_date : today;
    const end = rule.end_date || null;

    // 8 days covers every non-empty weekday subset plus today's already-passed time.
    for (let offset = 0; offset < 8; offset++) {
        const dateStr = addDays(start, offset);
        if (end && dateStr > end) return null;
        if (!weekdaySet.has(weekdayOfDate(dateStr))) continue;
        for (const time of times) {
            const candidate = zonedTimeToUtc(dateStr, time, timeZone);
            if (candidate.getTime() > now.getTime()) return candidate;
        }
    }
    return null;
};

export const resolveRecipients = async (
    env: Bindings,
    rule: Pick<ScheduledMailRow, "recipients" | "group_ids">,
): Promise<string[]> => {
    const unique = new Set<string>();
    for (const value of parseStringArray(rule.recipients)) {
        const email = value.trim().toLowerCase();
        if (email) unique.add(email);
    }
    const groupIds = parseNumberArray(rule.group_ids);
    if (groupIds.length > 0) {
        const placeholders = groupIds.map(() => "?").join(",");
        const { results } = await env.DB.prepare(
            `SELECT recipients FROM mail_groups WHERE id IN (${placeholders})`
        ).bind(...groupIds).all<{ recipients: string }>();
        for (const row of results) {
            for (const value of parseStringArray(row.recipients)) {
                const email = value.trim().toLowerCase();
                if (email) unique.add(email);
            }
        }
    }
    return [...unique].filter(isValidEmail);
};

const sendScheduledMail = async (
    env: Bindings,
    rule: ScheduledMailRow,
    recipients: string[],
    scheduledFor: Date,
): Promise<void> => {
    const internalContext = {
        env,
        get: () => undefined,
    } as unknown as Context<HonoCustomType>;

    const attachmentMeta = parseScheduledAttachments(rule.attachments);
    let attachments: Array<{
        filename: string;
        type: string;
        content: Uint8Array;
        disposition: "attachment";
    }> = [];
    if (attachmentMeta.length > 0) {
        if (!env.MAIL_ATTACHMENTS) {
            throw new Error("scheduled attachment storage is not configured");
        }
        attachments = await Promise.all(attachmentMeta.map(async (meta) => {
            const object = await env.MAIL_ATTACHMENTS.get(attachmentObjectKey(meta.id));
            if (!object) {
                throw new Error(`scheduled attachment missing: ${meta.filename}`);
            }
            const buffer = await object.arrayBuffer();
            return {
                filename: meta.filename,
                type: meta.type,
                content: new Uint8Array(buffer),
                disposition: "attachment" as const,
            };
        }));
    }

    const scheduledSender = getScheduledSender(env);
    const reservation = await reserveSendMailLimit(internalContext);
    try {
        const to = recipients[0];
        const bcc = recipients.slice(1);
        await env.SEND_MAIL.send({
            from: { email: scheduledSender, name: rule.from_name || "Agent" },
            to,
            ...(bcc.length > 0 ? { bcc } : {}),
            subject: rule.subject,
            ...(Number(rule.is_html) === 1 ? { html: rule.content } : { text: rule.content }),
            ...(attachments.length > 0 ? { attachments } : {}),
        });
    } catch (error) {
        await releaseSendMailLimit(internalContext, reservation);
        throw error;
    }

    try {
        const body = {
            version: "v2",
            schedule_id: rule.id,
            schedule_name: rule.name,
            from_name: rule.from_name,
            to_mail: recipients[0],
            to_name: "",
            subject: rule.subject,
            content: rule.content,
            is_html: Boolean(Number(rule.is_html)),
            ...(attachmentMeta.length > 0 ? {
                attachments: attachmentMeta.map((meta) => ({
                    filename: meta.filename,
                    type: meta.type,
                    size: meta.size,
                })),
            } : {}),
            recipients,
            scheduled_for: scheduledFor.toISOString(),
            geoData: {},
        };
        await env.DB.prepare(
            `INSERT INTO sendbox (address, raw) VALUES (?, ?)`
        ).bind(scheduledSender, JSON.stringify(body)).run();
    } catch (error) {
        console.warn("Failed to save scheduled mail sendbox", error);
    }
};

const processRule = async (env: Bindings, rule: ScheduledMailRow): Promise<void> => {
    const now = new Date();
    const dueAt = rule.next_run_at ? new Date(rule.next_run_at) : now;
    const recipients = await resolveRecipients(env, rule);
    if (recipients.length === 0 || recipients.length > MAX_SCHEDULED_RECIPIENTS) {
        throw new Error(`invalid scheduled recipients count: ${recipients.length}`);
    }

    const nextNormal = computeNextRun(rule, now);
    const claimNext = rule.schedule_type === "once"
        ? null
        : (nextNormal ? nextNormal.toISOString() : null);

    // Atomically claim this occurrence. A concurrent/duplicate cron invocation
    // will see next_run_at changed and skip it.
    const claim = await env.DB.prepare(
        `UPDATE scheduled_mails
         SET next_run_at = ?, last_run_at = ?, last_status = 'sending', updated_at = datetime('now')
         WHERE id = ? AND enabled = 1 AND next_run_at = ?`
    ).bind(claimNext, now.toISOString(), rule.id, rule.next_run_at).run();
    if (Number((claim.meta as { changes?: number } | undefined)?.changes ?? 0) !== 1) {
        return;
    }

    try {
        await sendScheduledMail(env, rule, recipients, dueAt);
        if (rule.schedule_type === "once") {
            await env.DB.prepare(
                `UPDATE scheduled_mails
                 SET enabled = 0, next_run_at = NULL, last_status = 'sent',
                     last_error = NULL, attempts = 0, completed_at = ?, updated_at = datetime('now')
                 WHERE id = ?`
            ).bind(new Date().toISOString(), rule.id).run();
        } else {
            const nextAfter = computeNextRun(rule, new Date());
            await env.DB.prepare(
                `UPDATE scheduled_mails
                 SET next_run_at = ?, enabled = ?, last_status = 'sent',
                     last_error = NULL, attempts = 0, completed_at = ?, updated_at = datetime('now')
                 WHERE id = ?`
            ).bind(
                nextAfter ? nextAfter.toISOString() : null,
                nextAfter ? 1 : 0,
                nextAfter ? null : new Date().toISOString(),
                rule.id,
            ).run();
        }
        console.log("Scheduled mail sent", rule.id, rule.name, recipients.length);
    } catch (error) {
        const attempts = Number(rule.attempts || 0) + 1;
        const message = String((error as Error)?.message || error).slice(0, 500);
        console.error("Scheduled mail failed", rule.id, rule.name, message);
        if (attempts < MAX_ATTEMPTS) {
            const retryAt = new Date(Date.now() + RETRY_DELAY_MS).toISOString();
            await env.DB.prepare(
                `UPDATE scheduled_mails
                 SET enabled = 1, next_run_at = ?, last_status = 'retry',
                     last_error = ?, attempts = ?, updated_at = datetime('now')
                 WHERE id = ?`
            ).bind(retryAt, message, attempts, rule.id).run();
        } else if (rule.schedule_type === "once") {
            await env.DB.prepare(
                `UPDATE scheduled_mails
                 SET enabled = 0, next_run_at = NULL, last_status = 'failed',
                     last_error = ?, attempts = ?, completed_at = ?, updated_at = datetime('now')
                 WHERE id = ?`
            ).bind(message, attempts, new Date().toISOString(), rule.id).run();
        } else {
            const nextAfter = computeNextRun(rule, new Date());
            await env.DB.prepare(
                `UPDATE scheduled_mails
                 SET enabled = ?, next_run_at = ?, last_status = 'failed',
                     last_error = ?, attempts = 0, completed_at = ?, updated_at = datetime('now')
                 WHERE id = ?`
            ).bind(
                nextAfter ? 1 : 0,
                nextAfter ? nextAfter.toISOString() : null,
                message,
                nextAfter ? null : new Date().toISOString(),
                rule.id,
            ).run();
        }
    }
};

export async function runDueScheduledMails(env: Bindings): Promise<void> {
    // Use wall-clock time rather than relying on the event timestamp format;
    // this also handles delayed cron invocations cleanly.
    const now = new Date();
    const { results } = await env.DB.prepare(
        `SELECT * FROM scheduled_mails
         WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC LIMIT 50`
    ).bind(now.toISOString()).all<ScheduledMailRow>();
    for (const rule of results) {
        try {
            await processRule(env, rule);
        } catch (error) {
            console.error("Scheduled rule processing failed", rule.id, error);
        }
    }
}

export async function getNextScheduledRun(env: Bindings): Promise<Date | null> {
    const row = await env.DB.prepare(
        `SELECT next_run_at FROM scheduled_mails
         WHERE enabled = 1 AND next_run_at IS NOT NULL
         ORDER BY next_run_at ASC LIMIT 1`
    ).first<{ next_run_at: string | null }>();
    if (!row?.next_run_at) return null;
    const next = new Date(row.next_run_at);
    return Number.isNaN(next.getTime()) ? null : next;
}

/**
 * Delete completed rules whose owner opted into automatic retention cleanup.
 * The daily fallback cron calls this; the authenticated maintenance endpoint
 * can also trigger it on demand.
 */
export async function cleanupAutoDeleteScheduledMails(env: Bindings): Promise<number> {
    const now = Date.now();
    const { results } = await env.DB.prepare(
        `SELECT id, auto_delete_days, completed_at, attachments FROM scheduled_mails
         WHERE auto_delete_days > 0
           AND enabled = 0
           AND next_run_at IS NULL
           AND completed_at IS NOT NULL`
    ).all<{ id: number; auto_delete_days: number; completed_at: string; attachments: string }>();

    let deleted = 0;
    for (const row of results) {
        const completedAt = new Date(row.completed_at).getTime();
        const retentionMs = Number(row.auto_delete_days) * 86400000;
        if (Number.isNaN(completedAt) || retentionMs <= 0) continue;
        if (completedAt + retentionMs > now) continue;
        const result = await env.DB.prepare(
            `DELETE FROM scheduled_mails WHERE id = ? AND enabled = 0 AND next_run_at IS NULL`
        ).bind(row.id).run();
        const changes = Number((result.meta as { changes?: number } | undefined)?.changes ?? 0);
        if (changes > 0) {
            deleted += changes;
            await deleteScheduledAttachmentObjects(env, parseScheduledAttachments(row.attachments));
        }
    }
    if (deleted > 0) {
        console.log("Auto-deleted completed scheduled mails", deleted);
    }
    return deleted;
}

export async function runScheduledMails(
    event: ScheduledEvent,
    env: Bindings,
    ctx?: ExecutionContext,
): Promise<void> {
    await runDueScheduledMails(env);
}
