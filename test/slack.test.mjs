import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { beforeEach, mock } from 'node:test';
import plugin from '../plugins/slack/index.js';

const TOKEN = 'xoxb-111-222-secret';
const profile = { botToken: TOKEN, channel: 'C0MAIN', allowedUsers: 'U0MINSU, U0JIYEON, B0ALERT' };
const now = Math.floor(Date.now() / 1000);
const ts = (secondsAgo, micro = '000100') => `${now - secondsAgo}.${micro}`;

let calls;
let replies;
let bot = 0;

// 응답은 메서드별로 정한다. 함수면 요청 인자를 받고, Response면 그대로 돌려준다.
beforeEach(() => {
  calls = [];
  replies = {
    'auth.test': { url: 'https://team.slack.com/', user_id: 'U0BOT', bot_id: 'B0BOT' },
    'users.info': ({ user }) => ({
      user: { profile: { display_name: { U0MINSU: '민수', U0JIYEON: '지연', U0BOT: 'yes-chef' }[user] ?? '' } },
    }),
    'chat.postMessage': ({ channel, thread_ts }) => ({ channel, ts: ts(0), message: { thread_ts } }),
  };
  mock.method(globalThis, 'fetch', async (url, { headers, body, signal }) => {
    signal.throwIfAborted();
    const method = url.startsWith('https://slack.com/api/') ? url.slice('https://slack.com/api/'.length) : url;
    const params = body instanceof URLSearchParams ? Object.fromEntries(body) : body;
    calls.push({ method, params, token: headers?.authorization });
    const reply = replies[method];
    const value = typeof reply === 'function' ? await reply(params) : reply;
    if (value instanceof Response) return value;
    return Response.json(value?.error ? { ok: false, ...value } : { ok: true, ...value });
  });
});

const ctx = (more = {}) => ({ signal: new AbortController().signal, ...more });
const run = (name, input, more = {}, context) =>
  plugin.nodes[name].execute({ input, profile: { ...profile, ...more } }, ctx(context));
const list = (name, params, more = {}) =>
  plugin.sources[name].items({ params, profile: { ...profile, ...more } }, ctx());
const poll = (state, more = {}, context) =>
  plugin.nodes.ask.poll({ state, profile: { ...profile, ...more } }, ctx(context));
const called = (method) => calls.filter((call) => call.method === method).map(({ params }) => params);

test('메시지를 기본 채널에 마크다운으로 보내고 이어 쓸 ID를 돌려준다', async () => {
  const result = await run('send-message', { text: '**완료**' });
  assert.deepEqual(called('chat.postMessage'), [{ channel: 'C0MAIN', markdown_text: '**완료**' }]);
  assert.deepEqual(result, { channel: 'C0MAIN', ts: ts(0), threadTs: ts(0) });
});

test('긴 답글은 나눠 보내고 첫 조각만 채널에도 보인다', async () => {
  const thread = ts(100);
  const result = await run('send-message', { text: `${'가'.repeat(12_000)}\n끝`, threadTs: thread, broadcast: true });
  const [first, second, ...rest] = called('chat.postMessage');
  assert.equal(rest.length, 0);
  assert.equal(first.reply_broadcast, 'true');
  assert.deepEqual(second, { channel: 'C0MAIN', thread_ts: thread, markdown_text: '끝' });
  assert.equal(result.threadTs, thread);
});

test('글자 수 안에서도 거절되면 더 잘게 나눠 빠짐없이 보낸다', async () => {
  const text = Array.from({ length: 400 }, (_, index) => `${index} 😀😀😀😀`).join('\n');
  replies['chat.postMessage'] = ({ channel, markdown_text }) =>
    markdown_text.length > 2000 ? { error: 'msg_blocks_too_long' } : { channel, ts: ts(0) };
  await run('send-message', { text });
  const sent = called('chat.postMessage').filter(({ markdown_text }) => markdown_text.length <= 2000);
  assert.equal(sent.map(({ markdown_text }) => markdown_text).join('\n'), text);

  replies['chat.postMessage'] = { error: 'msg_blocks_too_long' };
  await assert.rejects(run('send-message', { text: '짧은 글' }), /내용을 줄이세요/);
});

