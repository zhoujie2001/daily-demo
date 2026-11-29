import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { parseRoster, resolveShuffleRoster, secureShuffle, shanghaiDay, nextShanghaiMidnight, dispatchDirection, dispatchScope, RosterValidationError } from '../lib/dispatch/roster.js';
import { buildRosterFormCard, buildRosterProcessingCard, buildRosterCompletedCard, buildRosterRetryCard, buildDispatchResultCard } from '../lib/lark/card-renderer.js';
import { handleDispatchEvent } from '../lib/dispatch/dispatch-service.js';
import { AD_DISPATCH_CHAT_ID, BESS_AD_ADDITIONAL_CHAT_ID } from '../lib/dispatch/ingest.js';
import { createMemoryBatchStore } from '../lib/dispatch/memory-batch-store.js';
import { LarkApiError, LarkClient } from '../lib/lark/client.js';
import { latestDailyAnchor, projectMatches, sheetDateDay } from '../lib/dispatch/sheet-anchor.js';
import { validateDispatchValue } from '../lib/lark/card-actions.js';

const fields = {
  requestId: 'p1_1', requestName: 'P1 需求', businessType: '千川', cardTitle: '派单',
  sheetUrl: 'https://example.feishu.cn/sheets/token123', sheetId: 'sheetA', rowIndex: 8,
  dateFieldId: 'B', dateFieldName: '提需时间', assigneeFieldId: 'D', assigneeFieldName: '负责人',
};

function body({
  form = false, requestId = 'p1_1', businessType = '千川', targetCategory = '', messageId = 'om_original',
  projectFieldId = '', projectFieldName = '', projectValue = '', shuffleRoster,
} = {}) {
  return {
    header: { event_id: `evt_${requestId}` },
    event: {
      token: form ? '' : 'update-token', operator: { open_id: 'ou_1' },
      action: form ? {
        tag: 'button', value: { action: 'bess_roster_submit' },
        form_value: {
          roster_names: '张三、李四；王五',
          ...(shuffleRoster === undefined ? {} : { shuffle_roster: shuffleRoster }),
        },
      } : {
        tag: 'button', value: {
          schema_version: 1, action: 'bess_auto_dispatch', request_id: requestId,
          request_name: 'P1 需求', business_type: businessType, target_category: targetCategory,
          sheet_url: fields.sheetUrl,
          sheet_id: fields.sheetId, row_index: fields.rowIndex,
          date_field_id: fields.dateFieldId, date_field_name: fields.dateFieldName,
          assignee_field_id: fields.assigneeFieldId, assignee_field_name: fields.assigneeFieldName,
          project_field_id: projectFieldId, project_field_name: projectFieldName, project_value: projectValue,
        },
      },
      context: { open_chat_id: 'oc_allowed', open_message_id: messageId },
    },
  };
}

class FakeStore {
  constructor() { this.state = null; this.pending = new Map(); this.assignments = new Map(); this.forward = 0; this.reverse = 0; this.cleanupCalls = 0; this.assignCalls = 0; this.assignmentQueries = 0; this.calibrations = []; }
  async cleanupExpired() { this.cleanupCalls += 1; }
  async getDailyState() {
    return this.state ? { ...this.state, forward_cursor: this.forward, reverse_cursor: this.reverse } : null;
  }
  async initializeRoster({ roster }) {
    if (!this.state) this.state = { roster: [...roster] };
    return this.getDailyState();
  }
  async savePending(row) { this.pending.set(row.form_message_id, { ...row, completed_at: null }); return row; }
  async getPending(id, _now, { includeCompleted = false } = {}) {
    const row = this.pending.get(id) || null;
    return !includeCompleted && row?.completed_at ? null : row;
  }
  async markPendingCompleted(id, at) { const row = this.pending.get(id); row.completed_at = at.toISOString(); return row; }
  async getAssignment(_dayKey, requestId) {
    this.assignmentQueries += 1;
    return this.assignments.get(requestId) || null;
  }
  async calibrateCursor({ dayKey, direction, assignee, roster }) {
    const index = roster.indexOf(assignee);
    if (index < 0) throw new Error('ASSIGNEE_NOT_IN_ROSTER');
    this.calibrations.push({ dayKey, direction, assignee, roster });
    if (direction === 'forward') this.forward = index + 1;
    else this.reverse = roster.length - index;
    return { ...(this.state || {}), forward_cursor: this.forward, reverse_cursor: this.reverse };
  }
  async calibrateAndAssign(args) {
    await this.calibrateCursor(args);
    return this.assign(args);
  }
  async assign({ requestId, direction, roster, context = {} }) {
    this.assignCalls += 1;
    if (this.assignments.has(requestId)) return { ...this.assignments.get(requestId), roster: this.state.roster, replayed: true };
    if (!this.state) this.state = { roster };
    const list = this.state.roster;
    const anchorIndex = list.indexOf(context.anchor_assignee);
    const index = anchorIndex >= 0
      ? (direction === 'forward' ? (anchorIndex + 1) % list.length : (anchorIndex - 1 + list.length) % list.length)
      : (direction === 'forward' ? this.forward % list.length : list.length - 1 - (this.reverse % list.length));
    if (direction === 'forward') this.forward = index + 1;
    else this.reverse = list.length - index;
    const assignment = { assignee: list[index], direction };
    this.assignments.set(requestId, assignment);
    return { ...assignment, roster: list, replayed: false };
  }
}

class FakeClient {
  constructor({ failUpdateOnce = false, failDelay = false, sheetRows = [] } = {}) { this.calls = []; this.failUpdateOnce = failUpdateOnce; this.failDelay = failDelay; this.sheetRows = sheetRows; }
  async replyInteractiveCard(args) {
    this.calls.push({ kind: 'replyCard', ...args });
    return { message_id: args.uuid.startsWith('bess-form') ? 'om_form' : 'om_result' };
  }
  async writeSheetAssignee(args) { this.calls.push({ kind: 'write', ...args }); }
  async readSheetDispatchRows(args) {
    this.calls.push({ kind: 'readRows', ...args });
    if (this.sheetRows.length === 0) return null;
    return typeof args.selectLatest === 'function' ? args.selectLatest(this.sheetRows, 1) : this.sheetRows;
  }
  async getMessage(messageId) { this.calls.push({ kind: 'get', messageId }); return null; }
  async updateMessageCard(messageId, card) {
    this.calls.push({ kind: 'update', messageId, card });
    if (this.failUpdateOnce) { this.failUpdateOnce = false; throw new LarkApiError('LARK_API_TIMEOUT', 'timeout'); }
  }
  async delayUpdateMessageCard(token, card) {
    this.calls.push({ kind: 'delay', token, card });
    if (this.failDelay) throw new LarkApiError('LARK_API_TIMEOUT', 'sensitive upstream detail');
  }
}

const options = (store, client) => ({ store, client, config: { allowedChatIds: 'oc_allowed' }, logger: { info() {} }, now: () => new Date('2026-08-30T01:00:00Z') });

function getStartDispatchButton(card) {
  const btn = card.body.elements
    .find(e => e.tag === 'button' && e.text.content.includes('开始自动派单'));
  return { value: btn.behaviors[0].value };
}

function guardedSingleClient(rows, { guardFailure } = {}) {
  const client = new FakeClient({ sheetRows: rows });
  const requests = [];
  const sheetClient = new LarkClient({
    appId: 'test-app', appSecret: 'test-only', baseUrl: 'https://open.feishu.test',
    fetchImpl: async (url, request) => {
      requests.push({ method: request.method, path: new URL(url).pathname });
      if (guardFailure === 'timeout') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      let payload;
      if (request.method === 'PUT') {
        rows[7][1] = JSON.parse(request.body).valueRange.values[0][0];
        payload = { code: 0 };
      } else {
        payload = { code: 0, data: { valueRange: guardFailure === 'invalid' ? {} : { values: [[rows[7][1]]] } } };
      }
      return { ok: true, status: 200, async text() { return JSON.stringify(payload); } };
    },
  });
  sheetClient.getTenantAccessToken = async () => 'test-token';
  client.writeSheetAssignee = sheetClient.writeSheetAssignee.bind(sheetClient);
  return { client, requests };
}

