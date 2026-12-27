import { Context } from "hono";
import i18n from "../i18n";
import { SendMailLimitConfig } from "../models";
import { CONSTANTS } from "../constants";
import { getJsonObjectValue, getSetting } from "../utils";
import {
    getDailyCountKey as buildDailyCountKey,
    getMonthlyCountKey as buildMonthlyCountKey,
    getNextDailyReset,
    getNextMonthlyReset,
    formatQuotaDateTime,
    getQuotaOffsetLabel,
} from "../utils/send_mail_limit_time";

class SendMailLimitError extends Error {
    constructor(message: string) {
        super(message);
    }
}

const parseLimitValue = (value: unknown): number | null => {
    if (value === null || typeof value === "undefined") {
        return null;
    }
    if (!Number.isInteger(value) || (value as number) < -1) {
        return null;
    }
    return value as number;
}

const isValidLimitValue = (value: number | null): boolean => {
    return value === -1 || (value !== null && value >= 0);
}

const parseSendMailLimitConfig = (value: unknown): SendMailLimitConfig | null => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return null;
    }
    const config = value as Record<string, unknown>;
    if (typeof config.dailyEnabled !== "boolean" || typeof config.monthlyEnabled !== "boolean") {
        return null;
    }
    const dailyLimit = parseLimitValue(config.dailyLimit);
    const monthlyLimit = parseLimitValue(config.monthlyLimit);
    const monthlyValid = config.monthlyEnabled
        ? isValidLimitValue(monthlyLimit)
        : (config.monthlyLimit === null || typeof config.monthlyLimit === "undefined" || monthlyLimit !== null);
    const dailyValid = config.dailyEnabled
        ? isValidLimitValue(dailyLimit)
        : (config.dailyLimit === null || typeof config.dailyLimit === "undefined" || dailyLimit !== null);
    if (!dailyValid || !monthlyValid) {
        return null;
    }
    return {
        dailyEnabled: config.dailyEnabled,
        monthlyEnabled: config.monthlyEnabled,
        dailyLimit,
        monthlyLimit,
    };
}

export const validateSendMailLimitConfig = (value: unknown): boolean => {
    return !!parseSendMailLimitConfig(value);
}

export const getSendMailLimitConfigToSave = (
    value: unknown
): SendMailLimitConfig | null => {
    const sendMailLimitConfig = parseSendMailLimitConfig(value);
    if (!sendMailLimitConfig) {
        return null;
    }
    return {
        dailyEnabled: sendMailLimitConfig.dailyEnabled,
        monthlyEnabled: sendMailLimitConfig.monthlyEnabled,
        dailyLimit: sendMailLimitConfig.dailyEnabled ? sendMailLimitConfig.dailyLimit : null,
        monthlyLimit: sendMailLimitConfig.monthlyEnabled ? sendMailLimitConfig.monthlyLimit : null,
    };
}

export const getSendMailLimitConfig = async (
    c: Context<HonoCustomType>
): Promise<SendMailLimitConfig | null> => {
    return getSendMailLimitConfigToSave(getJsonObjectValue<SendMailLimitConfig>(
        await getSetting(c, CONSTANTS.SEND_MAIL_LIMIT_CONFIG_KEY)
    ));
}

// The shared send quota follows the deployment's local day. This deployment is
// UTC+8, so the daily counter rolls over at 24:00 UTC+8 (16:00 UTC) and the
// monthly counter rolls over at the first day of the month 00:00 UTC+8.
const getDailyCountKey = (date: Date = new Date()): string =>
    buildDailyCountKey(CONSTANTS.SEND_MAIL_LIMIT_COUNT_KEY_PREFIX, date);

const getMonthlyCountKey = (date: Date = new Date()): string =>
    buildMonthlyCountKey(CONSTANTS.SEND_MAIL_LIMIT_COUNT_KEY_PREFIX, date);

const getCount = async (
    c: Context<HonoCustomType>,
    key: string
): Promise<number> => {
    const value = await getSetting(c, key);
    if (!value) {
        return 0;
    }
    const parsed = Number.parseInt(value, 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
        return 0;
    }
    return parsed;
}

