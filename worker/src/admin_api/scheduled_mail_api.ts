import { Context } from "hono";
import { notifyMailScheduler } from "../mail_scheduler_do";
import {
    deleteScheduledAttachmentObjects,
    parseScheduledAttachments,
    prepareScheduledAttachments,
} from "../scheduled_mail_attachments";
import {
    MAX_SCHEDULED_RECIPIENTS,
    ScheduledMailRow,
    computeNextRun,
    isValidEmail,
    isValidTimezone,
    parseNumberArray,
    parseStringArray,
    resolveRecipients,
    zonedTimeToUtc,
} from "../scheduled_mails";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const LOCAL_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

const isValidDate = (value: string): boolean => {
    if (!DATE_RE.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const parseRecipientsInput = (value: unknown): { emails: string[]; invalid: string[] } => {
    let raw: string[] = [];
    if (Array.isArray(value)) {
        raw = value.map((item) => String(item));
    } else if (typeof value === "string") {
        raw = value.split(/[\s,;]+/);
    }
    const emails: string[] = [];
    const invalid: string[] = [];
    for (const item of raw) {
        const email = item.trim().toLowerCase();
        if (!email) continue;
        if (!isValidEmail(email)) {
            invalid.push(email);
        } else if (!emails.includes(email)) {
            emails.push(email);
        }
    }
    return { emails, invalid };
};

const parseTimesInput = (value: unknown): string[] | null => {
    let raw: string[] = [];
    if (Array.isArray(value)) {
        raw = value.map((item) => String(item));
    } else if (typeof value === "string") {
        raw = value.split(/[\s,;]+/);
    } else if (value === undefined || value === null) {
        return ["08:00"];
    }
    const times = [...new Set(raw.map((item) => item.trim()).filter(Boolean))];
    if (times.length === 0 || times.length > 24) return null;
    for (const time of times) {
        if (!TIME_RE.test(time)) return null;
    }
    times.sort();
    return times;
};

const parseWeekdaysInput = (value: unknown): number[] | null => {
    if (value === undefined || value === null) return [1, 2, 3, 4, 5, 6, 7];
    let raw: number[] = [];
    if (Array.isArray(value)) {
        raw = value.map((item) => Number(item));
    } else if (typeof value === "string") {
        raw = value.split(/[\s,;]+/).filter(Boolean).map((item) => Number(item));
    } else if (typeof value === "number") {
        raw = [value];
    }
    const days = [...new Set(raw.filter((day) => Number.isInteger(day) && day >= 1 && day <= 7))];
    if (days.length === 0) return null;
    days.sort((a, b) => a - b);
    return days;
};

const addDaysString = (dateStr: string, days: number): string => {
    const [year, month, day] = dateStr.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day) + days * 86400000);
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
};

const ruleCoversRange = (row: ScheduledMailRow, fromMs: number | null, toMs: number | null): boolean => {
    if (fromMs === null && toMs === null) return true;
    if (row.schedule_type === "once") {
        if (!row.run_at) return false;
        const at = new Date(row.run_at).getTime();
        if (Number.isNaN(at)) return false;
        if (fromMs !== null && at < fromMs) return false;
        if (toMs !== null && at > toMs) return false;
        return true;
    }
    const timeZone = isValidTimezone(row.timezone) ? row.timezone : "Asia/Shanghai";
    const startMs = row.start_date
        ? zonedTimeToUtc(row.start_date, "00:00", timeZone).getTime()
        : Number.NEGATIVE_INFINITY;
    const endMs = row.end_date
        ? zonedTimeToUtc(addDaysString(row.end_date, 1), "00:00", timeZone).getTime() - 1
        : Number.POSITIVE_INFINITY;
    if (toMs !== null && startMs > toMs) return false;
    if (fromMs !== null && endMs < fromMs) return false;
    return true;
};

const isTerminalRow = (row: ScheduledMailRow): boolean =>
    Number(row.enabled) !== 1
    && !row.next_run_at
    && (row.last_status === "sent" || row.last_status === "failed");