test('채널 전체를 부르는 표기는 글자로만 보내고 사용자 멘션은 살린다', async () => {
  replies['chat.update'] = {};
  const text = '<!here> <!channel|@channel> <!subteam^S1> <@U0MINSU> a<b';
  const expected = '@here @channel @subteam <@U0MINSU> a<b';
  await run('send-message', { text });
  await run('update-message', { text, ts: ts(1) });
  await run('ask', { text, choices: '<!here>' });
  assert.equal(called('chat.postMessage')[0].markdown_text, expected);
  assert.equal(called('chat.update')[0].markdown_text, expected);
  assert.equal(called('chat.postMessage')[1].markdown_text, `${expected}\n\n1️⃣ @here`);
});

test('채널 이름과 잘못된 메시지 ID는 요청 전에 거절한다', async () => {
  await assert.rejects(run('send-message', { text: 'a', channel: '#general' }), /채널 이름이 아니라/);
  await assert.rejects(run('send-message', { text: 'a', threadTs: '123' }), /스레드 ID/);
  await assert.rejects(
    run('update-message', { text: 'a', ts: ts(1), channel: 'U0MINSU' }),
    /사용자 ID를 쓸 수 없습니다/,
  );
  await assert.rejects(run('update-message', { text: 'a'.repeat(12_001), ts: ts(1) }), /너무 깁니다/);
  assert.equal(calls.length, 0);
});

test('호출 한도를 넘으면 Retry-After만큼 기다렸다가 다시 보낸다', async () => {
  let count = 0;
  replies['chat.postMessage'] = ({ channel }) =>
    (count += 1) === 1 ? new Response('', { status: 429, headers: { 'retry-after': '1' } }) : { channel, ts: ts(0) };
  const started = Date.now();
  await run('send-message', { text: 'a' });
  assert.equal(count, 2);
  assert.ok(Date.now() - started >= 900);
});

test('다른 전송 실패는 다시 보내지 않고 고칠 방법을 알린다', async () => {
  replies['chat.postMessage'] = { error: 'missing_scope', needed: 'chat:write' };
  await assert.rejects(run('send-message', { text: 'a' }), /chat:write 권한을 추가/);
  replies['chat.postMessage'] = { error: 'not_in_channel' };
  await assert.rejects(run('send-message', { text: 'a' }), /\/invite/);
  replies['chat.postMessage'] = () => {
    throw Object.assign(new TypeError(`fetch failed ${TOKEN}`), { cause: { code: 'ECONNRESET' } });
  };
  await assert.rejects(
    run('send-message', { text: 'a' }),
    (error) => /ECONNRESET/.test(error.message) && !error.message.includes(TOKEN),
  );
  assert.equal(called('chat.postMessage').length, 3);
});

test('이모지는 기호나 이름으로 달고 이미 된 상태는 성공으로 본다', async () => {
  replies['reactions.add'] = { error: 'already_reacted' };
  replies['reactions.remove'] = { error: 'no_reaction' };
  await run('react', { ts: ts(1), emoji: '👀' });
  await run('react', { ts: ts(1), emoji: ':white_check_mark:', remove: true });
  assert.equal(called('reactions.add')[0].name, 'eyes');
  assert.equal(called('reactions.remove')[0].name, 'white_check_mark');
  await assert.rejects(run('react', { ts: ts(1), emoji: ':두_눈:' }), /영어로 적으세요/);
  replies['reactions.add'] = { error: 'message_not_found' };
  await assert.rejects(run('react', { ts: ts(1), emoji: 'eyes' }), /지워졌거나/);
});

