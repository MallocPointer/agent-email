<script setup>
import { computed, onMounted, ref } from 'vue'
import {
    NAlert, NButton, NCard, NCheckbox, NCheckboxGroup, NDatePicker, NForm, NFormItem, NInput,
    NModal, NPopconfirm, NRadioButton, NRadioGroup, NSelect, NSpace, NSwitch,
    NTable, NTag, useMessage
} from 'naive-ui'
import { api } from '../../api'

const message = useMessage()
const loading = ref(false)
const schedules = ref([])
const groups = ref([])
const scheduleTotal = ref(0)

const filterQ = ref('')
const filterType = ref('')
const filterState = ref('')
const filterRange = ref(null)

const typeFilterOptions = [
    { label: '一次性', value: 'once' },
    { label: '周期', value: 'recurring' }
]
const stateFilterOptions = [
    { label: '启用中', value: 'enabled' },
    { label: '已完成', value: 'completed' },
    { label: '失败', value: 'failed' },
    { label: '停用', value: 'disabled' }
]
const autoDeleteOptions = [
    { label: '不自动删除（保留历史）', value: 0 },
    { label: '完成后 30 天自动删除', value: 30 }
]

const showScheduleModal = ref(false)
const editingId = ref(null)
const scheduleForm = ref(defaultSchedule())

const showGroupModal = ref(false)
const editingGroupId = ref(null)
const groupForm = ref({ name: '', recipientsText: '' })

const MAX_SCHEDULED_ATTACHMENTS = 32
const MAX_MESSAGE_BYTES = 25 * 1024 * 1024
const HEADER_BUDGET_BYTES = 16 * 1024
const MIME_PART_OVERHEAD_BYTES = 1024
const BASE64_LINE_WIDTH = 76

const weekdayLabels = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 7: '周日' }
const weekdays = [1, 2, 3, 4, 5, 6, 7]

function localToday() {
    return new Date().toLocaleDateString('en-CA')
}

function defaultSchedule() {
    return {
        name: '',
        enabled: true,
        schedule_type: 'recurring',
        timezone: 'Asia/Shanghai',
        group_ids: [],
        recipientsText: '',
        from_name: 'Agent',
        subject: '',
        content: '',
        is_html: false,
        attachments: [],
        auto_delete_days: 0,
        run_at_local: '',
        start_date: localToday(),
        end_date: '',
        timesText: '08:00',
        weekdays: [1, 2, 3, 4, 5, 6, 7]
    }
}

const groupOptions = computed(() => groups.value.map((group) => ({
    label: `${group.name} (${(group.recipients || []).length})`,
    value: group.id
})))

const parseEmails = (text) => String(text || '')
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter(Boolean)

const parseTimes = (text) => String(text || '')
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter(Boolean)

function formatBytes(bytes) {
    const value = Number(bytes || 0)
    if (value < 1024) return `${value} B`
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
    return `${(value / (1024 * 1024)).toFixed(2)} MiB`
}

function base64MimeSize(base64Length) {
    const lines = Math.ceil(base64Length / BASE64_LINE_WIDTH)
    return base64Length + 2 * lines
}

function encodedSizeForDecodedSize(decodedSize) {
    const base64Length = 4 * Math.ceil(decodedSize / 3)
    return base64MimeSize(base64Length) + MIME_PART_OVERHEAD_BYTES
}

function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer)
    const chunkSize = 0x8000
    let binary = ''
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
    }
    return btoa(binary)
}