const toPublicRow = (row: ScheduledMailRow) => ({
    ...row,
    group_ids: parseNumberArray(row.group_ids),
    recipients: parseStringArray(row.recipients),
    times: parseStringArray(row.times),
    weekdays: parseNumberArray(row.weekdays),
    attachments: parseScheduledAttachments(row.attachments),
    auto_delete_days: Number(row.auto_delete_days || 0),
    completed_at: row.completed_at || null,
});

const list = async (c: Context<HonoCustomType>) => {
    const q = String(c.req.query("q") || "").trim().toLowerCase();
    const scheduleTypeFilter = String(c.req.query("schedule_type") || "").trim();
    const stateFilter = String(c.req.query("state") || "").trim();
    const fromRaw = String(c.req.query("from") || "").trim();
    const toRaw = String(c.req.query("to") || "").trim();
    const fromDate = fromRaw ? new Date(fromRaw) : null;
    const toDate = toRaw ? new Date(toRaw) : null;
    if ((fromDate && Number.isNaN(fromDate.getTime())) || (toDate && Number.isNaN(toDate.getTime()))) {
        return c.text("无效的时间范围", 400);
    }
    if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
        return c.text("时间范围结束不能早于开始", 400);
    }

    const [{ results }, groupRes] = await Promise.all([
        c.env.DB.prepare(`SELECT * FROM scheduled_mails ORDER BY id DESC`).all<ScheduledMailRow>(),
        c.env.DB.prepare(`SELECT id, name FROM mail_groups`).all<{ id: number; name: string }>(),
    ]);
    const groupNameById = new Map(groupRes.results.map((row) => [row.id, row.name]));

    const filtered = results.filter((row) => {
        if (scheduleTypeFilter && row.schedule_type !== scheduleTypeFilter) return false;
        if (stateFilter) {
            const terminal = isTerminalRow(row);
            if (stateFilter === "enabled" && Number(row.enabled) !== 1) return false;
            if (stateFilter === "completed" && !(terminal && row.last_status === "sent")) return false;
            if (stateFilter === "failed" && row.last_status !== "failed") return false;
            if (stateFilter === "disabled" && (Number(row.enabled) === 1 || terminal)) return false;
        }
        if (!ruleCoversRange(row, fromDate?.getTime() ?? null, toDate?.getTime() ?? null)) return false;
        if (q) {
            const groupNames = parseNumberArray(row.group_ids)
                .map((id) => groupNameById.get(id) || "")
                .filter(Boolean)
                .join(" ");
            const haystack = [
                String(row.id),
                row.name,
                row.subject,
                row.content,
                row.from_name,
                parseStringArray(row.recipients).join(" "),
                groupNames,
                parseScheduledAttachments(row.attachments).map((attachment) => attachment.filename).join(" "),
                row.schedule_type === "once" ? "一次性" : "周期",
                row.last_status || "",
                row.last_error || "",
            ].join(" ").toLowerCase();
            if (!haystack.includes(q)) return false;
        }
        return true;
    });

    return c.json({
        results: filtered.map(toPublicRow),
        total: results.length,
        filtered: filtered.length,
    });
};