for (const businessType of ['千川', '本地推']) {
  for (const form of [false, true]) {
    for (const targetAfterCommit of ['人工已填', '李四', 'same', 'empty']) {
      test(`单条写前门禁/${businessType}/${form ? '表单' : '点击'}/${targetAfterCommit}: 真实请求不覆盖人工值`, async () => {
        const store = new FakeStore();
        store.state = { roster: ['张三', '李四', '王五'] };
        const rows = Array.from({ length: 8 }, () => ['', '', '']);
        const { client, requests } = guardedSingleClient(rows);
        if (form) store.pending.set('om_form', {
          original_message_id: 'om_original', completed_at: null,
          request_context: { ...fields, businessType },
        });
        const assign = store.assign.bind(store);
        store.assign = async (args) => {
          const assigned = await assign(args);
          rows[7] = ['2026-08-30', targetAfterCommit === 'same' ? assigned.assignee
            : targetAfterCommit === 'empty' ? '' : targetAfterCommit, businessType];
          return assigned;
        };
        const request = body({ businessType, form, messageId: form ? 'om_form' : 'om_original', shuffleRoster: false });
        let result = await handleDispatchEvent(request, options(store, client));
        let startActionValue;
        if (form) {
          assert.match(result.body.toast.content, /名单已保存/);
          await result.afterResponse();
          startActionValue = getStartDispatchButton(result.updatedCard).value;
          result = await handleDispatchEvent({
            event: {
              operator: { open_id: 'ou_1' },
              action: { tag: 'button', value: startActionValue },
              context: { open_chat_id: 'oc_allowed', open_message_id: 'om_form' },
            },
          }, options(store, client));
        }
        const reserved = store.assignments.get('p1_1').assignee;
        assert.equal(requests.filter(({ method }) => method === 'PUT').length, targetAfterCommit === 'empty' ? 1 : 0);
        assert.equal(store.assignCalls, 1);
        if (['人工已填', '李四'].includes(targetAfterCommit)) {
          assert.equal(result.body.toast.type, 'error');
          assert.equal(result.errorCode, 'SHEET_TARGET_CHANGED');
          assert.match(result.body.toast.content, /已落库.*人工核对|人工核对.*已落库/);
          assert.equal(rows[7][1], targetAfterCommit);
          assert.equal(client.calls.filter(({ kind }) => ['replyCard', 'update', 'delay'].includes(kind)).length, form ? 1 : 0);
          const cursorBeforeRetry = [store.forward, store.reverse];
          const retry = await handleDispatchEvent(form ? {
            event: {
              operator: { open_id: 'ou_1' },
              action: { tag: 'button', value: startActionValue },
              context: { open_chat_id: 'oc_allowed', open_message_id: 'om_form' },
            },
          } : request, options(store, client));
          assert.equal(retry.body.toast.type, 'error');
          assert.equal(retry.errorCode, 'SHEET_ASSIGNMENT_MISMATCH');
          assert.equal(store.assignCalls, 1, '不能重派已落账的请求');
          assert.deepEqual([store.forward, store.reverse], cursorBeforeRetry);
          assert.equal(store.assignments.get('p1_1').assignee, reserved);
          assert.equal(rows[7][1], targetAfterCommit);
        } else {
          assert.equal(result.body.toast.type, 'success');
          assert.equal(rows[7][1], reserved);
          assert.deepEqual(requests.map(({ method }) => method), targetAfterCommit === 'same' ? ['GET'] : ['GET', 'PUT', 'GET']);
          const retry = await handleDispatchEvent(form ? {
            event: {
              operator: { open_id: 'ou_1' },
              action: { tag: 'button', value: startActionValue },
              context: { open_chat_id: 'oc_allowed', open_message_id: 'om_form' },
            },
          } : request, options(store, client));
          assert.equal(retry.body.toast.type, 'success');
          assert.equal(store.assignCalls, 1);
          assert.equal(requests.filter(({ method }) => method === 'PUT').length, targetAfterCommit === 'empty' ? 1 : 0);
        }
      });
    }
  }
  for (const guardFailure of ['timeout', 'invalid']) {
    test(`单条写前门禁/${businessType}/${guardFailure}: 读失败保留账本，不 PUT 不发成功卡`, async () => {
      const store = new FakeStore();
      store.state = { roster: ['张三', '李四', '王五'] };
      const rows = Array.from({ length: 8 }, () => ['', '', '']);
      const { client, requests } = guardedSingleClient(rows, { guardFailure });
      const result = await handleDispatchEvent(body({ businessType }), options(store, client));
      assert.equal(result.body.toast.type, 'error');
      assert.equal(result.errorCode, guardFailure === 'timeout' ? 'LARK_API_TIMEOUT' : 'SHEET_TARGET_READ_INVALID');
      assert.match(result.body.toast.content, /已落库.*核对/);
      assert.equal(store.assignments.size, 1);
      assert.equal(rows[7][1], '');
      assert.deepEqual(requests.map(({ method }) => method), ['GET']);
      assert.equal(client.calls.filter(({ kind }) => ['replyCard', 'update', 'delay'].includes(kind)).length, 0);
    });
  }
}

test('姓名解析支持多种分隔符并拒绝纯数字、工号形态和重复值', () => {
  assert.deepEqual(parseRoster('张三，李四、王五;赵六\nAlice Wu'), ['张三', '李四', '王五', '赵六', 'Alice Wu']);
  assert.throws(() => parseRoster('12345、张三'), RosterValidationError);
  assert.throws(() => parseRoster('A001、张三'), RosterValidationError);
  assert.throws(() => parseRoster('张三、张三'), RosterValidationError);
});

test('打乱选项默认兼容旧卡，支持 checker 布尔值和既定数组协议，并拒绝异常值', () => {
  assert.equal(resolveShuffleRoster({}), true);
  assert.equal(resolveShuffleRoster({ shuffle_roster: true }), true);
  assert.equal(resolveShuffleRoster({ shuffle_roster: false }), false);
  assert.equal(resolveShuffleRoster({ shuffle_roster: ['enabled'] }), true);
  assert.equal(resolveShuffleRoster({ shuffle_roster: [] }), false);
  assert.throws(() => resolveShuffleRoster({ shuffle_roster: 'enabled' }), RosterValidationError);
  assert.throws(() => resolveShuffleRoster({ shuffle_roster: ['unknown'] }), RosterValidationError);
});

test('Fisher–Yates 使用注入的安全随机源且不修改原名单', () => {
  const source = ['甲甲', '乙乙', '丙丙'];
  const values = [0, 1];
  assert.deepEqual(secureShuffle(source, () => values.shift()), ['丙丙', '乙乙', '甲甲']);
  assert.deepEqual(source, ['甲甲', '乙乙', '丙丙']);
});

test('上海日界线和次日零点正确，业务方向符合规则', () => {
  const now = new Date('2026-08-30T15:59:59Z');
  assert.equal(shanghaiDay(now), '2026-08-30');
  assert.equal(nextShanghaiMidnight(now), '2026-08-30T16:00:00.000Z');
  assert.equal(shanghaiDay(new Date('2026-08-30T16:00:00Z')), '2026-08-31');
  for (const type of ['千川', 'qianchuan', 'QIANCHUAN', 'AD', 'ad', '广告']) assert.equal(dispatchDirection(type), 'forward');
  for (const type of ['本地推', '本地', '存量', '其它', 'EHC']) assert.equal(dispatchDirection(type), 'reverse');
  for (const type of ['AD', 'ad', '广告']) assert.equal(dispatchScope(type), 'ad');
  for (const type of ['千川', '本地推', '存量']) assert.equal(dispatchScope(type), 'default');
});

test('首次点击无名单：创建话题 Card 2.0 表单并保存 pending 映射，不提前派单', async () => {
  const store = new FakeStore();
  const client = new FakeClient();
  const result = await handleDispatchEvent(body({
    targetCategory: 'qianchuan', projectFieldId: 'C', projectValue: '千川',
  }), options(store, client));
  assert.equal(result.body.toast.type, 'success');
  assert.equal(store.assignments.size, 0);
  assert.equal(store.calibrations.length, 0);
  assert.equal(client.calls.filter((item) => item.kind === 'readRows').length, 0, '首次点击不得读取锚点表格');
  assert.equal(store.pending.get('om_form').original_message_id, 'om_original');
  const call = client.calls.find((item) => item.kind === 'replyCard');
  assert.equal(call.replyInThread, true);
  assert.equal(call.card.schema, '2.0');
  const form = call.card.body.elements[1];
  assert.equal(form.tag, 'form');
  assert.equal(form.name, 'dispatch_roster_form');
  const [input, shuffle, submit] = form.elements;
  assert.deepEqual({ tag: input.tag, name: input.name, inputType: input.input_type }, {
    tag: 'input', name: 'roster_names', inputType: 'multiline_text',
  });
  assert.ok(input.max_length <= 1000);
  assert.equal(shuffle.tag, 'checker');
  assert.equal(shuffle.name, 'shuffle_roster');
  assert.equal(shuffle.checked, false);
  assert.match(shuffle.text.content, /不勾选则严格按输入顺序轮转/);
  assert.equal(submit.tag, 'button');
  assert.equal(submit.name, 'dispatch_roster_submit');
  assert.equal(submit.form_action_type, 'submit');
  assert.notEqual(input.name, submit.name);
});