async function onFilesSelected(event) {
    const files = Array.from(event.target.files || [])
    event.target.value = ''
    if (!files.length) return
    const current = scheduleForm.value.attachments || []
    if (current.length + files.length > MAX_SCHEDULED_ATTACHMENTS) {
        message.error(`附件数量不能超过 ${MAX_SCHEDULED_ATTACHMENTS} 个`)
        return
    }
    const newItems = []
    for (const file of files) {
        if (file.size === 0) {
            message.error(`附件内容不能为空：${file.name}`)
            return
        }
        const content = arrayBufferToBase64(await file.arrayBuffer())
        newItems.push({
            filename: file.name,
            type: file.type || 'application/octet-stream',
            size: file.size,
            content
        })
    }
    const combined = [...current, ...newItems]
    let encodedTotal = 0
    for (const attachment of combined) {
        if (attachment.id) {
            encodedTotal += encodedSizeForDecodedSize(Number(attachment.size || 0))
        } else {
            encodedTotal += base64MimeSize(String(attachment.content || '').replace(/\s/g, '').length) + MIME_PART_OVERHEAD_BYTES
        }
    }
    const bodyBytes = new TextEncoder().encode(scheduleForm.value.content || '').byteLength
    if (encodedTotal + bodyBytes + HEADER_BUDGET_BYTES > MAX_MESSAGE_BYTES) {
        message.error('附件过大：编码后的邮件总大小超过 25 MiB 上限')
        return
    }
    scheduleForm.value.attachments = combined
}

function removeAttachment(index) {
    const list = [...(scheduleForm.value.attachments || [])]
    list.splice(index, 1)
    scheduleForm.value.attachments = list
}

function formatDate(iso, timezone) {
    if (!iso) return '-'
    try {
        return new Date(iso).toLocaleString('zh-CN', {
            timeZone: timezone || 'Asia/Shanghai',
            hour12: false
        })
    } catch {
        return iso
    }
}