const save = async (c: Context<HonoCustomType>) => {
    const body = await c.req.json();
    const id = body.id ? Number(body.id) : null;
    const name = String(body.name || "").trim();
    const subject = String(body.subject || "").trim();
    const content = String(body.content || "");
    if (!name || !subject || !content) {
        return c.text("名称、主题和正文不能为空", 400);
    }
    const timezone = String(body.timezone || "Asia/Shanghai").trim();
    if (!isValidTimezone(timezone)) {
        return c.text("无效的时区", 400);
    }
    const groupIds = Array.isArray(body.group_ids)
        ? body.group_ids.map((item: unknown) => Number(item)).filter((item: number) => Number.isInteger(item) && item > 0)
        : parseNumberArray(String(body.group_ids || "[]"));
    const { emails: extraRecipients, invalid } = parseRecipientsInput(body.recipients);
    if (invalid.length > 0) {
        return c.text(`无效的收件人: ${invalid.join(", ")}`, 400);
    }
    const effectiveRecipients = await resolveRecipients(c.env, {
        recipients: JSON.stringify(extraRecipients),
        group_ids: JSON.stringify(groupIds),
    });
    if (effectiveRecipients.length === 0) {
        return c.text("至少需要一个有效收件人", 400);
    }
    if (effectiveRecipients.length > MAX_SCHEDULED_RECIPIENTS) {
        return c.text(`收件人不能超过 ${MAX_SCHEDULED_RECIPIENTS} 个`, 400);
    }

    const scheduleType = body.schedule_type === "once" ? "once" : "recurring";
    const enabled = body.enabled === undefined ? 1 : (body.enabled ? 1 : 0);
    const fromName = String(body.from_name || "Agent").trim() || "Agent";
    const isHtml = body.is_html ? 1 : 0;
    const autoDeleteDays = Number(body.auto_delete_days) === 30 ? 30 : 0;
    const now = new Date();

    let runAt: string | null = null;
    let startDate: string | null = null;
    let endDate: string | null = null;
    let times = "[]";
    let weekdays = "[]";
    let nextRunAt: string | null = null;

    if (scheduleType === "once") {
        const local = String(body.run_at_local || "").trim();
        if (!LOCAL_DATETIME_RE.test(local)) {
            return c.text("一次性发送需要 YYYY-MM-DDTHH:mm 格式的时间", 400);
        }
        const [dateStr, timeStr] = local.split("T");
        if (!isValidDate(dateStr) || !TIME_RE.test(timeStr)) {
            return c.text("无效的发送时间", 400);
        }
        const runDate = zonedTimeToUtc(dateStr, timeStr, timezone);
        if (Number.isNaN(runDate.getTime())) {
            return c.text("无效的发送时间", 400);
        }
        if (runDate.getTime() <= now.getTime()) {
            return c.text("一次性发送时间必须晚于当前时间", 400);
        }
        runAt = runDate.toISOString();
        nextRunAt = runAt;
    } else {
        const startInput = String(body.start_date || "").trim();
        if (!isValidDate(startInput)) {
            return c.text("周期任务需要有效的开始日期 YYYY-MM-DD", 400);
        }
        startDate = startInput;
        const endInput = body.end_date ? String(body.end_date).trim() : "";
        if (endInput) {
            if (!isValidDate(endInput)) {
                return c.text("无效的结束日期", 400);
            }
            if (endInput < startDate) {
                return c.text("结束日期不能早于开始日期", 400);
            }
            endDate = endInput;
        }
        const parsedTimes = parseTimesInput(body.times);
        if (!parsedTimes) {
            return c.text("无效的时间点，格式 HH:MM，多个用逗号分隔", 400);
        }
        times = JSON.stringify(parsedTimes);
        const parsedWeekdays = parseWeekdaysInput(body.weekdays);
        if (!parsedWeekdays) {
            return c.text("请至少选择一个星期", 400);
        }
        weekdays = JSON.stringify(parsedWeekdays);
        const next = computeNextRun({
            schedule_type: "recurring",
            run_at: null,
            timezone,
            start_date: startDate,
            end_date: endDate,
            times,
            weekdays,
        }, now);
        if (!next) {
            return c.text("没有未来的触发时间，请检查起止日期、星期和时间", 400);
        }
        nextRunAt = next.toISOString();
    }

    let existingRow: { id: number; attachments: string } | null = null;
    if (id) {
        existingRow = await c.env.DB.prepare(
            `SELECT id, attachments FROM scheduled_mails WHERE id = ?`
        ).bind(id).first<{ id: number; attachments: string }>();
        if (!existingRow) {
            return c.text("定时邮件不存在", 404);
        }
    }

    const contentBytes = new TextEncoder().encode(content).byteLength;
    let preparedAttachments;
    try {
        preparedAttachments = await prepareScheduledAttachments(
            c.env,
            body.attachments,
            parseScheduledAttachments(existingRow?.attachments),
            contentBytes,
            { keepExistingWhenUndefined: true },
        );
    } catch (error) {
        return c.text((error as Error).message || "附件处理失败", 400);
    }
    const attachmentsJson = JSON.stringify(preparedAttachments.attachments);

    if (id) {
        try {
            await c.env.DB.prepare(
                `UPDATE scheduled_mails
                 SET name = ?, enabled = ?, schedule_type = ?, timezone = ?,
                     run_at = ?, start_date = ?, end_date = ?, times = ?, weekdays = ?,
                     group_ids = ?, recipients = ?, from_name = ?, subject = ?, content = ?,
                     is_html = ?, auto_delete_days = ?, attachments = ?, next_run_at = ?,
                     last_status = 'pending', last_error = NULL, attempts = 0,
                     completed_at = NULL, updated_at = datetime('now')
                 WHERE id = ?`
            ).bind(
                name, enabled, scheduleType, timezone, runAt, startDate, endDate, times, weekdays,
                JSON.stringify(groupIds), JSON.stringify(extraRecipients), fromName, subject, content,
                isHtml, autoDeleteDays, attachmentsJson, nextRunAt, id,
            ).run();
        } catch (error) {
            await deleteScheduledAttachmentObjects(c.env, preparedAttachments.newAttachments);
            throw error;
        }
        await deleteScheduledAttachmentObjects(c.env, preparedAttachments.removed);
        await notifyMailScheduler(c.env);
        return c.json({ success: true, id, next_run_at: nextRunAt });
    }

    let newId = 0;
    try {
        const result = await c.env.DB.prepare(
            `INSERT INTO scheduled_mails
             (name, enabled, schedule_type, timezone, run_at, start_date, end_date, times, weekdays,
              group_ids, recipients, from_name, subject, content, is_html, auto_delete_days,
              attachments, next_run_at, last_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`
        ).bind(
            name, enabled, scheduleType, timezone, runAt, startDate, endDate, times, weekdays,
            JSON.stringify(groupIds), JSON.stringify(extraRecipients), fromName, subject, content,
            isHtml, autoDeleteDays, attachmentsJson, nextRunAt,
        ).run();
        newId = Number((result.meta as { last_row_id?: number } | undefined)?.last_row_id || 0);
    } catch (error) {
        await deleteScheduledAttachmentObjects(c.env, preparedAttachments.newAttachments);
        throw error;
    }
    await notifyMailScheduler(c.env);
    return c.json({ success: true, id: newId, next_run_at: nextRunAt });
};

