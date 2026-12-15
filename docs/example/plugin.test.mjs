import assert from 'node:assert/strict';
import test from 'node:test';
import plugin from './sample-issues/index.js';

test('목록에서 고른 이슈로 작업 제목을 바꾸고 같은 제목을 반환한다', async () => {
  const [item] = await plugin.sources.open.items({ params: {} }, {});
  assert.equal(item.id, 'DEMO-42');

  const changes = [];
  const ctx = {
    async updateTask(patch) {
      changes.push(patch);
    },
  };
  const result = await plugin.nodes['set-title'].execute({ input: item.data }, ctx);

  const expected = { title: '[DEMO-42] 검색 결과 누락' };
  assert.deepEqual(changes, [expected]);
  assert.deepEqual(result, expected);
});