function toLocalInput(iso, timezone) {
    if (!iso) return ''
    try {
        const formatter = new Intl.DateTimeFormat('en-CA', {
            timeZone: timezone || 'Asia/Shanghai',
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
        })
        const parts = {}
        for (const part of formatter.formatToParts(new Date(iso))) {
            if (part.type !== 'literal') parts[part.type] = part.value
        }
        return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`
    } catch {
        return ''
    }
}

function scheduleStatusLabel(row) {
    if (row.enabled) return '启用'
    if (row.last_status === 'failed') return '失败'
    if (row.last_status === 'sent') return '已完成'
    return '停用'
}

function scheduleStatusType(row) {
    if (row.enabled) return 'success'
    if (row.last_status === 'failed') return 'error'
    if (row.last_status === 'sent') return 'info'
    return 'default'
}

function lastStatusLabel(status) {
    const labels = {
        pending: '待发送',
        sending: '发送中',
        sent: '已发送',
        retry: '重试中',
        failed: '失败'
    }
    return labels[status] || status || '-'
}

function scheduleSummary(row) {
    if (row.schedule_type === 'once') {
        return `一次性：${formatDate(row.run_at, row.timezone)}`
    }
    const times = (row.times || []).join(', ')
    const days = (row.weekdays || []).length === 7
        ? '每天'
        : (row.weekdays || []).map((day) => weekdayLabels[day]).join(' ')
    const range = row.start_date
        ? `（${row.start_date}${row.end_date ? ' → ' + row.end_date : ' 起'}）`
        : ''
    return `${days} ${times}${range}`
}

function recipientsSummary(row) {
    const names = (row.group_ids || [])
        .map((id) => groups.value.find((group) => group.id === id)?.name)
        .filter(Boolean)
    const extra = (row.recipients || []).length
    return [...names, extra ? `${extra} 个额外地址` : ''].filter(Boolean).join(' + ') || '-'
}

async function fetchAll() {
    loading.value = true
    try {
        const params = new URLSearchParams()
        const q = filterQ.value.trim()
        if (q) params.set('q', q)
        if (filterType.value) params.set('schedule_type', filterType.value)
        if (filterState.value) params.set('state', filterState.value)
        if (Array.isArray(filterRange.value) && filterRange.value.length === 2) {
            const [start, end] = filterRange.value
            params.set('from', new Date(start).toISOString())
            params.set('to', new Date(end + 86400000 - 1).toISOString())
        }
        const query = params.toString()
        const [scheduleRes, groupRes] = await Promise.all([
            api.fetch(`/admin/scheduled_mails${query ? `?${query}` : ''}`),
            api.fetch('/admin/mail_groups')
        ])
        schedules.value = scheduleRes.results || []
        scheduleTotal.value = Number(scheduleRes.total ?? schedules.value.length)
        groups.value = groupRes.results || []
    } catch (error) {
        message.error(error.message || '加载失败')
    } finally {
        loading.value = false
    }
}

function resetFilters() {
    filterQ.value = ''
    filterType.value = ''
    filterState.value = ''
    filterRange.value = null
    fetchAll()
}

async function cleanupCompleted() {
    try {
        const res = await api.fetch('/admin/scheduled_mails/completed', { method: 'DELETE' })
        message.success(`已清理 ${res.deleted ?? 0} 条已完成任务`)
        await fetchAll()
    } catch (error) {
        message.error(error.message || '清理失败')
    }
}

function openSchedule(row) {
    editingId.value = row ? row.id : null
    if (row) {
        scheduleForm.value = {
            name: row.name || '',
            enabled: !!row.enabled,
            schedule_type: row.schedule_type || 'recurring',
            timezone: row.timezone || 'Asia/Shanghai',
            group_ids: row.group_ids || [],
            recipientsText: (row.recipients || []).join('\n'),
            from_name: row.from_name || 'Agent',
            subject: row.subject || '',
            content: row.content || '',
            is_html: !!row.is_html,
            attachments: (row.attachments || []).map((attachment) => ({ ...attachment })),
            auto_delete_days: Number(row.auto_delete_days || 0),
            run_at_local: row.run_at ? toLocalInput(row.run_at, row.timezone) : '',
            start_date: row.start_date || localToday(),
            end_date: row.end_date || '',
            timesText: (row.times && row.times.length ? row.times : ['08:00']).join(', '),
            weekdays: (row.weekdays && row.weekdays.length) ? row.weekdays : [1, 2, 3, 4, 5, 6, 7]
        }
    } else {
        scheduleForm.value = defaultSchedule()
    }
    showScheduleModal.value = true
}

async function saveSchedule() {
    const form = scheduleForm.value
    const payload = {
        id: editingId.value || undefined,
        name: form.name,
        enabled: !!form.enabled,
        schedule_type: form.schedule_type,
        timezone: form.timezone,
        group_ids: form.group_ids,
        recipients: parseEmails(form.recipientsText),
        from_name: form.from_name,
        subject: form.subject,
        content: form.content,
        is_html: !!form.is_html,
        auto_delete_days: Number(form.auto_delete_days || 0),
        attachments: (form.attachments || []).map((attachment) => attachment.id
            ? { id: attachment.id, filename: attachment.filename, type: attachment.type, size: attachment.size }
            : { filename: attachment.filename, type: attachment.type, content: attachment.content })
    }
    if (form.schedule_type === 'once') {
        payload.run_at_local = form.run_at_local
    } else {
        payload.start_date = form.start_date
        payload.end_date = form.end_date || null
        payload.times = parseTimes(form.timesText)
        payload.weekdays = form.weekdays
    }
    try {
        await api.fetch('/admin/scheduled_mails', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
        message.success('定时邮件已保存')
        showScheduleModal.value = false
        await fetchAll()
    } catch (error) {
        message.error(error.message || '保存失败')
    }
}

async function toggleSchedule(row) {
    try {
        await api.fetch(`/admin/scheduled_mails/${row.id}/toggle`, { method: 'POST' })
        await fetchAll()
    } catch (error) {
        message.error(error.message || '操作失败')
    }
}

async function deleteSchedule(row) {
    try {
        await api.fetch(`/admin/scheduled_mails/${row.id}`, { method: 'DELETE' })
        message.success('已删除')
        await fetchAll()
    } catch (error) {
        message.error(error.message || '删除失败')
    }
}

function openGroup(row) {
    editingGroupId.value = row ? row.id : null
    groupForm.value = {
        name: row?.name || '',
        recipientsText: (row?.recipients || []).join('\n')
    }
    showGroupModal.value = true
}

async function saveGroup() {
    try {
        await api.fetch('/admin/mail_groups', {
            method: 'POST',
            body: JSON.stringify({
                id: editingGroupId.value || undefined,
                name: groupForm.value.name,
                recipients: parseEmails(groupForm.value.recipientsText)
            })
        })
        message.success('分组已保存')
        showGroupModal.value = false
        await fetchAll()
    } catch (error) {
        message.error(error.message || '保存失败')
    }
}

async function deleteGroup(row) {
    try {
        await api.fetch(`/admin/mail_groups/${row.id}`, { method: 'DELETE' })
        message.success('分组已删除')
        await fetchAll()
    } catch (error) {
        message.error(error.message || '删除失败')
    }
}

onMounted(fetchAll)
</script>

<template>
    <n-space vertical :size="20">
        <n-alert type="info" :bordered="false">
            调度由 Durable Object Alarm 驱动，空闲时不消耗 Worker 调用：一次性任务可设置未来任意时刻；周期任务支持起止日期、每周几和多个时间点（例如 08:00, 20:00）。
            所有时间按规则里的时区计算，默认 Asia/Shanghai。收件人可来自分组或额外地址，合计最多 50 个。
            一次性任务发送完成后会保留记录并标记为“已完成”，不再重复发送；所有任务结束后定时触发器会自动销毁。
            已完成任务可以单独删除，也可以按名称/主题/收件人/分组等特征以及覆盖时间段筛选；创建时选择“完成后 30 天自动删除”的任务会在结束 30 天后自动清理规则（发件历史仍保留）。
        </n-alert>

        <n-card title="定时发信">
            <template #header-extra>
                <n-space>
                    <n-button size="small" @click="fetchAll" :loading="loading">刷新</n-button>
                    <n-popconfirm @positive-click="cleanupCompleted">
                        <template #trigger>
                            <n-button size="small" type="warning">清理已完成</n-button>
                        </template>
                        确认删除全部已完成和失败的任务记录？发送历史仍保留在发件箱。
                    </n-popconfirm>
                    <n-button size="small" type="primary" @click="openSchedule()">新建定时邮件</n-button>
                </n-space>
            </template>

            <n-space align="center" :wrap="true" style="margin-bottom: 12px">
                <n-input
                    v-model:value="filterQ"
                    placeholder="搜索名称/主题/正文/收件人/分组/ID"
                    clearable
                    style="width: 290px"
                    @keyup.enter="fetchAll"
                />
                <n-select v-model:value="filterType" :options="typeFilterOptions" placeholder="类型" clearable style="width: 120px" />
                <n-select v-model:value="filterState" :options="stateFilterOptions" placeholder="状态" clearable style="width: 130px" />
                <n-date-picker v-model:value="filterRange" type="daterange" clearable placeholder="覆盖时间段" style="width: 280px" />
                <n-button size="small" type="primary" @click="fetchAll">查询</n-button>
                <n-button size="small" @click="resetFilters">重置</n-button>
                <span style="color: #888; font-size: 12px">共 {{ scheduleTotal }} 条，当前显示 {{ schedules.length }} 条</span>
            </n-space>

            <n-table :bordered="false" :single-line="false" size="small">
                <thead>
                    <tr>
                        <th>名称</th>
                        <th>状态</th>
                        <th>类型</th>
                        <th>收件人</th>
                        <th>时间规则</th>
                        <th>下次发送</th>
                        <th>最近状态</th>
                        <th>自动删除</th>
                        <th style="width: 210px">操作</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="row in schedules" :key="row.id">
                        <td>
                            {{ row.name }}
                            <span v-if="row.attachments?.length" style="color: #666; margin-left: 4px">📎 {{ row.attachments.length }}</span>
                        </td>
                        <td>
                            <n-tag :type="scheduleStatusType(row)" size="small">
                                {{ scheduleStatusLabel(row) }}
                            </n-tag>
                        </td>
                        <td>{{ row.schedule_type === 'once' ? '一次性' : '周期' }}</td>
                        <td>{{ recipientsSummary(row) }}</td>
                        <td>{{ scheduleSummary(row) }}</td>
                        <td>{{ formatDate(row.next_run_at, row.timezone) }}</td>
                        <td>
                            <span>{{ lastStatusLabel(row.last_status) }}</span>
                            <span v-if="row.last_error" style="color: #d03050; margin-left: 6px">{{ row.last_error }}</span>
                        </td>
                        <td>{{ row.auto_delete_days ? `完成后 ${row.auto_delete_days} 天` : '-' }}</td>
                        <td>
                            <n-space>
                                <n-button size="small" @click="openSchedule(row)">编辑</n-button>
                                <n-button v-if="row.enabled || row.last_status === 'pending'" size="small" @click="toggleSchedule(row)">
                                    {{ row.enabled ? '停用' : '启用' }}
                                </n-button>
                                <n-popconfirm @positive-click="deleteSchedule(row)">
                                    <template #trigger>
                                        <n-button size="small" type="error">删除</n-button>
                                    </template>
                                    确认删除这条定时邮件？
                                </n-popconfirm>
                            </n-space>
                        </td>
                    </tr>
                    <tr v-if="!schedules.length">
                        <td colspan="9" style="text-align: center; color: #888">暂无定时邮件</td>
                    </tr>
                </tbody>
            </n-table>
        </n-card>

        <n-card title="收件人分组">
            <template #header-extra>
                <n-button size="small" type="primary" @click="openGroup()">新建分组</n-button>
            </template>
            <n-table :bordered="false" :single-line="false" size="small">
                <thead>
                    <tr>
                        <th>名称</th>
                        <th>收件人数</th>
                        <th>收件人</th>
                        <th style="width: 150px">操作</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="row in groups" :key="row.id">
                        <td>{{ row.name }}</td>
                        <td>{{ (row.recipients || []).length }}</td>
                        <td>{{ (row.recipients || []).join(', ') }}</td>
                        <td>
                            <n-space>
                                <n-button size="small" @click="openGroup(row)">编辑</n-button>
                                <n-popconfirm @positive-click="deleteGroup(row)">
                                    <template #trigger>
                                        <n-button size="small" type="error">删除</n-button>
                                    </template>
                                    确认删除这个分组？引用它的定时邮件会同时移除该分组。
                                </n-popconfirm>
                            </n-space>
                        </td>
                    </tr>
                    <tr v-if="!groups.length">
                        <td colspan="4" style="text-align: center; color: #888">暂无分组</td>
                    </tr>
                </tbody>
            </n-table>
        </n-card>

        <n-modal
            v-model:show="showScheduleModal"
            preset="card"
            style="width: 760px; max-width: 96vw"
            :title="editingId ? '编辑定时邮件' : '新建定时邮件'"
        >
            <n-form label-placement="top">
                <n-form-item label="名称">
                    <n-input v-model:value="scheduleForm.name" placeholder="例如：每日早安" />
                </n-form-item>
                <n-form-item label="启用">
                    <n-switch v-model:value="scheduleForm.enabled" />
                </n-form-item>
                <n-form-item label="完成后自动删除">
                    <div style="width: 100%">
                        <n-select v-model:value="scheduleForm.auto_delete_days" :options="autoDeleteOptions" />
                        <div style="color: #888; font-size: 12px; margin-top: 4px">
                            仅对任务正常结束或最终失败后生效；到期自动清理的是定时规则，发送历史仍保留在发件箱。
                        </div>
                    </div>
                </n-form-item>
                <n-form-item label="调度类型">
                    <n-radio-group v-model:value="scheduleForm.schedule_type">
                        <n-radio-button value="recurring">周期</n-radio-button>
                        <n-radio-button value="once">一次性</n-radio-button>
                    </n-radio-group>
                </n-form-item>
                <n-form-item label="时区">
                    <n-input v-model:value="scheduleForm.timezone" placeholder="Asia/Shanghai" />
                </n-form-item>
                <n-form-item label="收件人分组">
                    <n-select
                        v-model:value="scheduleForm.group_ids"
                        multiple
                        clearable
                        :options="groupOptions"
                        placeholder="可选，多选分组"
                    />
                </n-form-item>
                <n-form-item label="额外收件人（每行或逗号分隔）">
                    <n-input v-model:value="scheduleForm.recipientsText" type="textarea" :rows="2" placeholder="a@example.com&#10;b@example.com" />
                </n-form-item>
                <n-form-item label="发件人显示名">
                    <n-input v-model:value="scheduleForm.from_name" />
                </n-form-item>
                <n-form-item label="主题">
                    <n-input v-model:value="scheduleForm.subject" />
                </n-form-item>
                <n-form-item label="正文">
                    <n-input v-model:value="scheduleForm.content" type="textarea" :rows="6" />
                </n-form-item>
                <n-form-item label="HTML 正文">
                    <n-switch v-model:value="scheduleForm.is_html" />
                </n-form-item>
                <n-form-item label="附件（可多选，最多 32 个）">
                    <div style="width: 100%">
                        <input class="native-input" type="file" multiple @change="onFilesSelected" />
                        <div v-if="scheduleForm.attachments?.length" style="margin-top: 8px">
                            <n-space vertical :size="4">
                                <n-space
                                    v-for="(attachment, index) in scheduleForm.attachments"
                                    :key="attachment.id || `${attachment.filename}-${index}`"
                                    align="center"
                                    :wrap="false"
                                >
                                    <span>{{ attachment.filename }}（{{ formatBytes(attachment.size) }}）</span>
                                    <n-button size="tiny" type="error" @click="removeAttachment(index)">移除</n-button>
                                </n-space>
                            </n-space>
                        </div>
                        <div style="color: #888; font-size: 12px; margin-top: 4px">
                            单封邮件含附件编码后总大小上限 25 MiB；附件保存在 R2，任务删除或自动清理时同步删除。
                        </div>
                    </div>
                </n-form-item>

                <template v-if="scheduleForm.schedule_type === 'once'">
                    <n-form-item label="发送时刻（按上面的时区）">
                        <input class="native-input" type="datetime-local" v-model="scheduleForm.run_at_local" />
                    </n-form-item>
                </template>
                <template v-else>
                    <n-form-item label="开始日期">
                        <input class="native-input" type="date" v-model="scheduleForm.start_date" />
                    </n-form-item>
                    <n-form-item label="结束日期（可留空，表示不设结束）">
                        <input class="native-input" type="date" v-model="scheduleForm.end_date" />
                    </n-form-item>
                    <n-form-item label="每天的时间点（HH:MM，多个用逗号分隔）">
                        <n-input v-model:value="scheduleForm.timesText" placeholder="08:00, 20:00" />
                    </n-form-item>
                    <n-form-item label="星期">
                        <n-checkbox-group v-model:value="scheduleForm.weekdays">
                            <n-space>
                                <n-checkbox v-for="day in weekdays" :key="day" :value="day">
                                    {{ weekdayLabels[day] }}
                                </n-checkbox>
                            </n-space>
                        </n-checkbox-group>
                    </n-form-item>
                </template>
            </n-form>
            <template #footer>
                <n-space justify="end">
                    <n-button @click="showScheduleModal = false">取消</n-button>
                    <n-button type="primary" @click="saveSchedule">保存</n-button>
                </n-space>
            </template>
        </n-modal>

        <n-modal
            v-model:show="showGroupModal"
            preset="card"
            style="width: 600px; max-width: 96vw"
            :title="editingGroupId ? '编辑分组' : '新建分组'"
        >
            <n-form label-placement="top">
                <n-form-item label="分组名称">
                    <n-input v-model:value="groupForm.name" placeholder="例如：家人、同事" />
                </n-form-item>
                <n-form-item label="收件人（每行或逗号分隔，最多 50 个）">
                    <n-input v-model:value="groupForm.recipientsText" type="textarea" :rows="8" placeholder="a@example.com&#10;b@example.com" />
                </n-form-item>
            </n-form>
            <template #footer>
                <n-space justify="end">
                    <n-button @click="showGroupModal = false">取消</n-button>
                    <n-button type="primary" @click="saveGroup">保存</n-button>
                </n-space>
            </template>
        </n-modal>
    </n-space>
</template>

<style scoped>
.native-input {
    width: 100%;
    padding: 8px 10px;
    border: 1px solid #d1d5db;
    border-radius: 3px;
    background: transparent;
    color: inherit;
    font: inherit;
    color-scheme: light dark;
}
</style>
