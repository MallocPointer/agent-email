import { Context, Hono } from 'hono'
import { verifyAddressToken } from '../address_auth';
import { createMimeMessage } from 'mimetext';
import { Resend } from 'resend';
import { WorkerMailer, WorkerMailerOptions } from 'worker-mailer';

import i18n from '../i18n';
import { CONSTANTS } from '../constants'
import { getJsonSetting, getDomains, getBooleanValue, getJsonObjectValue, getDomainMapValue, getMailDomain, includesDomain } from '../utils';
import { GeoData } from '../models'
import { handleListQuery, isSendMailBindingEnabled, updateAddressUpdatedAt } from '../common'
import { requestSendMailAccess } from './send_balance';
import { reserveSendMailLimit, releaseSendMailLimit } from './send_mail_limit_utils';


export const api = new Hono<HonoCustomType>()

api.post('/api/request_send_mail_access', async (c) => {
    const msgs = i18n.getMessagesbyContext(c);
    const { address } = c.get("jwtPayload")
    if (!address) {
        return c.text(msgs.AddressNotFoundMsg, 400)
    }
    const result = await requestSendMailAccess(c, address);
    if (result.status === "ok") {
        return c.json({ status: "ok" })
    }
    if (result.status === "already_requested") {
        return c.text(msgs.AlreadyRequestedMsg, 400)
    }
    return c.text(msgs.OperationFailedMsg, 500)
})

export const sendMailToVerifyAddress = async (
    c: Context<HonoCustomType>, address: string,
    reqJson: {
        from_name: string, to_mail: string, to_name: string,
        subject: string, content: string, is_html: boolean
    }
): Promise<void> => {
    const {
        from_name, to_mail, to_name,
        subject, content, is_html
    } = reqJson;
    const msg = createMimeMessage();
    msg.setSender(from_name ? { name: from_name, addr: address } : address);
    msg.setRecipient(to_name ? { name: to_name, addr: to_mail } : to_mail);
    msg.setSubject(subject);
    msg.addMessage({
        contentType: is_html ? 'text/html' : 'text/plain',
        data: content
    });
    const { EmailMessage } = await import('cloudflare:email');
    const message = new EmailMessage(address, to_mail, msg.asRaw());
    await c.env.SEND_MAIL.send(message);
}

export const sendMailByBinding = async (
    c: Context<HonoCustomType>, address: string,
    reqJson: {
        from_name: string, to_mail: string, to_name: string,
        subject: string, content: string, is_html: boolean
    }
): Promise<void> => {
    const {
        from_name, to_mail, to_name,
        subject, content, is_html
    } = reqJson;
    await c.env.SEND_MAIL.send({
        from: from_name ? { email: address, name: from_name } : address,
        to: to_name ? [`${to_name} <${to_mail}>`] : [to_mail],
        subject,
        ...(is_html ? { html: content } : { text: content }),
    });
}

const sendMailByResend = async (
    c: Context<HonoCustomType>, address: string,
    reqJson: {
        from_name: string, to_mail: string, to_name: string,
        subject: string, content: string, is_html: boolean
    }
): Promise<void> => {
    const mailDomain = getMailDomain(address);
    const token = c.env[
        `RESEND_TOKEN_${mailDomain.replace(/\./g, "_").toUpperCase()}`
    ] || c.env.RESEND_TOKEN;
    const resend = new Resend(token);
    const { data, error } = await resend.emails.send({
        from: reqJson.from_name ? `${reqJson.from_name} <${address}>` : address,
        to: reqJson.to_name ? `${reqJson.to_name} <${reqJson.to_mail}>` : reqJson.to_mail,
        subject: reqJson.subject,
        ...(reqJson.is_html ? {
            html: reqJson.content,
        } : {
            text: reqJson.content,
        })
    });
    if (error) {
        throw new Error(`Resend error: ${error.name} ${error.message}`);
    }
    console.log(`Resend success: ${JSON.stringify(data)}`);
}