test('名单提交过程卡、完成卡和失败重试卡提供明确状态且不会保留无效按钮', () => {
  const processing = buildRosterProcessingCard();
  assert.match(JSON.stringify(processing), /无需重复点击/);
  assert.doesNotMatch(JSON.stringify(processing), /确认保存今日名单/);

  const completed = buildRosterCompletedCard(fields, {
    assignee: '周杰', direction: 'forward', dispatchedAt: '2026-08-30 09:00:00',
  });
  assert.match(JSON.stringify(completed), /完成派单/);
  assert.match(JSON.stringify(completed), /周杰/);

  const retry = buildRosterRetryCard('表格写回失败');
  const form = retry.body.elements.find((element) => element.tag === 'form');
  assert.ok(form);
  const retryShuffle = form.elements.find((element) => element.name === 'shuffle_roster');
  assert.equal(retryShuffle.tag, 'checker');
  assert.equal(retryShuffle.checked, true);
  const retryWithoutShuffle = buildRosterRetryCard('表格写回失败', { shuffleRoster: false });
  const retryWithoutShuffleField = retryWithoutShuffle.body.elements
    .find((element) => element.tag === 'form').elements
    .find((element) => element.name === 'shuffle_roster');
  assert.equal(retryWithoutShuffleField.checked, false);
  assert.equal(form.elements.at(-1).form_action_type, 'submit');
  assert.match(JSON.stringify(retry), /确认并重新保存名单/);
});

test('首次表单提交：按 message_id 找回原请求、保存名单、点击后派单、写表、发结果卡并更新原卡与保存卡', async () => {
  const store = new FakeStore();
  const client = new FakeClient();
  await handleDispatchEvent(body(), options(store, client));
  const result = await handleDispatchEvent(body({ form: true, messageId: 'om_form' }), options(store, client));
  assert.equal(result.body.toast.type, 'success');
  assert.match(result.body.toast.content, /名单已保存/);
  await result.afterResponse();
  assert.equal(store.assignments.size, 0);

  // 开始派单
  const startBtn = getStartDispatchButton(result.updatedCard);
  const startResult = await handleDispatchEvent({
    event: {
      operator: { open_id: 'ou_1' },
      action: { tag: 'button', value: startBtn.value },
      context: { open_chat_id: 'oc_allowed', open_message_id: 'om_form' },
    },
  }, options(store, client));
  await startResult.afterResponse?.();

  assert.equal(store.assignments.size, 1);
  assert.equal(client.calls.filter((item) => item.kind === 'readRows').length, 1);
  assert.equal(client.calls.find((item) => item.kind === 'write').assignee, store.assignments.get('p1_1').assignee);
  const resultCard = client.calls.filter((item) => item.kind === 'replyCard').at(-1).card;
  assert.match(JSON.stringify(resultCard), /正序名单（从上到下）/);
  const updates = client.calls.filter((item) => item.kind === 'update');
  const originalUpdate = updates.find((item) => item.messageId === 'om_original');
  assert.equal(originalUpdate.card.body.elements.at(-1).disabled, true);
  assert.ok(store.pending.get('om_form').completed_at);
});

test('取消打乱后首次初始化严格保留输入顺序', async () => {
  const store = new FakeStore();
  const client = new FakeClient();
  await handleDispatchEvent(body(), options(store, client));

  const result = await handleDispatchEvent(body({ form: true, messageId: 'om_form', shuffleRoster: false }), options(store, client));

  assert.equal(result.body.toast.type, 'success');
  assert.deepEqual(store.state.roster, ['张三', '李四', '王五']);
});

test('已有当天名单不会因迟到的初始化表单重新排序', async () => {
  const store = new FakeStore();
  store.state = { roster: ['王五', '李四', '张三'] };
  store.pending.set('om_form', {
    original_message_id: 'om_original', request_context: fields, completed_at: null,
  });
  const client = new FakeClient();

  const result = await handleDispatchEvent(body({ form: true, messageId: 'om_form', shuffleRoster: false }), options(store, client));

  assert.equal(result.body.toast.type, 'success');
  assert.deepEqual(store.state.roster, ['王五', '李四', '张三']);
});

test('打乱选项异常时拒绝初始化且保留待提交表单', async () => {
  const store = new FakeStore();
  const client = new FakeClient();
  await handleDispatchEvent(body(), options(store, client));

  const result = await handleDispatchEvent(body({ form: true, messageId: 'om_form', shuffleRoster: 'enabled' }), options(store, client));

  assert.equal(result.body.toast.type, 'error');
  assert.equal(result.errorCode, 'INVALID_ROSTER');
  assert.match(result.body.toast.content, /打乱人员顺序/);
  assert.equal(store.state, null);
  assert.equal(store.assignCalls, 0);
  assert.equal(store.pending.get('om_form').completed_at, null);
});

test('外部消息更新失败不回滚已完成派单，pending 标记完成且记录失败操作', async () => {
  const store = new FakeStore();
  const client = new FakeClient();
  const logs = [];
  const logger = { info(line) { logs.push(JSON.parse(line)); } };
  const testOptions = { ...options(store, client), logger };
  await handleDispatchEvent(body(), testOptions);

  const result = await handleDispatchEvent(body({ form: true, messageId: 'om_form' }), testOptions);
  assert.equal(result.body.toast.type, 'success');
  assert.match(result.body.toast.content, /名单已保存/);
  await result.afterResponse?.();

  client.failUpdateOnce = true;
  const startBtn = getStartDispatchButton(result.updatedCard);
  const startResult = await handleDispatchEvent({
    event: {
      operator: { open_id: 'ou_1' },
      action: { tag: 'button', value: startBtn.value },
      context: { open_chat_id: 'oc_allowed', open_message_id: 'om_form' },
    },
  }, testOptions);
  await startResult.afterResponse?.();

  assert.equal(store.assignments.size, 1);
  assert.ok(store.pending.get('om_form').completed_at);
  assert.equal(store.assignCalls, 1);
  const failure = logs.find((entry) => entry.stage === 'ui_update_failed');
  assert.equal(failure.operation, 'update_original_card');
  assert.equal(failure.error_code, 'LARK_API_TIMEOUT');
  const updateIds = client.calls.filter((item) => item.kind === 'update').map((item) => item.messageId);
  assert.ok(updateIds.includes('om_original'));
  assert.ok(updateIds.includes('om_form'));
});

test('后置 daily state 刷新抛错时单条派单仍成功并使用已有名单渲染', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四', '王五'], off_duty: [] };
  store.forward = 1;
  store.reverse = 1;
  const getDailyState = store.getDailyState.bind(store);
  store.getDailyState = async (...args) => {
    if (store.assignCalls > 0) throw Object.assign(new Error('temporary db failure'), { code: 'DISPATCH_DB_TIMEOUT' });
    return getDailyState(...args);
  };
  const client = new FakeClient();
  const logs = [];

  const result = await handleDispatchEvent(body({ requestId: 'refresh_throw_single' }), {
    ...options(store, client),
    logger: { info(line) { logs.push(JSON.parse(line)); } },
  });

  assert.equal(result.body.toast.type, 'success');
  assert.equal(store.assignments.get('refresh_throw_single').assignee, '李四');
  assert.ok(client.calls.some((call) => call.kind === 'write' && call.assignee === '李四'));
  const resultCard = client.calls.find((call) => call.kind === 'replyCard').card;
  const columns = resultCard.body.elements.find((element) => element.tag === 'column_set').columns;
  assert.match(columns[0].elements[0].content, /2\. 李四 \*\*← 当前人员\*\*/);
  assert.match(columns[1].elements[0].content, /1\. 王五 \*\*← 当前人员\*\*/);
  const warning = logs.find((entry) => entry.stage === 'daily_state_refresh_warning');
  assert.equal(warning.severity, 'warn');
  assert.equal(warning.flow, 'single');
  assert.equal(warning.error_code, 'DISPATCH_DB_TIMEOUT');
});

test('同日正序/倒序游标独立，重复 request_id 跨实例语义幂等', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四', '王五'] };
  assert.equal((await store.assign({ requestId: 'a', direction: 'forward' })).assignee, '张三');
  assert.equal((await store.assign({ requestId: 'b', direction: 'reverse' })).assignee, '王五');
  assert.equal((await store.assign({ requestId: 'c', direction: 'forward' })).assignee, '李四');
  const replay = await store.assign({ requestId: 'a', direction: 'reverse' });
  assert.equal(replay.assignee, '张三');
  assert.equal(replay.replayed, true);
});

