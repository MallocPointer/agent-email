import { Context } from 'hono'

import { getIntValue } from '../utils'

// Sending is gated only by the shared daily/monthly send quota
// (send_mail_limit_utils). The legacy per-address balance in address_sender is
// no longer checked or decremented, so there is no one-off allowance to run out
// of. The helpers below are kept only for compatibility with older clients and
// the legacy redeem-code type.

export const ensureDefaultSendBalance = async (
    c: Context<HonoCustomType>,
    address: string
): Promise<void> => {
    if (!address) {
        return;
    }
    const default_balance = getIntValue(c.env.DEFAULT_SEND_BALANCE, 0);
    if (default_balance <= 0) {
        return;
    }
    // Auto-initialize a sender row only when one does not exist yet.
    // Existing rows — including admin-disabled ones — are never touched.
    await c.env.DB.prepare(
        `INSERT INTO address_sender (address, balance, enabled) VALUES (?, ?, ?)
        ON CONFLICT(address) DO NOTHING`
    ).bind(address, default_balance, 1).run();
}

export const requestSendMailAccess = async (
    c: Context<HonoCustomType>,
    address: string
): Promise<{
    status: 'ok' | 'already_requested' | 'operation_failed'
}> => {
    // No per-address permission is required anymore; the shared quota decides
    // whether a send is allowed.
    void c;
    void address;
    return { status: 'ok' };
}