const sendMailBySmtp = async (
    c: Context<HonoCustomType>, address: string,
    reqJson: {
        from_name: string, to_mail: string, to_name: string,
        subject: string, content: string, is_html: boolean
    },
    smtpOptions: WorkerMailerOptions
): Promise<void> => {
    await WorkerMailer.send(
        smtpOptions,
        {
            from: {
                name: reqJson.from_name,
                email: address
            },
            to: {
                name: reqJson.to_name,
                email: reqJson.to_mail
            },
            subject: reqJson.subject,
            text: reqJson.is_html ? undefined : reqJson.content,
            html: reqJson.is_html ? reqJson.content : undefined
        }
    )
}

export const sendMail = async (
    c: Context<HonoCustomType>, address: string,
    reqJson: {
        from_name: string, to_mail: string, to_name: string,
        subject: string, content: string, is_html: boolean
    }
): Promise<void> => {
    const msgs = i18n.getMessagesbyContext(c);
    if (!address) {
        throw new Error(msgs.AddressNotFoundMsg)
    }
    // check domain
    const mailDomain = getMailDomain(address);
    const domains = getDomains(c);
    if (!includesDomain(domains, mailDomain)) {
        throw new Error(msgs.InvalidDomainMsg)
    }
    const {
        from_name, to_mail, to_name,
        subject, content, is_html
    } = reqJson;
    if (!to_mail) {
        throw new Error(msgs.InvalidToMailMsg)
    }
    // check SEND_BLOCK_LIST_KEY
    const sendBlockList = await getJsonSetting(c, CONSTANTS.SEND_BLOCK_LIST_KEY) as string[];
    if (sendBlockList && sendBlockList.some((item) => to_mail.includes(item))) {
        throw new Error(msgs.AddressBlockedMsg)
    }
    if (!subject) {
        throw new Error(msgs.SubjectEmptyMsg)
    }
    if (!content) {
        throw new Error(msgs.ContentEmptyMsg)
    }
    // Reserve one slot from the account-wide daily/monthly quota before
    // sending. The counter is shared by every mailbox.
    const reservation = await reserveSendMailLimit(c);

    // send to verified address list
    let sendByVerifiedAddressList = false;
    try {
        const resendEnabled = c.env.RESEND_TOKEN || c.env[
            `RESEND_TOKEN_${mailDomain.replace(/\./g, "_").toUpperCase()}`
        ];
        // send by smtp
        const smtpConfigMap = getJsonObjectValue<Record<string, WorkerMailerOptions>>(c.env.SMTP_CONFIG);
        const smtpConfig = getDomainMapValue(smtpConfigMap, mailDomain);
        // send by verified address list
        if (c.env.SEND_MAIL) {
            const verifiedAddressList = await getJsonSetting(c, CONSTANTS.VERIFIED_ADDRESS_LIST_KEY) || [];
            if (verifiedAddressList.includes(to_mail)) {
                await sendMailToVerifyAddress(c, address, reqJson);
                sendByVerifiedAddressList = true;
            }
        }
        const sendMailBindingEnabled = isSendMailBindingEnabled(c, mailDomain);

        // send mail workflow
        if (sendByVerifiedAddressList) {
            // already sent by the verified address list path
        }
        // send by resend
        else if (resendEnabled) {
            await sendMailByResend(c, address, reqJson);
        }
        else if (smtpConfig) {
            await sendMailBySmtp(c, address, reqJson, smtpConfig);
        }
        else if (sendMailBindingEnabled) {
            await sendMailByBinding(c, address, reqJson);
        }
        else {
            throw new Error(`${msgs.EnableResendOrSmtpOrSendMailMsg} (${mailDomain})`);
        }
    } catch (error) {
        await releaseSendMailLimit(c, reservation);
        throw error;
    }

    // update address updated_at
    updateAddressUpdatedAt(c, address);
    // save to sendbox
    try {
        const reqIp = c.req.raw.headers.get("cf-connecting-ip")
        const geoData = new GeoData(reqIp, c.req.raw.cf as any);
        const body = {
            version: "v2",
            ...reqJson,
            geoData: geoData,
        };
        const { success: success2 } = await c.env.DB.prepare(
            `INSERT INTO sendbox (address, raw) VALUES (?, ?)`
        ).bind(address, JSON.stringify(body)).run();
        if (!success2) {
            console.warn(`Failed to save to sendbox for ${address}`);
        }
    } catch (e) {
        console.warn(`Failed to save to sendbox for ${address}`);
    }
}