test('本地首次派单后千川首次仍从正序首位开始', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四', '王五'] };
  assert.equal((await store.assign({ requestId: 'local_first', direction: 'reverse' })).assignee, '王五');
  assert.equal(store.forward, 0);
  assert.equal((await store.assign({ requestId: 'qianchuan_first', direction: 'forward' })).assignee, '张三');
});

test('后续派单从最新有效人工锚点轮转，并跳过空值、非当天和名单外姓名', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四', '王五'] };
  const client = new FakeClient({ sheetRows: [
    ['2026-08-29 23:00:00', '王五'],
    ['2026-08-30', '张三'],
    ['2026-08-30 11:30:00', '名单外人员'],
    ['8.30', '李四'],
    ['08.30', ''],
  ] });
  const result = await handleDispatchEvent(body({ requestId: 'anchor_forward' }), options(store, client));
  assert.equal(result.body.toast.type, 'success');
  assert.equal(store.assignments.get('anchor_forward').assignee, '王五');
  assert.deepEqual(store.calibrations, [{
    dayKey: '2026-08-30', direction: 'forward', assignee: '李四', roster: ['张三', '李四', '王五'],
  }]);
  assert.equal(store.assignmentQueries, 1);
  assert.equal(client.calls.filter((item) => item.kind === 'readRows').length, 1);
});

test('千川锚点忽略当天更新的本地行', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四', '王五'] };
  const client = new FakeClient({ sheetRows: [
    ['2026-08-30', '张三', 'CMS千川'],
    ['2026-08-30', '李四', '本地推'],
  ] });
  await handleDispatchEvent(body({
    requestId: 'project_qianchuan', targetCategory: 'qianchuan', projectFieldId: 'C',
  }), options(store, client));
  assert.equal(store.assignments.get('project_qianchuan').assignee, '李四');
  const read = client.calls.find((item) => item.kind === 'readRows');
  assert.equal(read.projectFieldId, 'C');
});

test('本地推锚点忽略当天更新的千川行', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四', '王五'] };
  const client = new FakeClient({ sheetRows: [
    ['2026-08-30', '张三', '本地直播'],
    ['2026-08-30', '李四', '千川投放'],
  ] });
  await handleDispatchEvent(body({
    requestId: 'project_local', businessType: '本地推', targetCategory: 'local_promo', projectFieldId: 'C',
  }), options(store, client));
  assert.equal(store.assignments.get('project_local').assignee, '王五');
});

test('项目字段支持多选和分隔文本，空负责人及名单外人员仍跳过', () => {
  const rows = [
    ['2026-08-30', '张三', ['千川', '本地']],
    ['2026-08-30', '李四', '千川+本地'],
    ['2026-08-30', '名单外', ['本地']],
    ['2026-08-30', '', '本地'],
  ];
  assert.equal(latestDailyAnchor(rows, {
    targetDay: '2026-08-30', roster: ['张三', '李四'], projectValue: '千川',
  }), '李四');
  assert.equal(latestDailyAnchor(rows, {
    targetDay: '2026-08-30', roster: ['张三', '李四'], projectValue: '本地',
  }), '李四', '名单外负责人应被忽略并继续寻找更旧的有效锚点');
});

test('后续倒序派单选择锚点上一位并循环轮转', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四', '王五'] };
  const client = new FakeClient({ sheetRows: [['2026-08-30 09:00:00', '张三']] });
  await handleDispatchEvent(body({ requestId: 'anchor_reverse', businessType: '本地推' }), options(store, client));
  assert.equal(store.assignments.get('anchor_reverse').assignee, '王五');
  assert.deepEqual(store.calibrations, [{
    dayKey: '2026-08-30', direction: 'reverse', assignee: '张三', roster: ['张三', '李四', '王五'],
  }]);
});

test('无有效锚点时忽略名单外负责人并沿用持久化游标', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四', '王五'] };
  store.forward = 1;
  const client = new FakeClient({ sheetRows: [['2026-08-30', '名单外'], ['2026-08-29', '王五']] });
  const result = await handleDispatchEvent(body({ requestId: 'fallback_cursor' }), options(store, client));
  assert.equal(result.body.toast.type, 'success');
  assert.equal(store.assignments.get('fallback_cursor').assignee, '李四');
  assert.equal(store.forward, 2);
  assert.equal(store.calibrations.length, 0);
  assert.equal(store.assignmentQueries, 1);
});

test('同 request_id 重放返回原负责人且不再次校准或推进游标', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四', '王五'] };
  const client = new FakeClient({ sheetRows: [['2026-08-30', '张三']] });
  await handleDispatchEvent(body({ requestId: 'rpc_replay' }), options(store, client));
  const cursorAfterFirst = store.forward;
  const replay = await handleDispatchEvent(body({ requestId: 'rpc_replay' }), options(store, client));
  assert.match(replay.body.toast.content, /李四/);
  assert.equal(store.forward, cursorAfterFirst);
  assert.equal(store.assignments.size, 1);
  assert.equal(store.assignmentQueries, 2);
  assert.equal(store.calibrations.length, 1);
});

test('锚点日期解析覆盖完整日期、短日期和飞书数值日期', () => {
  const excelDate = (Date.UTC(2026, 7, 30) - Date.UTC(1899, 11, 30)) / 86400000;
  for (const value of ['2026-08-30 12:34:56', '2026-08-30', '8.30', '08.30', excelDate]) {
    assert.equal(sheetDateDay(value, '2026-08-30'), '2026-08-30');
  }
  assert.equal(latestDailyAnchor([
    ['2026-08-30', '张三'], ['08.30', '李四'], ['2026-08-30', '名单外'],
  ], { targetDay: '2026-08-30', roster: ['张三', '李四'] }), '李四');
});

test('旧卡按固定 sheet_id 补齐日期列和负责人列，新字段保持兼容', () => {
  const base = {
    schema_version: 1, action: 'bess_auto_dispatch', request_id: 'legacy_1', request_name: '旧卡',
    business_type: '千川', sheet_url: fields.sheetUrl, row_index: 3,
  };
  const qianchuan = validateDispatchValue({ ...base, sheet_id: 'TQuzLA', target_category: 'qianchuan' });
  assert.deepEqual(
    [
      qianchuan.dateFieldId, qianchuan.dateFieldName,
      qianchuan.assigneeFieldId, qianchuan.assigneeFieldName,
      qianchuan.projectFieldId, qianchuan.projectFieldName, qianchuan.projectValue,
    ],
    ['H', '提需时间', 'J', '执行人', 'C', '项目', '千川'],
  );
  const stock = validateDispatchValue({ ...base, sheet_id: 'p7Wqx4', assignee_field_id: 'F' });
  assert.deepEqual([stock.dateFieldId, stock.dateFieldName, stock.assigneeFieldId], ['D', '创建时间', 'F']);
});

test('后续读表失败时 fail-closed，不调用事务派单和写表', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四'] };
  const client = new FakeClient();
  client.readSheetDispatchRows = async () => { throw new LarkApiError('LARK_API_TIMEOUT', 'timeout'); };
  const result = await handleDispatchEvent(body({ requestId: 'read_failed' }), options(store, client));
  assert.equal(result.errorCode, 'LARK_API_TIMEOUT');
  assert.equal(store.assignCalls, 0);
  assert.equal(client.calls.filter((item) => item.kind === 'write').length, 0);
});

test('表单卡与结果卡包含黄色正序、蓝色倒序 and 完整名单', () => {
  const form = buildRosterFormCard(fields);
  assert.match(JSON.stringify(form), /roster_names/);
  const card = buildDispatchResultCard(fields, { assignee: '李四', direction: 'reverse', roster: ['张三', '李四'], dispatchedAt: 't' });
  const text = JSON.stringify(card);
  assert.match(text, /🟡/);
  assert.match(text, /🔵/);
  assert.doesNotMatch(text, /text_color/, 'Card 2.0 markdown 不应携带不受支持的 text_color 字段');
  assert.match(text, /张三/);
  assert.match(text, /李四/);
});

