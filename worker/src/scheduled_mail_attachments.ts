export const MAX_SCHEDULED_ATTACHMENTS = 32;
// Cloudflare Email Service per-message limits:
// total encoded MIME message <= 25 MiB and custom headers <= 16 KiB.
export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
export const HEADER_BUDGET_BYTES = 16 * 1024;
export const MIME_PART_OVERHEAD_BYTES = 1024;
export const BASE64_LINE_WIDTH = 76;
export const SCHEDULED_ATTACHMENT_PREFIX = "scheduled-mail-attachments/";

export type ScheduledAttachmentMeta = {
    id: string;
    filename: string;
    type: string;
    size: number;
};

export type PrepareScheduledAttachmentsOptions = {
    keepExistingWhenUndefined?: boolean;
};

export type PreparedScheduledAttachments = {
    attachments: ScheduledAttachmentMeta[];
    removed: ScheduledAttachmentMeta[];
    newAttachments: ScheduledAttachmentMeta[];
};

const base64MimeSize = (base64Length: number): number => {
    const lines = Math.ceil(base64Length / BASE64_LINE_WIDTH);
    return base64Length + 2 * lines;
};

const encodedSizeForDecodedSize = (decodedSize: number): number => {
    const base64Length = 4 * Math.ceil(decodedSize / 3);
    return base64MimeSize(base64Length) + MIME_PART_OVERHEAD_BYTES;
};

const decodeBase64 = (base64: string): Uint8Array => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
};

const sanitizeFilename = (value: unknown): string =>
    String(value || "attachment").replace(/[\r\n"]/g, " ").trim().slice(0, 200) || "attachment";

const sanitizeType = (value: unknown): string =>
    String(value || "application/octet-stream").replace(/[\r\n]/g, " ").trim().slice(0, 100) || "application/octet-stream";

export const parseScheduledAttachments = (value: string | null | undefined): ScheduledAttachmentMeta[] => {
    if (!value) return [];
    try {
        const parsed = JSON.parse(value);
        if (!Array.isArray(parsed)) return [];
        return parsed
            .map((item) => {
                const record = (item || {}) as Record<string, unknown>;
                return {
                    id: String(record.id || ""),
                    filename: sanitizeFilename(record.filename),
                    type: sanitizeType(record.type),
                    size: Number(record.size || 0),
                };
            })
            .filter((item) => item.id.length > 0 && Number.isFinite(item.size) && item.size >= 0);
    } catch {
        return [];
    }
};

export const attachmentObjectKey = (id: string): string => `${SCHEDULED_ATTACHMENT_PREFIX}${id}`;

export const deleteScheduledAttachmentObjects = async (
    env: Bindings,
    attachments: ScheduledAttachmentMeta[],
): Promise<void> => {
    if (!attachments.length || !env.MAIL_ATTACHMENTS) return;
    const results = await Promise.allSettled(
        attachments.map((attachment) => env.MAIL_ATTACHMENTS.delete(attachmentObjectKey(attachment.id)))
    );
    for (const result of results) {
        if (result.status === "rejected") {
            console.warn("Failed to delete scheduled attachment from R2", result.reason);
        }
    }
};

export const prepareScheduledAttachments = async (
    env: Bindings,
    incoming: unknown,
    existing: ScheduledAttachmentMeta[],
    contentBytes: number,
    options: PrepareScheduledAttachmentsOptions = {},
): Promise<PreparedScheduledAttachments> => {
    if (incoming === undefined && options.keepExistingWhenUndefined) {
        return { attachments: existing, removed: [], newAttachments: [] };
    }
    if (incoming !== undefined && !Array.isArray(incoming)) {
        throw new Error("附件格式无效");
    }
    const raw = Array.isArray(incoming) ? incoming : [];
    if (raw.length > MAX_SCHEDULED_ATTACHMENTS) {
        throw new Error(`附件数量不能超过 ${MAX_SCHEDULED_ATTACHMENTS} 个`);
    }

    const existingById = new Map(existing.map((item) => [item.id, item]));
    const keptIds = new Set<string>();
    const attachments: ScheduledAttachmentMeta[] = [];
    const pendingUploads: Array<{ meta: ScheduledAttachmentMeta; bytes: Uint8Array }> = [];
    let totalEncodedBytes = 0;

    for (const item of raw) {
        const record = (item || {}) as Record<string, unknown>;
        const existingId = String(record.id || "");
        const content = record.content;
        if (existingId && existingById.has(existingId) && (content === undefined || content === null || content === "")) {
            const kept = existingById.get(existingId)!;
            if (!keptIds.has(kept.id)) {
                keptIds.add(kept.id);
                attachments.push(kept);
                totalEncodedBytes += encodedSizeForDecodedSize(kept.size);
            }
            continue;
        }
        if (typeof content !== "string" || !content.trim()) {
            if (existingId) {
                throw new Error("附件不存在或已失效，请重新上传");
            }
            continue;
        }
        const base64 = content.replace(/\s/g, "");
        let bytes: Uint8Array;
        try {
            bytes = decodeBase64(base64);
        } catch {
            throw new Error("附件内容不是有效的 base64");
        }
        if (bytes.length === 0) {
            throw new Error("附件内容不能为空");
        }
        const meta: ScheduledAttachmentMeta = {
            id: crypto.randomUUID(),
            filename: sanitizeFilename(record.filename),
            type: sanitizeType(record.type),
            size: bytes.length,
        };
        attachments.push(meta);
        pendingUploads.push({ meta, bytes });
        totalEncodedBytes += base64MimeSize(base64.length) + MIME_PART_OVERHEAD_BYTES;
        if (attachments.length > MAX_SCHEDULED_ATTACHMENTS) {
            throw new Error(`附件数量不能超过 ${MAX_SCHEDULED_ATTACHMENTS} 个`);
        }
    }

    if (totalEncodedBytes + contentBytes + HEADER_BUDGET_BYTES > MAX_MESSAGE_BYTES) {
        throw new Error("附件过大：编码后的邮件总大小超过 25 MiB 上限");
    }

    const uploaded: ScheduledAttachmentMeta[] = [];
    if (pendingUploads.length > 0) {
        if (!env.MAIL_ATTACHMENTS) {
            throw new Error("附件存储未配置");
        }
        try {
            for (const upload of pendingUploads) {
                await env.MAIL_ATTACHMENTS.put(attachmentObjectKey(upload.meta.id), upload.bytes, {
                    httpMetadata: { contentType: upload.meta.type },
                    customMetadata: { filename: upload.meta.filename },
                });
                uploaded.push(upload.meta);
            }
        } catch (error) {
            await deleteScheduledAttachmentObjects(env, uploaded);
            throw error;
        }
    }

    return {
        attachments,
        removed: existing.filter((item) => !keptIds.has(item.id)),
        newAttachments: pendingUploads.map((upload) => upload.meta),
    };
};