const remove = async (c: Context<HonoCustomType>) => {
    const id = Number(c.req.param("id"));
    const row = await c.env.DB.prepare(
        `SELECT attachments FROM scheduled_mails WHERE id = ?`
    ).bind(id).first<{ attachments: string }>();
    await c.env.DB.prepare(`DELETE FROM scheduled_mails WHERE id = ?`).bind(id).run();
    if (row) {
        await deleteScheduledAttachmentObjects(c.env, parseScheduledAttachments(row.attachments));
    }
    await notifyMailScheduler(c.env);
    return c.json({ success: true });
};

const toggle = async (c: Context<HonoCustomType>) => {
    const id = Number(c.req.param("id"));
    const row = await c.env.DB.prepare(
        `SELECT * FROM scheduled_mails WHERE id = ?`
    ).bind(id).first<ScheduledMailRow>();
    if (!row) {
        return c.text("定时邮件不存在", 404);
    }
    const nextEnabled = Number(row.enabled) === 1 ? 0 : 1;
    let nextRunAt = row.next_run_at;
    if (nextEnabled) {
        const now = new Date();
        let next: Date | null = null;
        if (row.schedule_type === "once") {
            next = row.run_at ? new Date(row.run_at) : null;
            if (!next || next.getTime() <= now.getTime()) {
                return c.text("一次性发送时间已过，请编辑为未来时间", 400);
            }
        } else {
            next = computeNextRun(row, now);
            if (!next) {
                return c.text("没有未来的触发时间，请编辑规则", 400);
            }
        }
        nextRunAt = next.toISOString();
    }
    await c.env.DB.prepare(
        `UPDATE scheduled_mails
         SET enabled = ?, next_run_at = ?, last_status = 'pending', last_error = NULL,
             attempts = 0, completed_at = CASE WHEN ? = 1 THEN NULL ELSE completed_at END,
             updated_at = datetime('now')
         WHERE id = ?`
    ).bind(nextEnabled, nextRunAt, nextEnabled, id).run();
    await notifyMailScheduler(c.env);
    return c.json({ success: true, enabled: nextEnabled, next_run_at: nextRunAt });
};