const cleanupSendMailLimitCount = async (
    c: Context<HonoCustomType>,
    currentDailyKey: string,
    currentMonthlyKey: string
): Promise<void> => {
    await c.env.DB.batch([
        c.env.DB.prepare(
            `DELETE FROM settings
            WHERE key LIKE ?
            AND key < ?`
        ).bind(`${CONSTANTS.SEND_MAIL_LIMIT_COUNT_KEY_PREFIX}daily:%`, currentDailyKey),
        c.env.DB.prepare(
            `DELETE FROM settings
            WHERE key LIKE ?
            AND key < ?`
        ).bind(`${CONSTANTS.SEND_MAIL_LIMIT_COUNT_KEY_PREFIX}monthly:%`, currentMonthlyKey),
    ]);
}

export type SendMailLimitReservation = {
    daily: boolean;
    monthly: boolean;
    // Keys captured at reservation time so a rollover at 24:00 UTC+8 cannot
    // release the slot from the next day's counter.
    dailyKey: string | null;
    monthlyKey: string | null;
};

const reserveCount = async (
    c: Context<HonoCustomType>,
    key: string,
    limit: number,
): Promise<boolean> => {
    if (limit <= 0) {
        return false;
    }
    // Atomic reservation: the row is only incremented when it is still below
    // the limit. Concurrent sends therefore cannot exceed the shared quota.
    const result = await c.env.DB.prepare(
        `INSERT INTO settings (key, value)
        VALUES (?, '1')
        ON CONFLICT(key) DO UPDATE SET
            value = CAST(settings.value AS INTEGER) + 1,
            updated_at = datetime('now')
        WHERE CAST(settings.value AS INTEGER) < ?`
    ).bind(key, limit).run();
    const changes = (result.meta as { changes?: number } | undefined)?.changes ?? 0;
    return changes > 0;
};

const releaseCount = async (
    c: Context<HonoCustomType>,
    key: string,
): Promise<void> => {
    await c.env.DB.prepare(
        `UPDATE settings
        SET value = MAX(CAST(value AS INTEGER) - 1, 0),
            updated_at = datetime('now')
        WHERE key = ?`
    ).bind(key).run();
};

/**
 * Reserve one send slot from the account-wide daily/monthly quota.
 * This is shared by every mailbox, not counted per address.
 * Throws SendMailLimitError when the shared quota is exhausted, and fails
 * closed when the database reservation itself fails.
 */
export const reserveSendMailLimit = async (
    c: Context<HonoCustomType>
): Promise<SendMailLimitReservation> => {
    const reservation: SendMailLimitReservation = {
        daily: false, monthly: false, dailyKey: null, monthlyKey: null,
    };
    const msgs = i18n.getMessagesbyContext(c);
    const config = await getSendMailLimitConfig(c);
    if (!config || (!config.dailyEnabled && !config.monthlyEnabled)) {
        return reservation;
    }
    if (config.dailyEnabled && config.dailyLimit !== null && config.dailyLimit !== -1) {
        const dailyKey = getDailyCountKey();
        if (!(await reserveCount(c, dailyKey, config.dailyLimit))) {
            throw new SendMailLimitError(msgs.ServerSendMailDailyLimitMsg);
        }
        reservation.daily = true;
        reservation.dailyKey = dailyKey;
    }
    if (config.monthlyEnabled && config.monthlyLimit !== null && config.monthlyLimit !== -1) {
        const monthlyKey = getMonthlyCountKey();
        if (!(await reserveCount(c, monthlyKey, config.monthlyLimit))) {
            if (reservation.daily && reservation.dailyKey) {
                await releaseCount(c, reservation.dailyKey);
            }
            throw new SendMailLimitError(msgs.ServerSendMailMonthlyLimitMsg);
        }
        reservation.monthly = true;
        reservation.monthlyKey = monthlyKey;
    }
    try {
        await cleanupSendMailLimitCount(c, getDailyCountKey(), getMonthlyCountKey());
    } catch (error) {
        console.warn("Failed to clean up send mail limit counts", error);
    }
    return reservation;
};

/**
 * Give back a reservation when the actual send failed.
 */
export const releaseSendMailLimit = async (
    c: Context<HonoCustomType>,
    reservation: SendMailLimitReservation,
): Promise<void> => {
    try {
        if (reservation.daily && reservation.dailyKey) {
            await releaseCount(c, reservation.dailyKey);
        }
        if (reservation.monthly && reservation.monthlyKey) {
            await releaseCount(c, reservation.monthlyKey);
        }
    } catch (error) {
        console.warn("Failed to release send mail limit reservation", error);
    }
};

