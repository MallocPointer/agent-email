import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  formatQuotaDateTime,
  getDailyCountKey,
  getMonthlyCountKey,
  getNextDailyReset,
  getNextMonthlyReset,
} from '../../../worker/src/utils/send_mail_limit_time.ts';

const PREFIX = 'send_mail_limit_count:';

test('daily key follows the UTC+8 calendar day', () => {
  assert.equal(
    getDailyCountKey(PREFIX, new Date('2026-12-14T15:59:59Z')),
    `${PREFIX}daily:2026-12-14`,
  );
  assert.equal(
    getDailyCountKey(PREFIX, new Date('2026-12-14T16:00:00Z')),
    `${PREFIX}daily:2026-12-15`,
  );
});

test('daily counter resets at 24:00 UTC+8', () => {
  const reset = getNextDailyReset(new Date('2026-12-14T15:59:59Z'));
  assert.equal(reset.toISOString(), '2026-12-14T16:00:00.000Z');
  assert.equal(formatQuotaDateTime(reset), '2026-12-15T00:00:00+08:00');
});

test('monthly key follows the UTC+8 calendar month', () => {
  assert.equal(
    getMonthlyCountKey(PREFIX, new Date('2026-12-31T15:59:59Z')),
    `${PREFIX}monthly:2026-12`,
  );
  assert.equal(
    getMonthlyCountKey(PREFIX, new Date('2026-12-31T16:00:00Z')),
    `${PREFIX}monthly:2027-01`,
  );
});

test('monthly counter resets at 00:00 UTC+8 on the first day', () => {
  const reset = getNextMonthlyReset(new Date('2026-12-15T00:00:00Z'));
  assert.equal(reset.toISOString(), '2026-12-31T16:00:00.000Z');
  assert.equal(formatQuotaDateTime(reset), '2027-01-01T00:00:00+08:00');
});

test('UTC+8 midnight already belongs to the next day', () => {
  assert.equal(
    getDailyCountKey(PREFIX, new Date('2026-12-14T16:00:00Z')),
    `${PREFIX}daily:2026-12-15`,
  );
  assert.equal(
    formatQuotaDateTime(getNextDailyReset(new Date('2026-12-14T16:00:00Z'))),
    '2026-12-16T00:00:00+08:00',
  );
});
