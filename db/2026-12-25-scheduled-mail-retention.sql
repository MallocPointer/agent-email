ALTER TABLE scheduled_mails ADD COLUMN auto_delete_days INTEGER NOT NULL DEFAULT 0;
ALTER TABLE scheduled_mails ADD COLUMN completed_at TEXT;

UPDATE scheduled_mails
SET completed_at = replace(updated_at, ' ', 'T') || '.000Z'
WHERE enabled = 0
  AND next_run_at IS NULL
  AND completed_at IS NULL
  AND last_status IN ('sent', 'failed')
  AND updated_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_scheduled_mails_retention ON scheduled_mails(auto_delete_days, completed_at);
