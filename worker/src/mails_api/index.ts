import { Hono, type Context } from 'hono'

import parsed_mail_api from './parsed_mail_api';
import mail_ids_api from './mail_ids_api';
import mail_ai_processing_api from './mail_ai_processing_api';
import { notifyMailScheduler, getMailSchedulerStatus } from '../mail_scheduler_do';
import { cleanupAutoDeleteScheduledMails } from '../scheduled_mails';
import scheduledMailApi from '../admin_api/scheduled_mail_api';
import mails_crud from './mails_crud';
import new_address from './new_address';
import auto_reply from './auto_reply'
import webhook_settings from './webhook_settings';
import s3_attachment from './s3_attachment';
import address_auth from './address_auth';

export const api = new Hono<HonoCustomType>()

// auto reply
api.get('/api/auto_reply', auto_reply.getAutoReply)
api.post('/api/auto_reply', auto_reply.saveAutoReply)

// webhook
api.get('/api/webhook/settings', webhook_settings.getWebhookSettings)
api.post('/api/webhook/settings', webhook_settings.saveWebhookSettings)
api.post('/api/webhook/test', webhook_settings.testWebhookSettings)
api.post('/api/webhook/check_filter', webhook_settings.checkWebhookFilter)

// attachment (S3)
api.get('/api/attachment/list', s3_attachment.list)
api.post('/api/attachment/delete', s3_attachment.deleteKey)
api.post('/api/attachment/put_url', s3_attachment.getSignedPutUrl)
api.post('/api/attachment/get_url', s3_attachment.getSignedGetUrl)

// mail crud
api.get('/api/mails', mails_crud.listMails)
api.get('/api/mail/:mail_id', mails_crud.getMail)
api.delete('/api/mails/:id', mails_crud.deleteMail)
api.patch('/api/mails/:id/read', mails_crud.updateMailReadStatus)
api.post('/api/mails/:mail_id/summarize', mail_ai_processing_api.limitBody, mail_ai_processing_api.summarize)
api.post('/api/mails/:mail_id/translate', mail_ai_processing_api.limitBody, mail_ai_processing_api.translate)
api.get('/api/mails/custom-model', mail_ai_processing_api.checkProxyBase)
api.post('/api/mails/:mail_id/custom-model', mail_ai_processing_api.limitProxyBody, mail_ai_processing_api.proxyCustomModel)

// lightweight index for polling clients (no raw body, no MIME parsing)
api.get('/api/mail_ids', mail_ids_api.listMailIds)

// parsed mail (server-side parsed subject/text/html/attachments)
api.get('/api/parsed_mails', parsed_mail_api.listParsedMails)
api.get('/api/parsed_mail/:mail_id', parsed_mail_api.getParsedMail)

// address settings / lifecycle
api.get('/api/settings', mails_crud.getSettings)
api.post('/api/new_address', new_address.createNewAddress)
api.delete('/api/delete_address', mails_crud.deleteAddress)
api.delete('/api/clear_inbox', mails_crud.clearInbox)
api.delete('/api/clear_sent_items', mails_crud.clearSentItems)

// address auth
api.post('/api/address_change_password', address_auth.changePassword)
api.post('/api/address_login', address_auth.login)

const requireSchedulerAgent = async (c: Context<HonoCustomType>, next: () => Promise<void>) => {
    const { address } = c.get('jwtPayload')
    const agentAddress = (c.env.AGENT_ADDRESS || 'agent@example.com').trim().toLowerCase()
    if (String(address || '').trim().toLowerCase() !== agentAddress) {
        return c.text('仅配置的 agent 邮箱地址可管理定时邮件', 403)
    }
    await next()
}

// maintenance: ask the scheduler Durable Object to recalculate its alarm from D1
api.post('/api/scheduler/reschedule', requireSchedulerAgent, async (c) => {
    await notifyMailScheduler(c.env)
    return c.json({ ok: true })
})

// maintenance: run the 30-day retention cleanup on demand
api.post('/api/scheduler/cleanup', requireSchedulerAgent, async (c) => {
    const deleted = await cleanupAutoDeleteScheduledMails(c.env)
    return c.json({ ok: true, deleted })
})

// maintenance: inspect the live Durable Object alarm and pending D1 rules
api.get('/api/scheduler/status', requireSchedulerAgent, async (c) => {
    const [status, next, active] = await Promise.all([
        getMailSchedulerStatus(c.env),
        c.env.DB.prepare(
            `SELECT next_run_at FROM scheduled_mails
             WHERE enabled = 1 AND next_run_at IS NOT NULL
             ORDER BY next_run_at ASC LIMIT 1`
        ).first<{ next_run_at: string | null }>(),
        c.env.DB.prepare(
            `SELECT COUNT(*) AS c FROM scheduled_mails
             WHERE enabled = 1 AND next_run_at IS NOT NULL`
        ).first<{ c: number }>(),
    ])
    return c.json({
        ok: true,
        server_time: new Date().toISOString(),
        alarm: status.alarm,
        alarm_iso: status.alarm ? new Date(status.alarm).toISOString() : null,
        next_run_at: next?.next_run_at ?? null,
        active_count: Number(active?.c ?? 0),
    })
})

// agent-accessible scheduler management API (JWT + site password, WAF-exempt /api)
api.get('/api/scheduler/schedules', requireSchedulerAgent, scheduledMailApi.list)
api.post('/api/scheduler/schedules', requireSchedulerAgent, scheduledMailApi.save)
api.post('/api/scheduler/schedules/:id/toggle', requireSchedulerAgent, scheduledMailApi.toggle)
api.delete('/api/scheduler/schedules/completed', requireSchedulerAgent, scheduledMailApi.removeCompleted)
api.delete('/api/scheduler/schedules/:id', requireSchedulerAgent, scheduledMailApi.remove)
api.get('/api/scheduler/groups', requireSchedulerAgent, scheduledMailApi.listGroups)
api.post('/api/scheduler/groups', requireSchedulerAgent, scheduledMailApi.saveGroup)
api.delete('/api/scheduler/groups/:id', requireSchedulerAgent, scheduledMailApi.removeGroup)
