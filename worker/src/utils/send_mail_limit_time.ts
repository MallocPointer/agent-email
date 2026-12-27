// The shared send quota follows the deployment's local day (UTC+8): the daily
// counter rolls over at 24:00 UTC+8 (16:00 UTC) and the monthly counter at
// 00:00 UTC+8 on the first day of the month.
export const SEND_MAIL_LIMIT_UTC_OFFSET_HOURS = 8;

const OFFSET_MS = SEND_MAIL_LIMIT_UTC_OFFSET_HOURS * 60 * 60 * 1000;

export const toQuotaTime = (date: Date): Date => new Date(date.getTime() + OFFSET_MS);

const pad2 = (value: number): string => String(value).padStart(2, "0");

export const getQuotaOffsetLabel = (): string => {
    const sign = SEND_MAIL_LIMIT_UTC_OFFSET_HOURS < 0 ? "-" : "+";
    return `${sign}${pad2(Math.abs(SEND_MAIL_LIMIT_UTC_OFFSET_HOURS))}:00`;
}

export const getDailyCountKey = (prefix: string, date: Date = new Date()): string => {
    const quotaTime = toQuotaTime(date);
    const yyyy = quotaTime.getUTCFullYear();
    const mm = pad2(quotaTime.getUTCMonth() + 1);
    const dd = pad2(quotaTime.getUTCDate());
    return `${prefix}daily:${yyyy}-${mm}-${dd}`;
}

export const getMonthlyCountKey = (prefix: string, date: Date = new Date()): string => {
    const quotaTime = toQuotaTime(date);
    const yyyy = quotaTime.getUTCFullYear();
    const mm = pad2(quotaTime.getUTCMonth() + 1);
    return `${prefix}monthly:${yyyy}-${mm}`;
}

export const getNextDailyReset = (date: Date = new Date()): Date => {
    const quotaTime = toQuotaTime(date);
    const nextQuotaMidnight = Date.UTC(
        quotaTime.getUTCFullYear(),
        quotaTime.getUTCMonth(),
        quotaTime.getUTCDate() + 1,
    );
    return new Date(nextQuotaMidnight - OFFSET_MS);
}

export const getNextMonthlyReset = (date: Date = new Date()): Date => {
    const quotaTime = toQuotaTime(date);
    const nextQuotaMonth = Date.UTC(
        quotaTime.getUTCFullYear(),
        quotaTime.getUTCMonth() + 1,
        1,
    );
    return new Date(nextQuotaMonth - OFFSET_MS);
}

export const formatQuotaDateTime = (date: Date): string => {
    const quotaTime = toQuotaTime(date);
    return `${quotaTime.getUTCFullYear()}-${pad2(quotaTime.getUTCMonth() + 1)}-${pad2(quotaTime.getUTCDate())}`
        + `T${pad2(quotaTime.getUTCHours())}:${pad2(quotaTime.getUTCMinutes())}:${pad2(quotaTime.getUTCSeconds())}`
        + getQuotaOffsetLabel();
}