test('电子表格按列字母写入后 GET 回读：短暂不一致会重试，持续不一致则失败', async () => {
  let readValues = ['张三'];
  const calls = [];
  const fetchImpl = async (url, request) => {
    calls.push({ url: String(url), request });
    if (String(url).includes('tenant_access_token')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }) };
    }
    if (request.method === 'PUT') return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0 }) };
    const value = readValues.length > 1 ? readValues.shift() : readValues[0];
    return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { valueRange: { values: [[value]] } } }) };
  };
  const client = new LarkClient({
    appId: 'id',
    appSecret: 'secret',
    fetchImpl,
    baseUrl: 'https://open.feishu.test',
    sleep: async () => {},
  });

  // First call succeeds.
  await client.writeSheetAssignee({ sheetUrl: fields.sheetUrl, sheetId: 'sheetA', rowIndex: 8, assigneeFieldId: 'D', assignee: '张三' });
  assert.match(calls.find((item) => item.request.method === 'PUT').request.body, /sheetA!D8:D8/);

  // Second call: first read is stale, second read matches after retry.
  readValues = ['李四', '张三'];
  await client.writeSheetAssignee({ sheetUrl: fields.sheetUrl, sheetId: 'sheetA', rowIndex: 8, assigneeFieldId: 'D', assignee: '张三' });

  // Third call: never matches, must fail.
  readValues = ['李四'];
  await assert.rejects(
    () => client.writeSheetAssignee({ sheetUrl: fields.sheetUrl, sheetId: 'sheetA', rowIndex: 8, assigneeFieldId: 'D', assignee: '张三' }),
    (error) => error instanceof LarkApiError && error.code === 'SHEET_READBACK_MISMATCH',
  );
});

test('知识库表格链接先解析为真实 spreadsheet token，再写入并回读', async () => {
  const calls = [];
  const fetchImpl = async (url, request) => {
    calls.push({ url: String(url), request });
    const parsed = new URL(String(url));
    if (parsed.pathname.includes('tenant_access_token')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }) };
    }
    if (parsed.pathname.endsWith('/wiki/v2/spaces/get_node')) {
      assert.equal(parsed.searchParams.get('token'), 'wikiNodeToken');
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { node: { obj_type: 'sheet', obj_token: 'spreadsheetToken' } } }) };
    }
    if (request.method === 'PUT') return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0 }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { valueRange: { values: [[' 张三 ']] } } }) };
  };
  const client = new LarkClient({ appId: 'id', appSecret: 'secret', fetchImpl, baseUrl: 'https://open.feishu.test' });
  await client.writeSheetAssignee({
    sheetUrl: 'https://example.feishu.cn/wiki/wikiNodeToken?sheet=sheetA',
    sheetId: 'sheetA', rowIndex: 8, assigneeFieldId: 'D', assignee: '张三',
  });
  assert.equal(calls.filter((item) => item.url.includes('/wiki/v2/spaces/get_node')).length, 1);
  assert.ok(calls.some((item) => item.url.includes('/spreadsheets/spreadsheetToken/values')));
});

test('知识库链接指向非电子表格时拒绝写入', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('tenant_access_token')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { node: { obj_type: 'docx', obj_token: 'docToken' } } }) };
  };
  const client = new LarkClient({ appId: 'id', appSecret: 'secret', fetchImpl, baseUrl: 'https://open.feishu.test' });
  await assert.rejects(() => client.writeSheetAssignee({
    sheetUrl: 'https://example.feishu.cn/wiki/wikiNodeToken',
    sheetId: 'sheetA', rowIndex: 8, assigneeFieldId: 'D', assignee: '张三',
  }), (error) => error instanceof LarkApiError && error.code === 'WIKI_NODE_NOT_SHEET');
});

test('P1 延迟卡片更新失败会记录脱敏错误码而不是静默吞错', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四'] };
  const client = new FakeClient({ failDelay: true });
  const logs = [];
  const result = await handleDispatchEvent(body({ requestId: 'delay_1' }), {
    ...options(store, client),
    logger: { info(line) { logs.push(JSON.parse(line)); } },
  });
  assert.equal(result.body.toast.type, 'success');
  await result.afterResponse();
  const failure = logs.find((entry) => entry.stage === 'card_update_failed');
  assert.equal(failure.error_code, 'LARK_API_TIMEOUT');
  assert.ok(!JSON.stringify(failure).includes('sensitive upstream detail'));
});

test('已完成表单重提仅返回友好 Toast，不重复写 Sheet、发结果 or 更新卡片', async () => {
  const store = new FakeStore();
  const client = new FakeClient();
  await handleDispatchEvent(body(), options(store, client));
  const result = await handleDispatchEvent(body({ form: true, messageId: 'om_form' }), options(store, client));
  await result.afterResponse();
  const before = {
    assign: store.assignCalls,
    write: client.calls.filter((item) => item.kind === 'write').length,
    reply: client.calls.filter((item) => item.kind === 'replyCard').length,
    update: client.calls.filter((item) => item.kind === 'update').length,
  };

  const replay = await handleDispatchEvent(body({ form: true, messageId: 'om_form' }), options(store, client));
  assert.equal(replay.errorCode, 'FORM_ALREADY_PROCESSED');
  assert.equal(replay.body.toast.type, 'success');
  assert.match(replay.body.toast.content, /已处理/);
  assert.deepEqual({
    assign: store.assignCalls,
    write: client.calls.filter((item) => item.kind === 'write').length,
    reply: client.calls.filter((item) => item.kind === 'replyCard').length,
    update: client.calls.filter((item) => item.kind === 'update').length,
  }, before);
});

test('当前行已有人工负责人时跳过写入且不消耗游标', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四', '王五'] };
  const sheetRows = new Array(8).fill(null).map(() => []);
  sheetRows[7] = ['2026-08-30', '李四'];
  const client = new FakeClient({ sheetRows });
  const result = await handleDispatchEvent(body({ requestId: 'manual_row_filled' }), options(store, client));
  assert.equal(result.body.toast.type, 'success');
  assert.equal(client.calls.filter(c => c.kind === 'write').length, 0, '应该跳过写入');
  assert.equal(store.assignCalls, 0, '不应该推进游标');
  assert.match(result.body.toast.content, /李四/);
});

test('在飞书 API 截断 chunk 尾部空行时依然能通过 startRow 正确匹配 rowIndex', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四', '王五'] };
  const targetRowIndex = 5005;
  const client = new FakeClient();
  client.readSheetDispatchRows = async (args) => {
    client.calls.push({ kind: 'read', ...args });
    const chunk1 = new Array(5000).fill(null).map(() => []);
    const candidate1 = args.selectLatest(chunk1, 1);
    const chunk2 = new Array(10).fill(null).map(() => []);
    chunk2[4] = ['2026-08-30', '王五'];
    const candidate2 = args.selectLatest(chunk2, 5001);
    return candidate2 || candidate1;
  };
  const customBody = body({ requestId: 'truncated_chunk' });
  customBody.event.action.value.row_index = targetRowIndex;
  const result = await handleDispatchEvent(customBody, options(store, client));
  assert.equal(client.calls.filter(c => c.kind === 'write').length, 0, '识别到非空行，应该跳过写入');
  assert.match(result.body.toast.content, /王五/);
});

test('名单表单提交时，若目标行已被人工填写，应保护不覆盖', async () => {
  const store = new FakeStore();
  const client = new FakeClient();
  await handleDispatchEvent(body(), options(store, client));
  client.sheetRows = new Array(8).fill(null).map(() => []);
  client.sheetRows[7] = ['2026-08-30', '王五'];
  const rosterResult = await handleDispatchEvent(body({ form: true, messageId: 'om_form' }), options(store, client));
  assert.match(rosterResult.body.toast.content, /名单已保存/);
  await rosterResult.afterResponse();

  const startBtn = getStartDispatchButton(rosterResult.updatedCard);
  const result = await handleDispatchEvent({
    event: {
      operator: { open_id: 'ou_1' },
      action: { tag: 'button', value: startBtn.value },
      context: { open_chat_id: 'oc_allowed', open_message_id: 'om_form' },
    },
  }, options(store, client));

  assert.equal(result.body.toast.type, 'success');
  assert.match(result.body.toast.content, /王五/);
  assert.equal(client.calls.filter(c => c.kind === 'write').length, 0, '表单提交也不应覆盖人工填写行');
});

test('已有 assignment 与表格人工填写不同时保留双方，拒绝伪报成功', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '李四'] };
  store.assignments.set('p1_1', { assignee: '张三', replayed: false });
  const sheetRows = new Array(8).fill(null).map(() => []);
  sheetRows[7] = ['2026-08-30', '李四'];
  const client = new FakeClient({ sheetRows });
  const result = await handleDispatchEvent(body({ requestId: 'p1_1' }), options(store, client));
  assert.equal(result.body.toast.type, 'error');
  assert.equal(result.errorCode, 'SHEET_ASSIGNMENT_MISMATCH');
  assert.match(result.body.toast.content, /人工核对/);
  assert.equal(client.calls.filter(c => c.kind === 'write').length, 0);
  assert.equal(client.calls.filter(c => ['replyCard', 'update', 'delay'].includes(c.kind)).length, 0);
  assert.equal(store.assignCalls, 0);
  assert.equal(store.assignments.get('p1_1').assignee, '张三');
  assert.equal(sheetRows[7][1], '李四');
});


