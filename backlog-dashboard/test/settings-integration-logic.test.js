'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { describeIntegrationState } = require('../public/settings-integration-logic.js');

test('BT-495: URLとトークンが両方あれば設定済み', () => {
  assert.deepEqual(describeIntegrationState({ url: 'https://github.com/o/r', hasToken: true }), { state: 'configured', label: '設定済み' });
});

test('BT-495: 片方だけなら一部のみ', () => {
  assert.equal(describeIntegrationState({ url: 'https://x', hasToken: false }).state, 'partial');
  assert.equal(describeIntegrationState({ url: '', hasToken: true }).state, 'partial');
});

test('BT-495: 空白だけのURLは未入力扱いで、何も無ければ未設定', () => {
  assert.equal(describeIntegrationState({ url: '   ', hasToken: false }).state, 'none');
  assert.equal(describeIntegrationState({}).state, 'none');
  assert.equal(describeIntegrationState({ url: null, hasToken: false }).state, 'none');
});

test('BT-495: 連携の対象外ワークスペースは対象外', () => {
  assert.deepEqual(describeIntegrationState({ available: false, url: 'https://x', hasToken: true }), { state: 'unavailable', label: '対象外' });
});