export const ensureSendMailLimit = async (
    c: Context<HonoCustomType>
): Promise<void> => {
    try {
        const msgs = i18n.getMessagesbyContext(c);
        const config = await getSendMailLimitConfig(c);
        if (!config || (!config.dailyEnabled && !config.monthlyEnabled)) {
            return;
        }
        if (config.dailyEnabled && config.dailyLimit !== null && config.dailyLimit !== -1) {
            const current = await getCount(c, getDailyCountKey());
            if (current >= config.dailyLimit) {
                throw new SendMailLimitError(msgs.ServerSendMailDailyLimitMsg);
            }
        }
        if (config.monthlyEnabled && config.monthlyLimit !== null && config.monthlyLimit !== -1) {
            const current = await getCount(c, getMonthlyCountKey());
            if (current >= config.monthlyLimit) {
                throw new SendMailLimitError(msgs.ServerSendMailMonthlyLimitMsg);
            }
        }
    } catch (error) {
        if (error instanceof SendMailLimitError) {
            throw error;
        }
        console.warn("Failed to ensure send mail limit", error);
    }
}

export type SendMailLimitPeriodStatus = {
    enabled: boolean;
    limit: number | null;
    used: number;
    remaining: number | null;
    reset_at: string;
};

export type SendMailLimitStatus = {
    timezone_offset: string;
    daily: SendMailLimitPeriodStatus;
    monthly: SendMailLimitPeriodStatus;
};

const remainingOf = (limit: number | null, used: number): number | null => {
    if (limit === null || limit < 0) {
        return null;
    }
    return Math.max(limit - used, 0);
}

/**
 * Read-only view of the shared send quota, so a mailbox can see how much of
 * the daily/monthly allowance is left and when the counters roll over
 * (24:00 UTC+8).
 */
export const getSendMailLimitStatus = async (
    c: Context<HonoCustomType>
): Promise<SendMailLimitStatus> => {
    const config = await getSendMailLimitConfig(c);
    const now = new Date();
    const dailyEnabled = Boolean(config?.dailyEnabled);
    const monthlyEnabled = Boolean(config?.monthlyEnabled);
    const dailyLimit = dailyEnabled ? (config?.dailyLimit ?? null) : null;
    const monthlyLimit = monthlyEnabled ? (config?.monthlyLimit ?? null) : null;
    const dailyUsed = dailyEnabled ? await getCount(c, getDailyCountKey(now)) : 0;
    const monthlyUsed = monthlyEnabled ? await getCount(c, getMonthlyCountKey(now)) : 0;
    return {
        timezone_offset: getQuotaOffsetLabel(),
        daily: {
            enabled: dailyEnabled,
            limit: dailyLimit,
            used: dailyUsed,
            remaining: remainingOf(dailyLimit, dailyUsed),
            reset_at: formatQuotaDateTime(getNextDailyReset(now)),
        },
        monthly: {
            enabled: monthlyEnabled,
            limit: monthlyLimit,
            used: monthlyUsed,
            remaining: remainingOf(monthlyLimit, monthlyUsed),
            reset_at: formatQuotaDateTime(getNextMonthlyReset(now)),
        },
    };
}

const increaseCount = async (
    c: Context<HonoCustomType>,
    key: string,
): Promise<void> => {
    await c.env.DB.prepare(
        `INSERT INTO settings (key, value)
        VALUES (?, '1')
        ON CONFLICT(key) DO UPDATE SET
            value = CAST(COALESCE(value, '0') AS INTEGER) + 1,
            updated_at = datetime('now')`
    ).bind(key).run();
}

export const increaseSendMailLimitCount = async (
    c: Context<HonoCustomType>
): Promise<void> => {
    try {
        const config = await getSendMailLimitConfig(c);
        if (!config || (!config.dailyEnabled && !config.monthlyEnabled)) {
            return;
        }
        const dailyKey = getDailyCountKey();
        const monthlyKey = getMonthlyCountKey();
        if (config.dailyEnabled) {
            await increaseCount(c, dailyKey);
        }
        if (config.monthlyEnabled) {
            await increaseCount(c, monthlyKey);
        }
        await cleanupSendMailLimitCount(c, dailyKey, monthlyKey);
    } catch (error) {
        if (error instanceof SendMailLimitError) {
            throw error;
        }
        console.warn(`Failed to increment send_mail_limit_count`, error);
    }
}