test('短日期带时间仍可识别为当天', () => {
  assert.equal(sheetDateDay('9.3 13:17', '2026-09-03'), '2026-09-03');
  assert.equal(sheetDateDay(' 9.3 13:17:05 ', '2026-09-03'), '2026-09-03');
});

test('中文处理日期可识别为当天', () => {
  assert.equal(sheetDateDay('9月30日', '2026-09-30'), '2026-09-30');
  assert.equal(sheetDateDay('09月30号 17:02', '2026-09-30'), '2026-09-30');
  assert.equal(sheetDateDay('2026年9月30日 17:02:11', '2026-09-30'), '2026-09-30');
});

test('本地推不同采集段共享同一派单锚点范围', () => {
  assert.equal(projectMatches('本地推-A段', '本地推-C段'), true);
  assert.equal(projectMatches('本地推', '本地推-C段'), true);
  assert.equal(projectMatches('千川-A段', '本地推-C段'), false);
});

test('回归：本地推名单重置后仍以其他采集段的最新表格负责人刷新锚点', async () => {
  const roster = ['周杰', '罗理', '陈丽梅', '林志平', '孙琴', '陈冰清'];
  const store = new FakeStore();
  store.state = { roster };
  store.reverse = 4; // 旧游标会错误地从罗理开始
  const sheetRows = new Array(8).fill(null).map(() => []);
  sheetRows[6] = ['2026-08-30', '孙琴', '本地推-A段'];
  const client = new FakeClient({ sheetRows });
  const request = body({
    requestId: 'local_segment_anchor_refresh',
    businessType: '本地推',
    targetCategory: 'local_promo',
    projectFieldId: 'C',
    projectValue: '本地推-C段',
  });

  const result = await handleDispatchEvent(request, options(store, client));

  assert.equal(result.body.toast.type, 'success');
  assert.equal(store.assignments.get('local_segment_anchor_refresh').assignee, '林志平');
  assert.ok(client.calls.some((call) => call.kind === 'write' && call.assignee === '林志平'));
  assert.ok(!client.calls.some((call) => call.kind === 'write' && call.assignee === '罗理'));
});


test('回归：E 段派单前识别中文日期下人工修正的肖婷，并从罗理开始', async () => {
  const roster = ['孙琴', '黄鲜', '林志平', '陈冰清', '周杰', '陈丽梅', '罗理', '肖婷'];
  const store = new FakeStore();
  store.state = { roster };
  store.reverse = 4; // 旧游标会错误地从陈冰清开始
  const sheetRows = new Array(10).fill(null).map(() => []);
  sheetRows[8] = ['9月30日', '肖婷', ''];
  const client = new FakeClient({ sheetRows });
  const request = body({
    requestId: '797180', businessType: '本地推', targetCategory: 'local_promo',
  });
  Object.assign(request.event.action.value, {
    sheet_id: 'JJqR2d', row_index: 10,
    date_field_id: 'A', assignee_field_id: 'L',
  });

  const result = await handleDispatchEvent(
    request,
    { ...options(store, client), now: () => new Date('2026-09-30T09:00:00Z') },
  );

  assert.equal(result.body.toast.type, 'success');
  assert.equal(store.assignments.get('797180').assignee, '罗理');
  assert.ok(client.calls.some((call) => call.kind === 'write' && call.assignee === '罗理'));
  assert.ok(!client.calls.some((call) => call.kind === 'write' && call.assignee === '陈冰清'));
});


test('回归：728748 人工改为周杰后，729449 从实际上一负责人继续为罗世坤', async () => {
  const store = new FakeStore();
  store.state = { roster: ['周杰', '罗世坤'] };
  const sheetRows = new Array(8).fill(null).map(() => []);
  sheetRows[6] = ['2026-08-30', '周杰', ''];
  const client = new FakeClient({ sheetRows });
  const request = body({
    requestId: '729449', businessType: '本地推', targetCategory: 'local_promo',
    projectFieldId: 'C', projectValue: '本地推',
  });

  const result = await handleDispatchEvent(request, options(store, client));

  assert.equal(result.body.toast.type, 'success');
  assert.equal(store.assignments.get('729449').assignee, '罗世坤');
  assert.ok(client.calls.some((call) => call.kind === 'write' && call.assignee === '罗世坤'));
  assert.ok(!client.calls.some((call) => call.kind === 'write' && call.assignee === '周杰'));
});

test('专用业务表接受项目空值和本地变体，共享千川本地表不接受空值', async () => {
  const dedicatedStore = new FakeStore();
  dedicatedStore.state = { roster: ['周杰', '罗世坤'] };
  const rows = new Array(8).fill(null).map(() => []);
  rows[6] = ['2026-08-30', '周杰', null];
  const dedicatedClient = new FakeClient({ sheetRows: rows });
  const dedicatedRequest = body({
    requestId: 'dedicated_blank', businessType: '本地', targetCategory: 'local_promo',
    projectFieldId: 'C', projectValue: '本地推',
  });
  await handleDispatchEvent(dedicatedRequest, options(dedicatedStore, dedicatedClient));
  assert.equal(dedicatedStore.assignments.get('dedicated_blank').assignee, '罗世坤');

  const sharedStore = new FakeStore();
  sharedStore.state = { roster: ['周杰', '罗世坤'] };
  sharedStore.reverse = 1;
  const sharedClient = new FakeClient({ sheetRows: rows });
  const sharedRequest = body({
    requestId: 'shared_blank', businessType: '本地推', targetCategory: 'local_promo',
    projectFieldId: 'C', projectValue: '本地',
  });
  sharedRequest.event.action.value.sheet_id = 'TQuzLA';
  await handleDispatchEvent(sharedRequest, options(sharedStore, sharedClient));
  assert.equal(sharedStore.assignments.get('shared_blank').assignee, '周杰');

  assert.equal(latestDailyAnchor([
    ['2026-08-30', '周杰', [{ text: '千川' }, { text: '本地推' }]],
  ], {
    targetDay: '2026-08-30', roster: ['周杰', '罗世坤'], projectValue: '本地',
  }), '周杰');
});

test('多块扫描跳过较新块名单外负责人并保留旧块有效锚点', async () => {
  const store = new FakeStore();
  store.state = { roster: ['周杰', '罗世坤'] };
  const client = new FakeClient();
  client.readSheetDispatchRows = async (args) => {
    const oldChunk = new Array(5000).fill(null).map(() => []);
    oldChunk[4999] = ['2026-08-30', '周杰'];
    args.selectLatest(oldChunk, 1);
    const newerChunk = new Array(5).fill(null).map(() => []);
    newerChunk[3] = ['2026-08-30', '已离职人员'];
    return args.selectLatest(newerChunk, 5001);
  };
  const request = body({ requestId: 'newer_invalid_chunk' });
  request.event.action.value.row_index = 5005;

  const result = await handleDispatchEvent(request, options(store, client));

  assert.equal(result.body.toast.type, 'success');
  assert.equal(store.assignments.get('newer_invalid_chunk').assignee, '罗世坤');
  assert.ok(client.calls.some((call) => call.kind === 'write' && call.assignee === '罗世坤'));
});

test('SQL：锚点仅同步当前方向游标、btrim 名单名称且先执行 request_id 重放', () => {
  const sql = readFileSync(new URL('../db/bess-dispatch.sql', import.meta.url), 'utf8');
  const replayAt = sql.indexOf('if found then');
  const anchorAt = sql.indexOf('select item.ordinality - 1');
  assert.ok(replayAt > 0 && replayAt < anchorAt, 'request_id 重放必须在锚点和游标变更前返回');
  assert.match(sql, /where btrim\(item\.value\) = nullif\(btrim\(p_context ->> 'anchor_assignee'\), ''\)/);
  assert.match(sql, /if p_direction = 'forward' then[\s\S]*set forward_cursor = v_index \+ 1,[\s\S]*else[\s\S]*set reverse_cursor = v_count - v_index,/);
  assert.match(sql, /assignee := btrim\(v_state\.roster ->> v_index::integer\)/);
});