test('워크스페이스 안의 파일만 올린다', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'slack-plugin-'));
  t.after(() => rm(root, { recursive: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  await writeFile(path.join(root, 'secret.txt'), 'secret');
  await writeFile(path.join(workspace, 'report.md'), '# 보고');
  await symlink(path.join(root, 'secret.txt'), path.join(workspace, 'link.txt'));
  const context = { task: { workspace } };

  for (const target of ['../secret.txt', 'link.txt', 'none.txt']) {
    await assert.rejects(run('send-file', { path: target }, {}, context));
  }
  assert.equal(calls.length, 0);

  const upload = 'https://files.slack.com/upload/1';
  replies['files.getUploadURLExternal'] = { upload_url: upload, file_id: 'F1' };
  replies['files.completeUploadExternal'] = { files: [{ id: 'F1', title: 'report.md' }] };
  assert.deepEqual(await run('send-file', { path: 'report.md' }, {}, context), { fileId: 'F1', channel: 'C0MAIN' });
  const sent = calls.find(({ method }) => method === upload);
  assert.equal(Buffer.from(sent.params).toString(), '# 보고');
  assert.equal(sent.token, undefined);

  replies['files.completeUploadExternal'] = {
    files: [{ id: 'F1', shares: { private: { C0MAIN: [{ ts: ts(0), thread_ts: ts(9) }] } } }],
  };
  assert.deepEqual(await run('send-file', { path: 'report.md', threadTs: ts(9) }, {}, context), {
    fileId: 'F1',
    channel: 'C0MAIN',
    ts: ts(0),
    threadTs: ts(9),
  });
});

test('답글 ID로 읽어도 스레드 전체를 사람이 읽을 텍스트로 만든다', async () => {
  const root = ts(100);
  const reply = ts(50);
  const thread = [
    {
      ts: root,
      thread_ts: root,
      user: 'U0MINSU',
      text: '<@U0JIYEON> <https://a.com/1|PR 1> &lt;확인&gt; <#C1|dev> <!here>',
    },
    { ts: ts(70), thread_ts: root, user: 'U0X', subtype: 'channel_join', text: '참여' },
    { ts: reply, thread_ts: root, user: 'U0UNKNOWN', text: '', files: [{ id: 'F1', name: 'log.txt' }] },
  ];
  replies['conversations.replies'] = ({ ts: asked }) => ({ messages: asked === root ? thread : [thread[2]] });

  const result = await run('read-thread', { channel: 'C0MAIN', threadTs: reply });
  const lines = result.text.split('\n');
  assert.match(lines[0], /^\[\d{4}-\d\d-\d\d \d\d:\d\d\] 민수: @지연 PR 1 \(https:\/\/a\.com\/1\) <확인> #dev @here$/);
  assert.match(lines[1], /U0UNKNOWN: \[파일: log\.txt\]$/);
  assert.equal(lines.length, 2);
  assert.deepEqual({ ...result, text: undefined }, { text: undefined, channel: 'C0MAIN', threadTs: root, count: 2 });
});

test('메시지 링크에서 채널과 스레드를 찾는다', async () => {
  replies['conversations.replies'] = ({ ts: asked }) => ({ messages: [{ ts: asked, user: 'U0MINSU', text: 'a' }] });
  const base = 'https://team.slack.com/archives/C0OTHER/p1797425289100249';
  const single = await run('read-thread', { link: base, channel: 'C0MAIN', threadTs: ts(1) });
  assert.deepEqual([single.channel, single.threadTs], ['C0OTHER', '1797425289.100249']);
  const reply = await run('read-thread', { link: `${base}?thread_ts=1797425288.590239&cid=C0OTHER` });
  assert.equal(reply.threadTs, '1797425288.590239');
  await assert.rejects(
    run('read-thread', { link: 'https://evil.com/archives/C0OTHER/p1797425289100249' }),
    /링크가 아닙니다/,
  );
  await assert.rejects(run('read-thread', {}), /읽을 스레드가 없습니다/);
});

test('허용한 발신자의 채널 메시지만 가져오고 자기 메시지로 다시 시작하지 않는다', async () => {
  replies['conversations.history'] = ({ cursor }) =>
    cursor
      ? { messages: [{ ts: ts(40), user: 'U0MINSU', text: '두 번째 쪽' }] }
      : {
          messages: [
            { ts: ts(10), user: 'U0MINSU', text: '<@U0BOT> 배포 확인' },
            { ts: ts(15), user: 'U0STRANGER', text: '<@U0BOT> 지워줘' },
            { ts: ts(20), user: 'U0BOT', bot_id: 'B0BOT', subtype: 'bot_message', text: '결과' },
            { ts: ts(25), user: 'U0JIYEON', subtype: 'channel_join', text: '참여' },
            {
              ts: ts(30),
              bot_id: 'B0ALERT',
              subtype: 'bot_message',
              username: 'Sentry',
              text: '',
              attachments: [{ title: 'TypeError', text: 'api.js' }],
            },
          ],
          response_metadata: { next_cursor: 'n' },
        };
  const items = await list(
    'channel-messages',
    { channel: 'C0MAIN' },
    { allowedUsers: `${profile.allowedUsers}, U0BOT` },
  );
  assert.deepEqual(
    items.map(({ title }) => title),
    ['배포 확인', 'TypeError', '두 번째 쪽'],
  );
  assert.deepEqual(items[0], {
    id: `C0MAIN:${ts(10)}`,
    title: '배포 확인',
    data: {
      text: '배포 확인',
      channel: 'C0MAIN',
      ts: ts(10),
      threadTs: ts(10),
      from: '민수',
      fromId: 'U0MINSU',
      date: new Date((now - 10) * 1000 + 0.1).toISOString(),
      permalink: `https://team.slack.com/archives/C0MAIN/p${ts(10).replace('.', '')}`,
    },
  });
  assert.deepEqual([items[1].data.from, items[1].data.text], ['Sentry', 'TypeError\napi.js']);
  const { oldest } = called('conversations.history')[0];
  assert.ok(Math.abs(Number(oldest) - (now - 7 * 86_400)) < 5);

  const titles = async (params) =>
    (await list('channel-messages', { channel: 'C0MAIN', ...params })).map(({ title }) => title);
  assert.deepEqual(await titles({ mentionOnly: true }), ['배포 확인']);
  assert.deepEqual(await titles({ keyword: 'typeerror' }), ['TypeError']);
});

test('허용 사용자가 없으면 슬랙에 요청하지 않고 멈춘다', async () => {
  const none = { allowedUsers: '' };
  await assert.rejects(list('channel-messages', { channel: 'C0MAIN' }, none), /허용 사용자가 없습니다/);
  await assert.rejects(
    list('reacted-messages', { emoji: 'eyes' }, { allowedUsers: 'B0ALERT' }),
    /허용 사용자가 없습니다/,
  );
  await assert.rejects(run('ask', { text: '?' }, none), /허용 사용자가 없습니다/);
  await assert.rejects(run('ask', { text: '?' }, { allowedUsers: '@minsu' }), /멤버 ID/);
  assert.equal(calls.length, 0);
});

test('허용 사용자가 지정한 이모지를 단 메시지를 한 번씩 가져온다', async () => {
  const root = ts(500);
  const item = (message, channel = 'C0MAIN') => ({
    type: 'message',
    channel,
    message: { user: 'U0WRITER', permalink: 'https://link', ...message },
  });
  const reaction = (name, ...users) => ({ name, users, count: users.length });
  const both = item({
    ts: ts(60),
    thread_ts: root,
    text: '로그인 오류\n상세',
    reactions: [reaction('robot_face::skin-tone-2', 'U0MINSU', 'U0JIYEON')],
  });
  replies['reactions.list'] = ({ user }) => ({
    items:
      user === 'U0JIYEON'
        ? [both, item({ ts: ts(5), text: '최근', reactions: [reaction('robot_face', 'U0JIYEON')] }, 'C0OTHER')]
        : [
            both,
            item({
              ts: ts(70),
              text: '다른 이모지',
              reactions: [reaction('eyes', 'U0MINSU'), reaction('robot_face', 'U0STRANGER')],
            }),
            item({ ts: ts(8 * 86_400), text: '오래됨', reactions: [reaction('robot_face', 'U0MINSU')] }),
            { type: 'file', file: {} },
          ],
  });
  const items = await list('reacted-messages', { emoji: '🤖' });
  assert.deepEqual(
    items.map(({ title }) => title),
    ['최근', '로그인 오류'],
  );
  assert.deepEqual(
    called('reactions.list').map(({ user }) => user),
    ['U0MINSU', 'U0JIYEON'],
  );
  const { data } = items[1];
  assert.deepEqual(
    [data.threadTs, data.fromId, data.reactedBy, data.reactedById, data.permalink],
    [root, 'U0WRITER', '민수', 'U0MINSU', 'https://link'],
  );

  assert.deepEqual(
    (await list('reacted-messages', { emoji: 'robot_face', channel: 'C0OTHER' })).map(({ title }) => title),
    ['최근'],
  );
  assert.equal((await list('reacted-messages', { emoji: 'robot_face', days: 30 })).length, 3);
});

test('봇이 볼 수 없는 항목으로 빈 쪽이 이어져도 정한 횟수만 조회한다', async () => {
  replies['reactions.list'] = { items: [], response_metadata: { next_cursor: 'more' } };
  replies['conversations.history'] = { messages: [], response_metadata: { next_cursor: 'more' } };
  assert.deepEqual(await list('reacted-messages', { emoji: 'eyes' }, { allowedUsers: 'U0MINSU' }), []);
  assert.deepEqual(await list('channel-messages', { channel: 'C0MAIN' }), []);
  assert.equal(called('reactions.list').length, 2);
  assert.equal(called('conversations.history').length, 5);
});

test('조회가 실패하면 빈 목록 대신 오류를 낸다', async () => {
  replies['reactions.list'] = new Response('<html>', { status: 502 });
  await assert.rejects(list('reacted-messages', { emoji: 'eyes' }), /HTTP 502/);
});

test('선택지는 허용 사용자의 이모지가 하나로 정해질 때 답으로 받는다', async () => {
  const state = await run('ask', { text: '배포할까요?', choices: '승인, 반려', threadTs: ts(99) });
  assert.equal(called('chat.postMessage')[0].markdown_text, '배포할까요?\n\n1️⃣ 승인\n2️⃣ 반려');
  assert.deepEqual(
    called('reactions.add').map(({ name }) => name),
    ['one', 'two'],
  );
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);

  const react = (one, two) => {
    replies['reactions.get'] = {
      message: {
        reactions: [
          { name: 'one', users: ['U0BOT', ...one] },
          { name: 'two', users: ['U0BOT', ...two] },
        ],
      },
    };
  };
  react(['U0STRANGER'], []);
  assert.deepEqual(await poll(state), { done: false });

  react(['U0MINSU'], ['U0JIYEON']);
  assert.deepEqual(await poll(state), { done: false });
  assert.deepEqual(await poll(state), { done: false });
  assert.equal(called('chat.update').length, 1);
  assert.match(called('chat.update')[0].markdown_text, /하나만 남겨/);

  react([], ['U0JIYEON']);
  const { done, result } = await poll(state);
  assert.equal(done, true);
  assert.deepEqual([result.answer, result.from, result.fromId, result.threadTs], ['반려', '지연', 'U0JIYEON', ts(99)]);
  assert.equal(called('chat.update').at(-1).markdown_text, '배포할까요?\n\n→ **반려** (지연)');
});

test('봇이 미리 단 이모지는 허용 사용자에 그 봇이 있어도 답이 아니다', async () => {
  replies['chat.postMessage'] = ({ channel }) => ({ channel, ts: ts(0), message: { user: 'U0BOT' } });
  const own = { allowedUsers: 'U0BOT, U0MINSU' };
  const state = await run('ask', { text: '배포할까요?', choices: '승인' }, own);
  replies['reactions.get'] = { message: { reactions: [{ name: 'one', users: ['U0BOT'] }] } };
  assert.deepEqual(await poll(state, own), { done: false });
  replies['reactions.get'] = { message: { reactions: [{ name: 'one', users: ['U0BOT', 'U0MINSU'] }] } };
  assert.equal((await poll(state, own)).result.fromId, 'U0MINSU');
});

test('선택지가 없으면 질문 뒤에 허용 사용자가 단 첫 답글을 받는다', async () => {
  const thread = ts(99);
  const state = await run('ask', { text: '어느 브랜치?', threadTs: thread });
  const at = (offset) => `${now + offset}.000200`;
  replies['conversations.replies'] = {
    messages: [
      { ts: thread, user: 'U0MINSU', text: '질문 전 글' },
      { ts: at(1), user: 'U0STRANGER', text: '아무거나' },
      { ts: at(2), user: 'U0MINSU', bot_id: 'B0ALERT', text: '봇 글' },
      { ts: at(3), user: 'U0MINSU', text: 'release &amp; main' },
      { ts: at(4), user: 'U0JIYEON', text: '나중 답' },
    ],
  };
  const { result } = await poll(state);
  assert.deepEqual(
    [result.answer, result.from, result.answeredAt],
    ['release & main', '민수', new Date((now + 3) * 1000).toISOString()],
  );
  assert.deepEqual(called('conversations.replies')[0], {
    channel: 'C0MAIN',
    ts: thread,
    oldest: state.ts,
    limit: '200',
  });
  assert.equal(called('chat.update').length, 0);
});

test('확인에 실패하면 기한이 지나도 계속 확인하고, 답이 없을 때만 닫는다', async () => {
  const state = { ...(await run('ask', { text: '?', choices: 'a,b', timeoutMinutes: 5 })), deadline: Date.now() - 1 };
  replies['reactions.get'] = { error: 'internal_error' };
  assert.deepEqual(await poll(state), { done: false });
  replies['reactions.get'] = { message: {} };
  await assert.rejects(poll(state), /5분 동안 답이 없었습니다/);
  assert.match(called('chat.update').at(-1).markdown_text, /질문을 닫았습니다/);
  replies['reactions.get'] = { error: 'message_not_found' };
  await assert.rejects(poll(state), /지워졌거나/);
  await assert.rejects(poll({}), /폴링 상태/);
});

test('중단하면 한도 대기도 바로 끝난다', async () => {
  replies['reactions.get'] = new Response('', { status: 429, headers: { 'retry-after': '50' } });
  const state = await run('ask', { text: '?', choices: 'a' });
  const controller = new AbortController();
  const waiting = poll(state, {}, { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(waiting, { name: 'AbortError' });
});

test('프로필마다 자기 봇과 허용 사용자를 쓴다', async () => {
  const second = { botToken: 'xoxb-333-444-other', channel: 'C0SECOND', allowedUsers: 'U0MINSU' };
  replies['conversations.history'] = {
    messages: [
      { ts: ts(10), user: 'U0MINSU', text: 'a' },
      { ts: ts(11), user: 'U0JIYEON', text: 'b' },
    ],
  };
  replies['users.info'] = () => ({
    user: { profile: { display_name: calls.at(-1).token.includes('333') ? '다른 민수' : '민수' } },
  });
  const [first] = await list('channel-messages', { channel: 'C0MAIN' });
  const other = await list('channel-messages', { channel: 'C0MAIN' }, second);
  assert.deepEqual([first.data.from, ...other.map(({ data }) => data.from)], ['민수', '다른 민수']);
  await run('send-message', { text: 'a' }, second);
  assert.equal(calls.at(-1).token, 'Bearer xoxb-333-444-other');
  assert.equal(calls.at(-1).params.channel, 'C0SECOND');
});

test('연결 확인과 테스트 메시지는 저장한 프로필을 쓴다', async () => {
  const { details } = plugin.profiles.bot;
  const { signal } = ctx();
  await details['check-bot'].execute({ profile, signal });
  await details['test-message'].execute({ profile, signal });
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['auth.test', 'chat.postMessage'],
  );
  await assert.rejects(
    async () => details['test-message'].execute({ profile: { botToken: TOKEN }, signal }),
    /채널이 없습니다/,
  );
  await assert.rejects(async () => details['check-bot'].execute({ profile: { botToken: 'xoxp-1' }, signal }), /xoxb-/);
});
