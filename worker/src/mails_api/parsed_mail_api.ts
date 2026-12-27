import { Context } from 'hono'

import { handleMailListQuery, updateAddressUpdatedAt } from '../common'
import { commonParseMail } from '../utils/mail_parser'
import { resolveRawEmailRow } from '../gzip'

// Read only the header block of the raw email (never the body/attachments).
// Used by polling clients to tell a reply from a brand-new email.
const parseThreadHeaders = (raw: string) => {
    const headerBlock = raw.split(/\r?\n\r?\n/, 1)[0] || '';
    const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
    const get = (name: string): string | null => {
        const match = unfolded.match(new RegExp(`^${name}:\\s*(.*)$`, 'im'));
        return match ? match[1].trim() : null;
    };
    return {
        message_id: get('Message-ID') || get('Message-Id') || null,
        in_reply_to: get('In-Reply-To') || null,
        references: get('References') || null,
    };
};

const toParsedMailRow = async (row: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const raw = typeof row.raw === 'string' ? row.raw : '';
    const parsed = raw ? await commonParseMail({ rawEmail: raw }) : undefined;
    const { raw: _raw, ...rest } = row;
    return {
        ...rest,
        sender: parsed?.sender?.trim() ?? '',
        subject: parsed?.subject ?? '',
        text: parsed?.text ?? '',
        html: parsed?.html ?? '',
        attachments: (parsed?.attachments ?? []).map(a => ({
            filename: a.filename,
            mimeType: a.mimeType,
            disposition: a.disposition,
            size: a.content?.length ?? 0,
        })),
    };
};

const listParsedMails = async (c: Context<HonoCustomType>) => {
    const { address } = c.get("jwtPayload");
    if (!address) return c.json({ "error": "No address" }, 400);
    const { limit, offset } = c.req.query();
    if (Number.parseInt(offset) <= 0) updateAddressUpdatedAt(c, address);
    const listRes = await handleMailListQuery(c,
        `SELECT * FROM raw_mails where address = ?`,
        `SELECT count(*) as count FROM raw_mails where address = ?`,
        [address], limit, offset
    );
    if (listRes.status !== 200) return listRes;
    const { results, count } = await listRes.json() as { results: Record<string, unknown>[], count: number };
    const parsed = await Promise.all(results.map(toParsedMailRow));
    return c.json({ results: parsed, count });
};

const getParsedMail = async (c: Context<HonoCustomType>) => {
    const { address } = c.get("jwtPayload");
    const { mail_id } = c.req.param();
    const row = await c.env.DB.prepare(
        `SELECT * FROM raw_mails where id = ? and address = ?`
    ).bind(mail_id, address).first();
    if (!row) return c.json(null);
    const resolved = await resolveRawEmailRow(c.env.DB, row);
    const parsed = await toParsedMailRow(resolved as Record<string, unknown>);
    return c.json({
        ...parsed,
        thread: parseThreadHeaders(typeof resolved.raw === 'string' ? resolved.raw : ''),
    });
};

export default { listParsedMails, getParsedMail };