test('P1：目标行已有周杰时不写表，仅校准千川正序游标后下一需求分配罗世坤', async () => {
  const store = new FakeStore();
  store.state = { roster: ['张三', '周杰', '罗世坤'] };
  const rows = new Array(9).fill(null).map(() => []);
  rows[7] = ['2026-08-30', '周杰'];
  const client = new FakeClient({ sheetRows: rows });

  const filled = await handleDispatchEvent(body({ requestId: 'manual_zhou' }), options(store, client));
  assert.equal(filled.body.toast.type, 'success');
  assert.equal(client.calls.filter((call) => call.kind === 'write').length, 0);
  assert.deepEqual(store.calibrations[0], {
    dayKey: '2026-08-30', direction: 'forward', assignee: '周杰', roster: ['张三', '周杰', '罗世坤'],
  });
  assert.equal(store.forward, 2);
  assert.equal(store.reverse, 0);

  rows[8] = ['2026-08-30', ''];
  const nextRequest = body({ requestId: 'after_manual_zhou' });
  nextRequest.event.action.value.row_index = 9;
  await handleDispatchEvent(nextRequest, options(store, client));
  assert.equal(store.assignments.get('after_manual_zhou').assignee, '罗世坤');

  const firstLocal = await store.assign({
    requestId: 'first_local_after_qianchuan_anchor', direction: 'reverse', roster: store.state.roster,
  });
  assert.equal(firstLocal.assignee, '罗世坤', '千川锚点不得推进本地倒序游标');
});

test('P1：目标行游标校准失败时 fail-closed，不返回成功且不写表', async () => {
  const store = new FakeStore();
  store.state = { roster: ['周杰', '罗世坤'] };
  store.calibrateCursor = async () => { throw new Error('database unavailable'); };
  const rows = new Array(8).fill(null).map(() => []);
  rows[7] = ['2026-08-30', '周杰'];
  const client = new FakeClient({ sheetRows: rows });

  const result = await handleDispatchEvent(body({ requestId: 'calibration_failed' }), options(store, client));
  assert.equal(result.body.toast.type, 'error');
  assert.equal(client.calls.filter((call) => call.kind === 'write').length, 0);
  assert.equal(store.assignCalls, 0);
});


test('回归：729643 最近负责人赵刘霞不在 roster 时继续沿用更早有效锚点', async () => {
  const store = new FakeStore();
  store.state = { roster: ['周杰', '罗世坤', '杨新雨'] };
  const rows = new Array(9).fill(null).map(() => []);
  rows[5] = ['2026-08-30', '周杰'];
  rows[6] = ['2026-08-30', '赵刘霞'];
  const client = new FakeClient({ sheetRows: rows });
  const request = body({ requestId: '729643' });
  request.event.action.value.row_index = 8;

  const result = await handleDispatchEvent(request, options(store, client));

  assert.equal(result.body.toast.type, 'success');
  assert.equal(store.assignments.get('729643').assignee, '罗世坤');
  assert.ok(client.calls.some((call) => call.kind === 'write' && call.assignee === '罗世坤'));
});

test('目标行名单外负责人不覆盖也不持久化，下一条按上一有效锚点续派', async () => {
  const store = new FakeStore();
  store.state = { roster: ['周杰', '罗世坤', '杨新雨'] };
  const rows = new Array(9).fill(null).map(() => []);
  rows[6] = ['2026-08-30', '周杰'];
  rows[7] = ['2026-08-30', '赵刘霞'];
  const client = new FakeClient({ sheetRows: rows });

  const filledRequest = body({ requestId: '729643' });
  filledRequest.event.action.value.row_index = 8;
  const filled = await handleDispatchEvent(filledRequest, options(store, client));
  assert.match(filled.body.toast.content, /赵刘霞/);
  assert.equal(store.assignCalls, 0);
  assert.equal(store.calibrations.length, 0);
  assert.ok(!store.assignments.has('729643'));
  assert.ok(!client.calls.some((call) => call.kind === 'write' && call.rowIndex === 8));

  const nextRequest = body({ requestId: '729644' });
  nextRequest.event.action.value.row_index = 9;
  await handleDispatchEvent(nextRequest, options(store, client));
  assert.equal(store.assignments.get('729644').assignee, '罗世坤');
});

// --- Roster Save Fix Tests (Merged) ---

class RosterSaveFixFakeClient {
  constructor() {
    this.calls = [];
  }
  async updateMessageCard(id, card) {
    this.calls.push({ kind: 'update', id, card });
    if (this.failUpdate) throw new Error('Update failed');
  }
  async replyInteractiveCard(args) {
    this.calls.push({ kind: 'replyCard', ...args });
    return { message_id: 'om_reply' };
  }
  async getMessage() { return { msg_type: 'interactive', body: { content: '{}' } }; }
  async readSheetDispatchRows(args) { return args.selectLatest([], 1); }
  async readSheetAssignee() { return ''; }
  async initializeRoster(args) { return { roster: args.roster, version: 1 }; }
}

const rosterSaveFixOptions = (store, client) => ({
  store,
  client,
  config: { allowedChatIds: 'oc_allowed', featureEnabled: 'true' },
  logger: {
    info: (msg) => {
      try {
        const fields = JSON.parse(msg);
        client.calls.push({ kind: 'log', ...fields });
      } catch {
        client.calls.push({ kind: 'log_raw', msg });
      }
    }
  },
  now: () => new Date('2026-09-03T01:00:00Z'),
});

const rosterSaveFixValidRequestContext = {
  requestId: 'req_1',
  requestName: '需求1',
  businessType: '千川',
  sheetUrl: 'https://lark.cn/sheet1',
  sheetId: 's1',
  rowIndex: 10,
  dateFieldId: 'H',
  assigneeFieldId: 'J'
};

test('名单保存修复：快路径回调包含卡片', async () => {
  const store = createMemoryBatchStore();
  const client = new RosterSaveFixFakeClient();

  // 模拟待处理表单
  await store.savePending({
    form_message_id: 'om_form', request_id: 'req_1',
    original_message_id: 'om_original', chat_id: 'oc_allowed',
    request_context: rosterSaveFixValidRequestContext, expires_at: '2026-09-04T00:00:00Z'
  });

  const event = {
    header: { event_id: 'evt_1' },
    event: {
      operator: { open_id: 'ou_1' },
      action: {
        form_value: { roster_names: '张三,李四', shuffle_roster: false },
        tag: 'dispatch_roster_form',
      },
      context: { open_chat_id: 'oc_allowed', open_message_id: 'om_form' },
    },
  };

  const result = await handleDispatchEvent(event, rosterSaveFixOptions(store, client));
  assert.equal(result.httpStatus, 200);
  assert.ok(result.body.card, '快路径 body 应包含卡片数据');
  assert.equal(result.body.card.type, 'raw');
  assert.ok(result.body.card.data, '卡片数据不能为空');
});

test('名单保存修复：慢路径 afterResponse 更新表单消息', async () => {
  const store = createMemoryBatchStore();
  const client = new RosterSaveFixFakeClient();

  await store.savePending({
    form_message_id: 'om_form', request_id: 'req_1',
    original_message_id: 'om_original', chat_id: 'oc_allowed',
    request_context: rosterSaveFixValidRequestContext, expires_at: '2026-09-04T00:00:00Z'
  });

  const event = {
    header: { event_id: 'evt_1' },
    event: {
      operator: { open_id: 'ou_1' },
      action: {
        form_value: { roster_names: '张三,李四', shuffle_roster: false },
        tag: 'dispatch_roster_form',
      },
      context: { open_chat_id: 'oc_allowed', open_message_id: 'om_form' },
    },
  };

  const result = await handleDispatchEvent(event, rosterSaveFixOptions(store, client));
  assert.ok(result.afterResponse, '应返回 afterResponse');
  await result.afterResponse();

  const updateCall = client.calls.find(c => c.kind === 'update');
  assert.ok(updateCall, 'afterResponse 应触发卡片更新');
  assert.equal(updateCall.id, 'om_form', '应更新 event.messageId 指向的表单消息');

  const pending = await store.getPending('om_form', new Date('2026-09-03T01:00:00Z'), { includeCompleted: true });
  assert.ok(pending.completed_at, '表单应被标记为已完成');
});