const MAX_ATTACHMENTS = 32;
// Cloudflare Email Service per-message limits:
// https://developers.cloudflare.com/email-service/platform/limits/
// 25 MiB total message size including attachments, counted on the encoded MIME
// message, plus 16 KB of combined custom headers. The attachment budget is
// therefore derived from the encoded size, not from the raw decoded bytes.
const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
const HEADER_BUDGET_BYTES = 16 * 1024;
const MIME_PART_OVERHEAD_BYTES = 1024;
const BASE64_LINE_WIDTH = 76;

const base64MimeSize = (base64Length: number): number => {
    const lines = Math.ceil(base64Length / BASE64_LINE_WIDTH);
    return base64Length + 2 * lines;
};

const decodeBase64 = (base64: string): Uint8Array => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
};

export const sendMailWithAttachments = async (
    c: Context<HonoCustomType>,
    address: string,
    reqJson: {
        from_name?: string,
        to_mail: string,
        to_name?: string,
        subject: string,
        content: string,
        is_html?: boolean,
        attachments?: Array<{
            filename?: string,
            type?: string,
            content?: string,
        }>,
    }
): Promise<void> => {
    const msgs = i18n.getMessagesbyContext(c);
    if (!address) {
        throw new Error(msgs.AddressNotFoundMsg)
    }
    const mailDomain = getMailDomain(address);
    const domains = getDomains(c);
    if (!includesDomain(domains, mailDomain)) {
        throw new Error(msgs.InvalidDomainMsg)
    }
    const {
        from_name, to_mail, to_name,
        subject, content, is_html
    } = reqJson;
    if (!to_mail) {
        throw new Error(msgs.InvalidToMailMsg)
    }
    if (!subject) {
        throw new Error(msgs.SubjectEmptyMsg)
    }
    if (!content) {
        throw new Error(msgs.ContentEmptyMsg)
    }
    const sendBlockList = await getJsonSetting(c, CONSTANTS.SEND_BLOCK_LIST_KEY) as string[];
    if (sendBlockList && sendBlockList.some((item) => to_mail.includes(item))) {
        throw new Error(msgs.AddressBlockedMsg)
    }
    if (!c.env.SEND_MAIL) {
        throw new Error(msgs.EnableSendMailMsg)
    }
    if (!isSendMailBindingEnabled(c, mailDomain)) {
        throw new Error(`${msgs.EnableSendMailForDomainMsg} (${mailDomain})`)
    }
    const rawAttachments = Array.isArray(reqJson.attachments) ? reqJson.attachments : [];
    if (rawAttachments.length > MAX_ATTACHMENTS) {
        throw new Error(msgs.InvalidInputMsg)
    }
    let totalEncodedBytes = 0;
    const attachments = rawAttachments.map((attachment) => {
        const filename = String(attachment?.filename || "attachment")
            .replace(/[\r\n"]/g, " ")
            .trim()
            .slice(0, 200) || "attachment";
        const type = String(attachment?.type || "application/octet-stream")
            .replace(/[\r\n]/g, " ")
            .trim()
            .slice(0, 100) || "application/octet-stream";
        const base64 = String(attachment?.content || "").replace(/\s/g, "");
        if (!base64) {
            throw new Error(msgs.InvalidInputMsg)
        }
        let binary: Uint8Array;
        try {
            binary = decodeBase64(base64);
        } catch {
            throw new Error(msgs.InvalidInputMsg)
        }
        totalEncodedBytes += base64MimeSize(base64.length) + MIME_PART_OVERHEAD_BYTES;
        return {
            filename,
            type,
            content: binary,
            disposition: "attachment" as const,
        };
    });
    const bodyBytes = new TextEncoder().encode(content).byteLength;
    if (totalEncodedBytes + bodyBytes + HEADER_BUDGET_BYTES > MAX_MESSAGE_BYTES) {
        throw new Error(msgs.AttachmentTooLargeMsg)
    }

    // Reserve one slot from the account-wide daily/monthly quota before send.
    const reservation = await reserveSendMailLimit(c);
    try {
        await c.env.SEND_MAIL.send({
            from: from_name ? { email: address, name: from_name } : address,
            to: to_name ? [`${to_name} <${to_mail}>`] : [to_mail],
            subject,
            ...(is_html ? { html: content } : { text: content }),
            attachments,
        });
    } catch (error) {
        await releaseSendMailLimit(c, reservation);
        throw error;
    }

    updateAddressUpdatedAt(c, address);

    // Store metadata in the sent box, not the base64 attachment content.
    try {
        const reqIp = c.req.raw.headers.get("cf-connecting-ip")
        const geoData = new GeoData(reqIp, c.req.raw.cf as any);
        const body = {
            version: "v2",
            from_name,
            to_mail,
            to_name,
            subject,
            content,
            is_html,
            attachments: attachments.map((attachment) => ({
                filename: attachment.filename,
                type: attachment.type,
            })),
            geoData,
        };
        const { success } = await c.env.DB.prepare(
            `INSERT INTO sendbox (address, raw) VALUES (?, ?)`
        ).bind(address, JSON.stringify(body)).run();
        if (!success) {
            console.warn(`Failed to save to sendbox for ${address}`);
        }
    } catch (e) {
        console.warn(`Failed to save to sendbox for ${address}`);
    }
};

api.post('/api/send_mail_with_attachments', async (c) => {
    const { address } = c.get("jwtPayload")
    const reqJson = await c.req.json();
    try {
        await sendMailWithAttachments(c, address, reqJson);
    } catch (e) {
        console.error("Failed to send mail with attachments", e);
        return c.text(`Failed to send mail ${(e as Error).message}`, 400)
    }
    return c.json({ status: "ok" })
})

api.post('/api/send_mail', async (c) => {
    const { address } = c.get("jwtPayload")
    const reqJson = await c.req.json();
    try {
        await sendMail(c, address, reqJson);
    } catch (e) {
        console.error("Failed to send mail", e);
        return c.text(`Failed to send mail ${(e as Error).message}`, 400)
    }
    return c.json({ status: "ok" })
})

api.post('/external/api/send_mail', async (c) => {
    const body = await c.req.json();
    try {
        const { address } = await verifyAddressToken(c, body?.token);
        const { from_name, to_mail, to_name, subject, content, is_html } = body;
        const reqJson = { from_name, to_mail, to_name, subject, content, is_html };
        await sendMail(c, address as string, reqJson);
        return c.json({ status: "ok" })
    } catch (e) {
        console.error("Failed to send mail", e);
        return c.text(`Failed to send mail ${(e as Error).message}`, 400)
    }
})

export const getSendbox = async (
    c: Context<HonoCustomType>,
    address: string, limit: string, offset: string
): Promise<Response> => {
    if (!address) {
        return c.json({ "error": "No address" }, 400)
    }
    return await handleListQuery(c,
        `SELECT * FROM sendbox where address = ? `,
        `SELECT count(*) as count FROM sendbox where address = ? `,
        [address], limit, offset
    );
}

api.get('/api/sendbox', async (c) => {
    const { address } = c.get("jwtPayload")
    const { limit, offset } = c.req.query();
    return getSendbox(c, address, limit, offset);
})

api.delete('/api/sendbox/:id', async (c) => {
    const msgs = i18n.getMessagesbyContext(c);
    if (!getBooleanValue(c.env.ENABLE_USER_DELETE_EMAIL)) {
        return c.text(msgs.UserDeleteEmailDisabledMsg, 403)
    }
    const { address } = c.get("jwtPayload")
    const { id } = c.req.param();
    const { success } = await c.env.DB.prepare(
        `DELETE FROM sendbox WHERE address = ? and id = ? `
    ).bind(address, id).run();
    return c.json({
        success: success
    })
})