const removeCompleted = async (c: Context<HonoCustomType>) => {
    const { results } = await c.env.DB.prepare(
        `SELECT attachments FROM scheduled_mails
         WHERE enabled = 0 AND next_run_at IS NULL AND last_status IN ('sent', 'failed')`
    ).all<{ attachments: string }>();
    const result = await c.env.DB.prepare(
        `DELETE FROM scheduled_mails
         WHERE enabled = 0 AND next_run_at IS NULL AND last_status IN ('sent', 'failed')`
    ).run();
    for (const row of results) {
        await deleteScheduledAttachmentObjects(c.env, parseScheduledAttachments(row.attachments));
    }
    await notifyMailScheduler(c.env);
    const deleted = Number((result.meta as { changes?: number } | undefined)?.changes ?? 0);
    return c.json({ success: true, deleted });
};

const listGroups = async (c: Context<HonoCustomType>) => {
    const { results } = await c.env.DB.prepare(
        `SELECT * FROM mail_groups ORDER BY id DESC`
    ).all<{ id: number; name: string; recipients: string; created_at: string; updated_at: string }>();
    return c.json({
        results: results.map((row) => ({
            ...row,
            recipients: parseStringArray(row.recipients),
        })),
    });
};

const saveGroup = async (c: Context<HonoCustomType>) => {
    const body = await c.req.json();
    const id = body.id ? Number(body.id) : null;
    const name = String(body.name || "").trim();
    if (!name) {
        return c.text("分组名称不能为空", 400);
    }
    const { emails, invalid } = parseRecipientsInput(body.recipients);
    if (invalid.length > 0) {
        return c.text(`无效的收件人: ${invalid.join(", ")}`, 400);
    }
    if (emails.length === 0) {
        return c.text("至少需要一个收件人", 400);
    }
    if (emails.length > MAX_SCHEDULED_RECIPIENTS) {
        return c.text(`收件人不能超过 ${MAX_SCHEDULED_RECIPIENTS} 个`, 400);
    }
    try {
        if (id) {
            const existing = await c.env.DB.prepare(
                `SELECT id FROM mail_groups WHERE id = ?`
            ).bind(id).first();
            if (!existing) {
                return c.text("分组不存在", 404);
            }
            await c.env.DB.prepare(
                `UPDATE mail_groups SET name = ?, recipients = ?, updated_at = datetime('now') WHERE id = ?`
            ).bind(name, JSON.stringify(emails), id).run();
            return c.json({ success: true, id });
        }
        const result = await c.env.DB.prepare(
            `INSERT INTO mail_groups (name, recipients) VALUES (?, ?)`
        ).bind(name, JSON.stringify(emails)).run();
        const newId = Number((result.meta as { last_row_id?: number } | undefined)?.last_row_id || 0);
        return c.json({ success: true, id: newId });
    } catch (error) {
        console.error("Failed to save mail group", error);
        return c.text("分组名称已存在或保存失败", 400);
    }
};

const removeGroup = async (c: Context<HonoCustomType>) => {
    const id = Number(c.req.param("id"));
    const existing = await c.env.DB.prepare(
        `SELECT id FROM mail_groups WHERE id = ?`
    ).bind(id).first();
    if (!existing) {
        return c.text("分组不存在", 404);
    }
    await c.env.DB.prepare(`DELETE FROM mail_groups WHERE id = ?`).bind(id).run();

    // Remove the deleted group id from schedules that referenced it.
    const { results } = await c.env.DB.prepare(
        `SELECT id, group_ids FROM scheduled_mails`
    ).all<{ id: number; group_ids: string }>();
    for (const row of results) {
        const ids = parseNumberArray(row.group_ids);
        if (!ids.includes(id)) continue;
        const next = ids.filter((item) => item !== id);
        await c.env.DB.prepare(
            `UPDATE scheduled_mails SET group_ids = ?, updated_at = datetime('now') WHERE id = ?`
        ).bind(JSON.stringify(next), row.id).run();
    }
    return c.json({ success: true });
};

export default {
    list,
    save,
    remove,
    removeCompleted,
    toggle,
    listGroups,
    saveGroup,
    removeGroup,
};