test('名单保存修复：更新失败时仍标记 pending 完成', async () => {
  const store = createMemoryBatchStore();
  const client = new RosterSaveFixFakeClient();
  client.failUpdate = true;

  await store.savePending({
    form_message_id: 'om_form', request_id: 'req_1',
    original_message_id: 'om_original', chat_id: 'oc_allowed',
    request_context: rosterSaveFixValidRequestContext, expires_at: '2026-09-04T00:00:00Z'
  });

  const event = {
    header: { event_id: 'evt_1' },
    event: {
      operator: { open_id: 'ou_1' },
      action: {
        form_value: { roster_names: '张三,李四' },
        tag: 'dispatch_roster_form',
      },
      context: { open_chat_id: 'oc_allowed', open_message_id: 'om_form' },
    },
  };

  const result = await handleDispatchEvent(event, rosterSaveFixOptions(store, client));
  await result.afterResponse();

  const logCall = client.calls.find(c => c.kind === 'log' && c.stage === 'roster_saved_card_update_failed');
  assert.ok(logCall, '更新失败应被记录');

  const pending = await store.getPending('om_form', new Date('2026-09-03T01:00:00Z'), { includeCompleted: true });
  assert.ok(pending.completed_at, '即使更新失败，表单也应被标记为已完成');
});

test('名单保存修复：批量名单保存流程', async () => {
  const store = createMemoryBatchStore();
  const client = new RosterSaveFixFakeClient();

  // 模拟批量表单的 pending 状态
  await store.savePending({
    form_message_id: 'om_batch_form', request_id: 'batch_b1',
    original_message_id: 'om_original', chat_id: 'oc_allowed',
    request_context: { batchId: 'b1', items: [rosterSaveFixValidRequestContext], kind: 'batch' }, expires_at: '2026-09-04T00:00:00Z'
  });

  const event = {
    header: { event_id: 'evt_batch' },
    event: {
      operator: { open_id: 'ou_1' },
      action: {
        form_value: { roster_names: '王五,赵六' },
        tag: 'dispatch_roster_form',
      },
      context: { open_chat_id: 'oc_allowed', open_message_id: 'om_batch_form' },
    },
  };

  const result = await handleDispatchEvent(event, rosterSaveFixOptions(store, client));
  assert.ok(result.body.card, '批量快路径 body 应包含卡片');

  await result.afterResponse();
  const updateCall = client.calls.find(c => c.kind === 'update' && c.id === 'om_batch_form');
  assert.ok(updateCall, '批量慢路径应更新表单卡片');
});

test('单条派单成功在白名单群的话题结果卡 @所有人', async () => {
  const previous = process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS;
  process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS = 'oc_allowed';
  try {
    const store = new FakeStore();
    store.state = { roster: ['张三', '李四', '王五'] };
    const client = new FakeClient();
    const result = await handleDispatchEvent(body({ shuffleRoster: false }), options(store, client));
    assert.equal(result.body.toast.type, 'success');
    const reply = client.calls.find(
      (call) => call.kind === 'replyCard' && String(call.uuid || '').startsWith('bess-result'),
    );
    assert.ok(reply, '成功后必须发送话题结果卡');
    assert.equal(reply.replyInThread, true);
    assert.match(JSON.stringify(reply.card), /<at id=all><\/at>/);
  } finally {
    if (previous === undefined) delete process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS;
    else process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS = previous;
  }
});

test('未配置白名单时单条结果卡保持无 @所有人 的历史行为', async () => {
  const previous = process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS;
  delete process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS;
  try {
    const store = new FakeStore();
    store.state = { roster: ['张三', '李四', '王五'] };
    const client = new FakeClient();
    const result = await handleDispatchEvent(body({ shuffleRoster: false }), options(store, client));
    assert.equal(result.body.toast.type, 'success');
    assert.doesNotMatch(JSON.stringify(client.calls), /<at id=all><\/at>/);
  } finally {
    if (previous !== undefined) process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS = previous;
  }
});

test('单条结果卡因 @所有人 被拒时，降级补发不带 @ 的结果卡且派单仍成功', async () => {
  const previous = process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS;
  process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS = 'oc_allowed';
  try {
    const store = new FakeStore();
    store.state = { roster: ['张三', '李四', '王五'] };
    const client = new FakeClient();
    let rejected = false;
    const originalReply = client.replyInteractiveCard.bind(client);
    client.replyInteractiveCard = async (args) => {
      if (!rejected && JSON.stringify(args.card).includes('<at id=all>')) {
        rejected = true;
        client.calls.push({ kind: 'replyCard', ...args });
        throw new LarkApiError('AT_ALL_NOT_ALLOWED', 'not allow to at all user');
      }
      return originalReply(args);
    };
    const result = await handleDispatchEvent(body({ shuffleRoster: false }), options(store, client));
    assert.equal(result.body.toast.type, 'success');
    const replies = client.calls.filter((call) => call.kind === 'replyCard');
    assert.equal(replies.length, 2);
    assert.match(JSON.stringify(replies[0].card), /<at id=all><\/at>/);
    assert.doesNotMatch(JSON.stringify(replies[1].card), /<at id=all><\/at>/);
  } finally {
    if (previous === undefined) delete process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS;
    else process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS = previous;
  }
});

// AD 成功派单不 @所有人：业务已明确取消该行为，白名单命中 AD 群也必须强制关闭。
function adSingleBody({ chatId = AD_DISPATCH_CHAT_ID, requestId = 'ad_atall_1', messageId = 'om_ad_original' } = {}) {
  const request = body({ requestId, businessType: 'AD', targetCategory: 'ad', messageId });
  Object.assign(request.event.action.value, {
    sheet_id: 'adReviewSheet',
    date_field_id: 'J', date_field_name: '日期',
    assignee_field_id: 'B', assignee_field_name: '姓名',
    project_field_id: undefined, project_value: undefined,
  });
  request.event.context.open_chat_id = chatId;
  return request;
}

const adAtAllOptions = (store, client, chatId) => ({
  store, client,
  config: { allowedChatIds: `${chatId},oc_allowed` },
  logger: { info() {} },
  now: () => new Date('2026-08-30T01:00:00Z'),
});

for (const adChatId of [AD_DISPATCH_CHAT_ID, BESS_AD_ADDITIONAL_CHAT_ID]) {
  test(`AD 单条派单成功强制不 @所有人（白名单命中的 AD 群 ${adChatId}）`, async () => {
    const previous = process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS;
    process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS = adChatId;
    try {
      const store = new FakeStore();
      store.state = { roster: ['张三', '李四', '王五'] };
      const client = new FakeClient();
      const result = await handleDispatchEvent(
        adSingleBody({ chatId: adChatId }), adAtAllOptions(store, client, adChatId),
      );

      assert.equal(result.body.toast.type, 'success');
      const reply = client.calls.find(
        (call) => call.kind === 'replyCard' && String(call.uuid || '').startsWith('bess-result'),
      );
      assert.ok(reply, 'AD 成功后仍必须发送话题结果卡（仅去掉 @所有人）');
      assert.equal(reply.replyInThread, true);
      assert.doesNotMatch(JSON.stringify(reply.card), /<at id=all><\/at>/);
      assert.match(JSON.stringify(reply.card), /已派单/);
      assert.doesNotMatch(JSON.stringify(client.calls), /<at id=all><\/at>/);
    } finally {
      if (previous === undefined) delete process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS;
      else process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS = previous;
    }
  });
}

test('AD 卡在共用群按 profile/业态识别也不 @所有人，同群千川仍保留 @所有人', async () => {
  const previous = process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS;
  process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS = 'oc_allowed';
  try {
    const adStore = new FakeStore();
    adStore.state = { roster: ['张三', '李四', '王五'] };
    const adClient = new FakeClient();
    const adResult = await handleDispatchEvent(
      adSingleBody({ chatId: 'oc_allowed', requestId: 'ad_atall_shared' }), options(adStore, adClient),
    );
    assert.equal(adResult.body.toast.type, 'success');
    const adReply = adClient.calls.find(
      (call) => call.kind === 'replyCard' && String(call.uuid || '').startsWith('bess-result'),
    );
    assert.ok(adReply, 'AD 成功后仍需发送话题结果卡');
    assert.doesNotMatch(JSON.stringify(adReply.card), /<at id=all><\/at>/);

    // 对照组：同一群、同一白名单下的千川派单必须继续 @所有人。
    const qcStore = new FakeStore();
    qcStore.state = { roster: ['张三', '李四', '王五'] };
    const qcClient = new FakeClient();
    const qcResult = await handleDispatchEvent(
      body({ shuffleRoster: false }), options(qcStore, qcClient),
    );
    assert.equal(qcResult.body.toast.type, 'success');
    const qcReply = qcClient.calls.find(
      (call) => call.kind === 'replyCard' && String(call.uuid || '').startsWith('bess-result'),
    );
    assert.match(JSON.stringify(qcReply.card), /<at id=all><\/at>/);
  } finally {
    if (previous === undefined) delete process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS;
    else process.env.BESS_AT_ALL_SUCCESS_CHAT_IDS = previous;
  }
});
