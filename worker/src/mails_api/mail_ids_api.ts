import { Context } from 'hono'

/**
 * Lightweight message index for polling clients.
 *
 * Returns only the fields a poller needs to discover new mail. It does not
 * select raw_blob/raw, does not decompress gzip data, and does not run the
 * MIME parser. The client can then fetch each new message with
 * GET /api/parsed_mail/:id, so polling cost stays flat as the mailbox grows.
 */
const listMailIds = async (c: Context<HonoCustomType>) => {
    const { address } = c.get("jwtPayload")
    if (!address) {
        return c.json({ error: "No address" }, 400)
    }
    const limit = Number.parseInt(c.req.query("limit") ?? "50")
    const offset = Number.parseInt(c.req.query("offset") ?? "0")
    if (!Number.isFinite(limit) || limit < 1 || limit > 100) {
        return c.text("Invalid limit", 400)
    }
    if (!Number.isFinite(offset) || offset < 0) {
        return c.text("Invalid offset", 400)
    }
    const { results } = await c.env.DB.prepare(
        `SELECT id, source, created_at FROM raw_mails WHERE address = ? ORDER BY id DESC LIMIT ? OFFSET ?`
    ).bind(address, limit, offset).all()
    return c.json({ results })
}

export default { listMailIds }
