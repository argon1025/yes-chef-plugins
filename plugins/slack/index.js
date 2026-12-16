// 플러그인 갱신은 진입 모듈만 다시 읽으므로 이 파일 안에서 API, 메시지 변환, 노드를 정의한다.
// 메시지는 슬랙이 보관한다. 조회할 때마다 다시 읽고 플러그인 저장소에는 아무것도 남기지 않는다.
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const API_BASE = 'https://slack.com/api';
const REQUEST_TIMEOUT = 30_000;
const UPLOAD_TIMEOUT = 10 * 60_000;
const RATE_LIMIT_RETRIES = 3;
const MAX_RETRY_WAIT = 60;

const TITLE_LENGTH = 80;
const MESSAGE_LIMIT = 12_000;
const COMMENT_LIMIT = 4000;
const GB = 1024 ** 3;

const DAY = 24 * 60 * 60;
const DEFAULT_DAYS = 7;
const PAGE_SIZE = 200;
const MAX_MESSAGES = 1000;
const MAX_REACTIONS = 400;
const NAME_TTL = 10 * 60_000;

// 선택지 번호로 쓰는 이모지. 이름은 reactions API가, 기호는 질문 본문이 쓴다.
const CHOICES = [
  ['one', '1️⃣'],
  ['two', '2️⃣'],
  ['three', '3️⃣'],
  ['four', '4️⃣'],
  ['five', '5️⃣'],
  ['six', '6️⃣'],
  ['seven', '7️⃣'],
  ['eight', '8️⃣'],
  ['nine', '9️⃣'],
  ['keycap_ten', '🔟'],
];

// 한국어 슬랙은 이모지 이름을 번역해 보여 주지만 API는 영어 이름만 받는다. 자주 쓰는 것은 기호로도 받는다.
const EMOJI = {
  '👀': 'eyes',
  '✅': 'white_check_mark',
  '❌': 'x',
  '⏳': 'hourglass_flowing_sand',
  '🚀': 'rocket',
  '🤖': 'robot_face',
  '👍': '+1',
  '👎': '-1',
  '🔥': 'fire',
  '🐛': 'bug',
  '🎉': 'tada',
  '🙏': 'pray',
  '⚠️': 'warning',
  '🚨': 'rotating_light',
  '📌': 'pushpin',
  '📝': 'memo',
  '🎫': 'ticket',
  '💡': 'bulb',
};

const TEMPORARY = new Set(['ratelimited', 'rate_limited', 'internal_error', 'service_unavailable', 'request_timeout']);
const TOKEN_HINT = '플러그인 설정 프로필의 봇 토큰을 확인하세요.';
const HINTS = {
  not_authed: TOKEN_HINT,
  invalid_auth: TOKEN_HINT,
  token_revoked: TOKEN_HINT,
  token_expired: TOKEN_HINT,
  account_inactive: TOKEN_HINT,
  not_in_channel: '채널에서 /invite로 봇을 초대하세요.',
  channel_not_found: '채널 ID가 맞는지, 비공개 채널이면 봇을 초대했는지 확인하세요.',
  message_not_found: '메시지가 지워졌거나 메시지 ID가 다릅니다.',
  thread_not_found: '스레드가 지워졌거나 스레드 ID가 다릅니다.',
  cant_update_message: '봇이 보낸 메시지만 고칠 수 있습니다.',
  invalid_name: '이모지 이름은 eyes처럼 영어로 적으세요.',
  msg_too_long: '내용을 줄이세요.',
  msg_blocks_too_long: '이모지나 서식이 많아 메시지 하나에 담을 수 없습니다. 내용을 줄이세요.',
};

const filled = (value) => (typeof value === 'string' ? value.trim() || undefined : undefined);

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireText(value, label, limit) {
  if (!filled(value)) throw new Error(`${label}이 비어 있습니다.`);
  if (limit && value.length > limit)
    throw new Error(`${label}이 너무 깁니다 (${value.length}자). ${limit}자까지 쓸 수 있습니다.`);
  return value;
}

function listOf(value) {
  return typeof value === 'string' ? value.split(',').map(filled).filter(Boolean) : [];
}

/* 프로필과 입력 */
function apiOf(profile, signal) {
  const token = filled(profile?.botToken);
  if (token === undefined) {
    throw new Error('플러그인 설정 프로필에 봇 토큰이 없습니다. 슬랙 봇 프로필에 봇 토큰(xoxb-…)을 적으세요.');
  }
  if (!/^xoxb-[\w-]+$/.test(token)) {
    throw new Error('봇 토큰의 모양이 틀렸습니다. 슬랙 앱의 Bot User OAuth Token은 xoxb-로 시작합니다.');
  }
  return { token, signal };
}

function channelOf(value, profile) {
  const channel = filled(value) ?? filled(profile?.channel);
  if (channel === undefined) {
    throw new Error('채널이 없습니다. 채널 ID를 적거나 플러그인 설정 프로필에 기본 채널 ID를 적으세요.');
  }
  if (!/^[CGDUW][A-Z0-9]{2,}$/.test(channel)) {
    throw new Error(`채널 이름이 아니라 C0123ABCD 같은 ID를 적으세요: ${channel}`);
  }
  return channel;
}

// 사용자 ID는 메시지를 보낼 때만 DM으로 풀린다. 조회와 파일 공유에는 대화 ID가 필요하다.
function conversationOf(value, profile) {
  const channel = channelOf(value, profile);
  if (/^[UW]/.test(channel)) {
    throw new Error(`여기에는 사용자 ID를 쓸 수 없습니다. D로 시작하는 DM의 ID를 적으세요: ${channel}`);
  }
  return channel;
}

function tsOf(value, label) {
  const ts = filled(value);
  if (ts !== undefined && !/^\d+\.\d{6}$/.test(ts)) {
    throw new Error(`${label}가 1797425288.590239 같은 모양이 아닙니다: ${ts}`);
  }
  return ts;
}

function emojiOf(value) {
  const text = requireText(value, '이모지').trim();
  const name = EMOJI[text] ?? text.replace(/^:|:$/g, '');
  if (!/^[a-z0-9_+'-]+(::skin-tone-[2-6])?$/.test(name)) {
    throw new Error(`이모지 이름은 eyes처럼 영어로 적으세요: ${text}`);
  }
  return name;
}

// 이름은 겹치거나 바뀔 수 있어 ID만 받는다.
function allowedOf(profile, { people = false } = {}) {
  const entries = listOf(profile?.allowedUsers);
  const wrong = entries.filter((entry) => !/^[UWB][A-Z0-9]{2,}$/.test(entry));
  if (wrong.length) {
    throw new Error(`허용 사용자에는 U0123ABCD 같은 멤버 ID나 B0123ABCD 같은 봇 ID를 적으세요: ${wrong.join(', ')}`);
  }
  const ids = people ? entries.filter((entry) => !entry.startsWith('B')) : entries;
  if (!ids.length) {
    throw new Error(
      `플러그인 설정 프로필에 허용 사용자가 없습니다. 아무나 워크플로를 움직이지 못하도록, 슬랙 봇 프로필의 허용 사용자에 ${people ? '멤버 ID' : '멤버 ID나 봇 ID'}를 쉼표로 구분해 적으세요.`,
    );
  }
  return new Set(ids);
}

/* Web API */
function slackError(message, { code, temporary = false } = {}) {
  return Object.assign(new Error(message), { code, temporary });
}

async function post(url, init, signal, what, timeout) {
  try {
    const response = await fetch(url, {
      ...init,
      method: 'POST',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
    return { response, text: await response.text() };
  } catch (error) {
    signal.throwIfAborted();
    const code = error?.cause?.code ?? error?.code;
    const reason =
      error?.name === 'TimeoutError'
        ? ` (${timeout / 1000}초 초과)`
        : /^[A-Z][A-Z0-9_]*$/.test(code ?? '')
          ? ` (${code})`
          : '';
    throw slackError(`슬랙 ${what} 요청을 끝내지 못했습니다${reason}.`, { temporary: true });
  }
}

// 429는 처리되지 않은 요청이므로 전송도 다시 시도할 수 있다. 다른 실패는 중복 전송을 막으려고 다시 시도하지 않는다.
async function callSlack({ token, signal }, method, params = {}) {
  const given = Object.entries(params).filter(([, value]) => value !== undefined);
  const form = new URLSearchParams(given.map(([key, value]) => [key, String(value)]));
  for (let attempt = 0; ; attempt += 1) {
    const { response, text } = await post(
      `${API_BASE}/${method}`,
      { headers: { authorization: `Bearer ${token}` }, body: form },
      signal,
      method,
      REQUEST_TIMEOUT,
    );
    if (response.status === 429) {
      const wait = Number(response.headers.get('retry-after')) || 1;
      if (attempt < RATE_LIMIT_RETRIES && wait <= MAX_RETRY_WAIT) {
        await sleep(wait * 1000, undefined, { signal });
        continue;
      }
      throw slackError(`슬랙 ${method} 호출 한도를 넘었습니다. ${wait}초 뒤에 다시 시도하세요.`, {
        code: 'ratelimited',
        temporary: true,
      });
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      // JSON이 아닌 응답(프록시의 오류 화면 등)은 아래에서 HTTP 상태로 알린다.
    }
    if (response.ok && payload?.ok === true) return payload;
    const code = typeof payload?.error === 'string' ? payload.error : undefined;
    const reason = code ?? `HTTP ${response.status}`;
    const hint =
      code === 'missing_scope' ? `슬랙 앱에 ${payload.needed} 권한을 추가하고 다시 설치하세요.` : HINTS[code];
    throw slackError(`슬랙 ${method} 요청이 실패했습니다 (${reason}).${hint ? ` ${hint}` : ''}`, {
      code,
      temporary: response.status >= 500 || TEMPORARY.has(code),
    });
  }
}

// 부가 동작의 실패는 이미 얻은 결과를 무효화하지 않는다.
async function optionalCall(api, method, params) {
  try {
    return await callSlack(api, method, params);
  } catch {
    api.signal.throwIfAborted();
    return undefined;
  }
}

// 원하는 상태가 이미 만들어져 있으면 성공으로 본다.
async function callUnless(code, api, method, params) {
  try {
    await callSlack(api, method, params);
  } catch (error) {
    if (error?.code !== code) throw error;
  }
}

// 봇이 볼 수 없는 항목은 빠진 채로 와서 빈 쪽이 이어질 수 있다. 받은 개수가 아니라 요청한 개수로 끊는다.
async function pages(api, method, params, key, max) {
  const found = [];
  let cursor;
  let asked = 0;
  do {
    const payload = await callSlack(api, method, { ...params, limit: PAGE_SIZE, cursor });
    asked += PAGE_SIZE;
    if (!Array.isArray(payload[key])) throw slackError(`슬랙 ${method}의 응답이 올바르지 않습니다.`);
    found.push(...payload[key].filter(isObject));
    cursor = filled(payload.response_metadata?.next_cursor);
  } while (cursor && asked < max);
  return { found, more: cursor !== undefined };
}

/* 사용자 이름 */
// 같은 봇의 조회가 이름을 공유한다. 키에는 토큰의 비밀 부분을 넣지 않는다.
const names = new Map();

function userName(api, user) {
  const key = `${api.token.split('-').slice(1, 3).join('-')}:${user}`;
  const cached = names.get(key);
  if (cached && Date.now() - cached.at < NAME_TTL) return cached.name;
  const name = optionalCall(api, 'users.info', { user }).then(
    (payload) => {
      const profile = payload?.user?.profile;
      return filled(profile?.display_name) ?? filled(profile?.real_name) ?? user;
    },
    () => {
      // 한 작업을 중단해도 같은 이름을 기다리는 다른 작업은 ID로 계속한다.
      names.delete(key);
      return user;
    },
  );
  names.set(key, { name, at: Date.now() });
  return name;
}

async function namesIn(api, messages) {
  const ids = new Set();
  for (const message of messages) {
    if (filled(message.user)) ids.add(message.user);
    for (const [, id] of rawText(message).matchAll(/<@([UW][A-Z0-9]+)/g)) ids.add(id);
  }
  const entries = await Promise.all([...ids].map(async (id) => [id, await userName(api, id)]));
  api.signal.throwIfAborted();
  return new Map(entries);
}

/* 메시지 본문 */
function escapeText(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function blockText(block) {
  if (!isObject(block)) return '';
  const { type, text, elements, fields } = block;
  if (type === 'text') return escapeText(String(text ?? ''));
  if (type === 'user') return `<@${block.user_id}>`;
  if (type === 'channel') return `<#${block.channel_id}>`;
  if (type === 'broadcast') return `<!${block.range}>`;
  if (type === 'emoji') return `:${block.name}:`;
  if (type === 'link') return text ? `<${block.url}|${escapeText(text)}>` : `<${block.url}>`;
  const own = typeof text === 'string' ? text : text?.text;
  const inline = /^rich_text_(section|quote|preformatted)$/.test(type);
  return [own, ...[elements, fields].flat().map(blockText)].filter(Boolean).join(inline ? '' : '\n');
}

function attachmentText(attachment) {
  // 링크 미리보기는 본문이 아니다. 전달한 메시지는 본문으로 본다.
  if (!isObject(attachment) || (attachment.from_url && !attachment.is_share && !attachment.is_msg_unfurl)) return '';
  const { pretext, title, text, fields, blocks, fallback } = attachment;
  const rows = Array.isArray(fields)
    ? fields.map((field) => [field?.title, field?.value].filter(filled).join(': '))
    : [];
  const lines = [pretext, title, text, ...rows].filter(filled);
  if (!lines.length && Array.isArray(blocks)) lines.push(...blocks.map(blockText).filter(filled));
  return lines.length ? lines.join('\n') : (filled(fallback) ?? '');
}

// 알림 봇은 본문을 text 대신 블록이나 첨부에 넣기도 한다.
function rawText(message) {
  const text = filled(message.text);
  const blocks = Array.isArray(message.blocks) ? message.blocks : [];
  const main =
    text && text !== "This content can't be displayed." ? text : blocks.map(blockText).filter(filled).join('\n');
  const attachments = Array.isArray(message.attachments) ? message.attachments.map(attachmentText) : [];
  return [main, ...attachments].filter(filled).join('\n');
}

function plainText(text, people) {
  return text
    .replace(/<([^<>]+)>/g, (_, inner) => {
      const bar = inner.indexOf('|');
      const target = bar < 0 ? inner : inner.slice(0, bar);
      const label = bar < 0 ? undefined : filled(inner.slice(bar + 1));
      if (target.startsWith('@')) return `@${people.get(target.slice(1)) ?? label ?? target.slice(1)}`;
      if (target.startsWith('#')) return `#${label ?? target.slice(1)}`;
      if (target.startsWith('!')) return label ?? `@${target.slice(1).split('^').at(-1)}`;
      const url = target.replace(/^mailto:/, '');
      return label === undefined || url.includes(label) ? url : `${label} (${url})`;
    })
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function bodyOf(message, people) {
  const files = Array.isArray(message.files) ? message.files.filter(isObject) : [];
  const lines = files.map((file) => `[파일: ${filled(file.name) ?? filled(file.title) ?? file.id}]`);
  return [plainText(rawText(message), people).trim(), ...lines].filter(Boolean).join('\n');
}

function authorOf(message, people) {
  const id = message.user ?? message.bot_id ?? '';
  const bot = message.bot_id ? (filled(message.username) ?? filled(message.bot_profile?.name)) : undefined;
  return { id, name: bot ?? people.get(id) ?? id };
}

// 참여, 주제 변경 같은 안내는 subtype이 있다. 사람이나 봇이 쓴 글만 남긴다.
function isWritten(message) {
  return (
    message.subtype === undefined ||
    ['bot_message', 'file_share', 'thread_broadcast', 'me_message'].includes(message.subtype)
  );
}

function titleOf(text) {
  const line = text.trim().split(/\r?\n/)[0].trim();
  const chars = Array.from(line);
  return chars.length > TITLE_LENGTH ? `${chars.slice(0, TITLE_LENGTH - 1).join('')}…` : line;
}

function isoOf(ts) {
  return new Date(Number(ts) * 1000).toISOString();
}

// 메시지 ID는 채널 안에서만 고유하므로 항목 ID에는 채널을 붙인다. 어느 항목이 새것인지는 앱이 이 ID로 판단한다.
function itemOf(message, { channel, people, permalink, text = bodyOf(message, people), more }) {
  const { id, name } = authorOf(message, people);
  const { ts } = message;
  const data = {
    text,
    channel,
    ts,
    threadTs: message.thread_ts ?? ts,
    from: name,
    fromId: id,
    date: isoOf(ts),
    permalink,
    ...more,
  };
  return { id: `${channel}:${ts}`, title: titleOf(text) || '[메시지]', data };
}

/* 데이터 소스 */
function sinceOf(days) {
  const range = typeof days === 'number' && days > 0 ? days : DEFAULT_DAYS;
  return (Date.now() / 1000 - range * DAY).toFixed(6);
}

async function channelMessages({ params, profile }, { signal }) {
  const api = apiOf(profile, signal);
  const allowed = allowedOf(profile);
  const channel = conversationOf(params.channel);
  const keyword = filled(params.keyword)?.toLowerCase();

  const me = await callSlack(api, 'auth.test');
  const mention = new RegExp(`<@${me.user_id}(\\|[^>]*)?>`);
  const { found } = await pages(
    api,
    'conversations.history',
    { channel, oldest: sinceOf(params.days) },
    'messages',
    MAX_MESSAGES,
  );
  const messages = found.filter((message) => {
    if (!isWritten(message) || !(allowed.has(message.user) || allowed.has(message.bot_id))) return false;
    // 결과를 같은 채널에 올려도 자기 메시지로 다시 시작하지 않는다.
    if (message.user === me.user_id || (me.bot_id && message.bot_id === me.bot_id)) return false;
    return params.mentionOnly !== true || mention.test(rawText(message));
  });

  const people = await namesIn(api, messages);
  const self = `@${people.get(me.user_id) ?? me.user_id}`;
  return messages.flatMap((message) => {
    const { ts, thread_ts: thread } = message;
    const body = bodyOf(message, people);
    // 맨 앞에서 봇을 부른 부분은 요청 내용이 아니다.
    const text = body.startsWith(self) ? body.slice(self.length).trim() : body;
    if (text === '' || (keyword !== undefined && !text.toLowerCase().includes(keyword))) return [];
    const query = thread && thread !== ts ? `?thread_ts=${thread}&cid=${channel}` : '';
    const permalink = `${me.url}archives/${channel}/p${ts.replace('.', '')}${query}`;
    return [itemOf(message, { channel, people, permalink, text })];
  });
}

async function reactedMessages({ params, profile }, { signal }) {
  const api = apiOf(profile, signal);
  const allowed = allowedOf(profile, { people: true });
  const emoji = emojiOf(params.emoji).split('::')[0];
  const channel = filled(params.channel) && conversationOf(params.channel);
  const since = Number(sinceOf(params.days));

  const picked = new Map();
  for (const user of allowed) {
    // 이모지를 단 시각은 오지 않지만 최근에 단 순서로 온다.
    const { found } = await pages(api, 'reactions.list', { user, full: true }, 'items', MAX_REACTIONS);
    for (const { type, channel: from, message } of found) {
      if (type !== 'message' || !isObject(message) || picked.has(`${from}:${message.ts}`)) continue;
      if ((channel && from !== channel) || Number(message.ts) < since) continue;
      const mine = message.reactions?.some(
        ({ name, users }) => name?.split('::')[0] === emoji && Array.isArray(users) && users.includes(user),
      );
      if (mine) picked.set(`${from}:${message.ts}`, { message, channel: from, user });
    }
  }

  const entries = [...picked.values()];
  // 이모지를 단 사용자의 이름도 함께 찾는다.
  const people = await namesIn(
    api,
    entries.flatMap(({ message, user }) => [message, { user }]),
  );
  return entries
    .sort((a, b) => Number(b.message.ts) - Number(a.message.ts))
    .map(({ message, channel: from, user }) =>
      itemOf(message, {
        channel: from,
        people,
        permalink: message.permalink ?? '',
        more: { reactedBy: people.get(user) ?? user, reactedById: user },
      }),
    );
}

/* 전송 */
// 남이 쓴 글을 에이전트가 옮기다가 채널 전체를 부르지 않게 한다. 사용자 멘션(<@U…>)은 그대로 둔다.
function quiet(text) {
  return text.replace(/<!([a-z]+)[^<>]*>/g, '@$1');
}

function splitText(text, limit) {
  const chunks = [];
  let rest = text;
  while (rest.length > limit) {
    let end = rest.lastIndexOf('\n', limit);
    if (end <= 0) end = rest.lastIndexOf(' ', limit);
    let skip = 1;
    if (end <= 0) {
      end = limit;
      skip = 0;
      const code = rest.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end + skip);
  }
  chunks.push(rest);
  return chunks.filter((chunk) => chunk.trim() !== '');
}

function receipt({ channel, ts, message }) {
  return { channel, ts, threadTs: message?.thread_ts ?? ts };
}

async function sendMessage({ input, profile }, { signal }) {
  const api = apiOf(profile, signal);
  const channel = channelOf(input.channel, profile);
  const text = quiet(requireText(input.text, '보낼 내용'));
  const thread_ts = tsOf(input.threadTs, '스레드 ID');
  let reply_broadcast = thread_ts !== undefined && input.broadcast === true ? true : undefined;
  // 나눠 보내면 첫 메시지를 결과로 쓰고 채널에도 첫 메시지만 보인다.
  let first;
  const queue = splitText(text, MESSAGE_LIMIT);
  while (queue.length) {
    const markdown_text = queue.shift();
    try {
      const sent = await callSlack(api, 'chat.postMessage', { channel, thread_ts, reply_broadcast, markdown_text });
      first ??= sent;
      reply_broadcast = undefined;
    } catch (error) {
      // 이모지나 서식이 많으면 글자 수 안에서도 거절된다. 보내지지 않았으므로 더 잘게 나눠 다시 보낸다.
      if (!['msg_too_long', 'msg_blocks_too_long'].includes(error?.code) || markdown_text.length < 1000) throw error;
      queue.unshift(...splitText(markdown_text, Math.ceil(markdown_text.length / 2)));
    }
  }
  return receipt(first);
}

async function updateMessage({ input, profile }, { signal }) {
  const api = apiOf(profile, signal);
  const channel = conversationOf(input.channel, profile);
  const ts = tsOf(requireText(input.ts, '고칠 메시지 ID'), '고칠 메시지 ID');
  const markdown_text = quiet(requireText(input.text, '고칠 내용', MESSAGE_LIMIT));
  await callSlack(api, 'chat.update', { channel, ts, markdown_text });
}

async function react({ input, profile }, { signal }) {
  const api = apiOf(profile, signal);
  const channel = conversationOf(input.channel, profile);
  const timestamp = tsOf(requireText(input.ts, '메시지 ID'), '메시지 ID');
  const params = { channel, timestamp, name: emojiOf(input.emoji) };
  if (input.remove === true) await callUnless('no_reaction', api, 'reactions.remove', params);
  else await callUnless('already_reacted', api, 'reactions.add', params);
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function workspaceFile(workspace, target) {
  if (filled(workspace) === undefined) throw new Error('워크스페이스를 알 수 없어 파일을 보낼 수 없습니다.');
  const given = filled(target);
  if (given === undefined) throw new Error('보낼 파일의 경로가 비어 있습니다.');

  const root = path.resolve(workspace);
  const full = path.resolve(root, given);
  if (!isInside(root, full)) throw new Error(`워크스페이스 밖의 파일은 보낼 수 없습니다: ${given}`);
  let real;
  try {
    real = await realpath(full);
  } catch (error) {
    const missing = error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
    throw new Error(missing ? `파일이 없습니다: ${given}` : `파일을 읽을 수 없습니다: ${given}`, { cause: error });
  }
  // 링크를 푼 경로로 다시 본다. 워크스페이스 자신이 링크 너머에 있어도(macOS의 /var → /private/var) 맞게 비교한다.
  if (!isInside(await realpath(root), real)) {
    throw new Error(`워크스페이스 밖을 가리키는 파일은 보낼 수 없습니다: ${given}`);
  }
  const info = await stat(real);
  if (!info.isFile()) throw new Error(`파일이 아닙니다: ${given}`);
  if (info.size === 0) throw new Error(`빈 파일은 보낼 수 없습니다: ${given}`);
  if (info.size > GB) throw new Error(`파일이 너무 큽니다. 슬랙에는 1GB까지 보낼 수 있습니다: ${given}`);
  return { file: real, name: path.basename(full) };
}

async function sendFile({ input, profile }, { task, signal }) {
  const api = apiOf(profile, signal);
  const channel = conversationOf(input.channel, profile);
  const thread_ts = tsOf(input.threadTs, '스레드 ID');
  const comment = filled(input.comment) && quiet(requireText(input.comment, '설명', COMMENT_LIMIT));
  const { file, name } = await workspaceFile(task?.workspace, input.path);

  const bytes = await readFile(file, { signal });
  const upload = await callSlack(api, 'files.getUploadURLExternal', { filename: name, length: bytes.length });
  const { response } = await post(upload.upload_url, { body: bytes }, signal, '파일 업로드', UPLOAD_TIMEOUT);
  if (!response.ok) throw slackError(`슬랙에 파일을 올리지 못했습니다 (HTTP ${response.status}).`);
  const { files } = await callSlack(api, 'files.completeUploadExternal', {
    files: JSON.stringify([{ id: upload.file_id, title: name }]),
    channel_id: channel,
    thread_ts,
    initial_comment: comment,
  });

  // 공유한 메시지의 ID는 문서에 없는 값이라 있을 때만 돌려준다.
  const { shares } = files?.[0] ?? {};
  const share = (shares?.private?.[channel] ?? shares?.public?.[channel])?.[0];
  return {
    fileId: upload.file_id,
    channel,
    ...(filled(share?.ts) && { ts: share.ts, threadTs: share.thread_ts ?? thread_ts ?? share.ts }),
  };
}

/* 스레드 읽기 */
function linkOf(value) {
  const link = filled(value)?.replace(/^<|>$/g, '');
  if (link === undefined) return undefined;
  const url = URL.canParse(link) ? new URL(link) : undefined;
  const match = /^\/archives\/([CGD][A-Z0-9]+)\/p(\d+)(\d{6})\/?$/.exec(url?.pathname ?? '');
  if (!match || !url.hostname.endsWith('.slack.com')) {
    throw new Error(`슬랙 메시지 링크가 아닙니다. 메시지 메뉴의 '링크 복사'로 얻은 주소를 적으세요: ${link}`);
  }
  return { channel: match[1], ts: tsOf(url.searchParams.get('thread_ts'), '스레드 ID') ?? `${match[2]}.${match[3]}` };
}

async function threadOf(api, channel, ts) {
  const read = (root) => pages(api, 'conversations.replies', { channel, ts: root }, 'messages', MAX_MESSAGES);
  const result = await read(ts);
  // 답글의 ID로 조회하면 그 답글만 온다. 스레드의 첫 메시지로 다시 조회한다.
  const root = result.found[0]?.thread_ts;
  return root && root !== ts ? { root, ...(await read(root)) } : { root: ts, ...result };
}

async function readThread({ input, profile }, { signal }) {
  const api = apiOf(profile, signal);
  const link = linkOf(input.link);
  const channel = link?.channel ?? conversationOf(input.channel, profile);
  const ts = link?.ts ?? tsOf(input.threadTs, '스레드 ID');
  if (ts === undefined) throw new Error('읽을 스레드가 없습니다. 메시지 링크나 스레드 ID를 적으세요.');

  const { root, found, more } = await threadOf(api, channel, ts);
  const messages = found.filter(isWritten);
  if (!messages.length) throw new Error('스레드에 읽을 메시지가 없습니다.');
  const people = await namesIn(api, messages);
  const lines = messages.map((message) => {
    const time = new Date(Number(message.ts) * 1000).toLocaleString('sv-SE').slice(0, 16);
    return `[${time}] ${authorOf(message, people).name}: ${bodyOf(message, people)}`;
  });
  if (more) lines.push(`(메시지가 더 있어 앞의 ${found.length}개만 읽었습니다.)`);
  return { text: lines.join('\n'), channel, threadTs: root, count: messages.length };
}

/* 묻고 기다리기 */
async function ask({ input, profile }, { signal }) {
  const api = apiOf(profile, signal);
  allowedOf(profile, { people: true });
  const channel = channelOf(input.channel, profile);
  const thread_ts = tsOf(input.threadTs, '스레드 ID');
  const choices = listOf(input.choices).map(quiet);
  if (choices.length > CHOICES.length) throw new Error(`선택지는 ${CHOICES.length}개까지 쓸 수 있습니다.`);
  const options = choices.map((choice, index) => `${CHOICES[index][1]} ${choice}`).join('\n');
  const guide = choices.length ? '' : '_스레드에 답글로 답해 주세요._';
  const question = quiet(requireText(input.text, '질문'));
  const markdown_text = requireText(`${question}\n\n${options || guide}`, '질문', MESSAGE_LIMIT);
  const minutes = typeof input.timeoutMinutes === 'number' && input.timeoutMinutes > 0 ? input.timeoutMinutes : null;

  const posted = await callSlack(api, 'chat.postMessage', { channel, thread_ts, markdown_text });
  const sent = receipt(posted);
  const deadline = minutes === null ? null : Date.now() + minutes * 60_000;
  // 먼저 달아 두면 누르기만 하면 된다. 실패해도 사용자가 직접 달 수 있다.
  for (const [name] of CHOICES.slice(0, choices.length)) {
    await optionalCall(api, 'reactions.add', { channel: sent.channel, timestamp: sent.ts, name });
  }
  return { ...sent, choices, question, minutes, deadline, bot: posted.message?.user ?? null };
}

function askedOf(state) {
  const valid =
    isObject(state) &&
    ['channel', 'ts', 'threadTs', 'question'].every((key) => typeof state[key] === 'string') &&
    Array.isArray(state.choices) &&
    state.choices.every((choice) => typeof choice === 'string') &&
    (state.minutes === null || typeof state.minutes === 'number') &&
    (state.deadline === null || typeof state.deadline === 'number');
  if (!valid) {
    throw new Error('묻고 기다리기의 폴링 상태가 올바르지 않아 답을 찾을 수 없습니다. ‘노드 재실행’을 선택하세요.');
  }
  return state;
}

// 선택이 둘 이상이면 어느 쪽이 먼저인지 알 수 없다. 하나만 남을 때까지 기다린다.
async function findChoice(api, allowed, { channel, ts, choices, bot }) {
  const { message } = await callSlack(api, 'reactions.get', { channel, timestamp: ts, full: true });
  const picked = choices.flatMap((answer, index) => {
    const reaction = message?.reactions?.find(({ name }) => name === CHOICES[index][0]);
    // 봇이 미리 단 이모지는 허용 사용자에 이 봇이 있어도 답이 아니다.
    const user = reaction?.users?.find((id) => allowed.has(id) && id !== bot);
    return user === undefined ? [] : [{ answer, user, at: new Date().toISOString() }];
  });
  return { answer: picked.length === 1 ? picked[0] : undefined, conflict: picked.length > 1 };
}

async function findReply(api, allowed, { channel, ts, threadTs }) {
  const { found } = await pages(
    api,
    'conversations.replies',
    { channel, ts: threadTs, oldest: ts },
    'messages',
    MAX_MESSAGES,
  );
  const replies = found.filter(
    (message) => Number(message.ts) > Number(ts) && isWritten(message) && !message.bot_id && allowed.has(message.user),
  );
  const people = await namesIn(api, replies);
  for (const message of replies) {
    const answer = bodyOf(message, people);
    if (answer) return { answer: { answer, user: message.user, at: isoOf(message.ts) } };
  }
  return {};
}

async function closeQuestion(api, { channel, ts, question, choices }, note) {
  if (!choices.length) return;
  const markdown_text = `${question}\n\n→ ${note}`;
  if (markdown_text.length <= MESSAGE_LIMIT) await optionalCall(api, 'chat.update', { channel, ts, markdown_text });
}

// 같은 안내로 메시지를 계속 고치지 않는다. 앱을 다시 켜면 한 번 더 고칠 수 있다.
const warned = new Set();

async function warnConflict(api, asked) {
  const key = `${asked.channel}:${asked.ts}`;
  if (warned.has(key)) return;
  warned.add(key);
  const options = asked.choices.map((choice, index) => `${CHOICES[index][1]} ${choice}`).join('\n');
  await closeQuestion(
    api,
    { ...asked, question: `${asked.question}\n\n${options}` },
    '둘 이상 선택됐습니다. 이모지를 하나만 남겨 주세요.',
  );
}

async function poll({ state, profile }, { signal }) {
  const asked = askedOf(state);
  const api = apiOf(profile, signal);
  const allowed = allowedOf(profile, { people: true });
  let found;
  try {
    found = await (asked.choices.length ? findChoice : findReply)(api, allowed, asked);
  } catch (error) {
    // 확인하지 못한 채로 기한을 판정하면 이미 온 답을 놓칠 수 있다.
    if (signal.aborted || !error?.temporary) throw error;
    return { done: false };
  }
  if (found.answer) {
    const { answer, user, at } = found.answer;
    const from = await userName(api, user);
    await closeQuestion(api, asked, `**${answer}** (${from})`);
    const { channel, ts, threadTs } = asked;
    return { done: true, result: { answer, from, fromId: user, answeredAt: at, channel, ts, threadTs } };
  }
  if (asked.deadline !== null && Date.now() >= asked.deadline) {
    await closeQuestion(api, asked, '시간 안에 답이 없어 질문을 닫았습니다.');
    throw new Error(
      found.conflict
        ? `${asked.minutes}분 동안 선택이 하나로 정해지지 않았습니다.`
        : `${asked.minutes}분 동안 답이 없었습니다.`,
    );
  }
  if (found.conflict) await warnConflict(api, asked);
  return { done: false };
}

/* 정의 */
// 번역 키와 JSON Schema를 같은 필드 목록에서 만든다. 출력 필드는 제목만 가진다.
function label(key) {
  return { name: `%${key}.name%`, description: `%${key}.description%` };
}
function field(key, type = 'string') {
  return { type, title: `%${key}.title%`, description: `%${key}.description%` };
}
function fields(prefix, types) {
  return Object.fromEntries(Object.entries(types).map(([name, type]) => [name, field(`${prefix}.${name}`, type)]));
}
function schema(properties, required) {
  return required ? { type: 'object', properties, required } : { type: 'object', properties };
}
function output(required, optional = [], special = {}) {
  const props = [...required, ...optional].map((name) => [
    name,
    { type: 'string', title: `%output.${name}.title%`, ...special[name] },
  ]);
  return schema(Object.fromEntries(props), required);
}

const shared = { channel: field('input.channel'), threadTs: field('input.threadTs') };

function node(name, types, required) {
  const prefix = `node.${name}`;
  const own = Object.entries(types).map(([key, type]) => [
    key,
    type === 'shared' ? shared[key] : field(`${prefix}.input.${key}`, type),
  ]);
  return { ...label(prefix), profile: 'bot', input: schema(Object.fromEntries(own), required) };
}

function source(name, types, required) {
  const prefix = `source.${name}`;
  return { ...label(prefix), profile: 'bot', params: schema(fields(`${prefix}.params`, types), required) };
}

function button(key, action) {
  const prefix = `detail.${key}`;
  return {
    kind: 'button',
    text: `%${prefix}%`,
    success: `%${prefix}.success%`,
    failure: `%${prefix}.failure%`,
    execute: ({ profile, signal }) => action(apiOf(profile, signal), profile),
  };
}

const bot = {
  ...label('profile.bot'),
  details: {
    guide: { kind: 'label', text: '%detail.guide%' },
    'check-bot': button('check', async (api) => {
      await callSlack(api, 'auth.test');
    }),
    'test-message': button('send', async (api, profile) => {
      const channel = channelOf(undefined, profile);
      await callSlack(api, 'chat.postMessage', { channel, markdown_text: 'yes-chef · Slack connection test' });
    }),
  },
  schema: schema(
    {
      botToken: { ...field('profile.bot.schema.botToken'), format: 'password' },
      ...fields('profile.bot.schema', { channel: 'string', allowedUsers: 'string' }),
    },
    ['botToken'],
  ),
};

const message = ['text', 'channel', 'ts', 'threadTs', 'from', 'fromId', 'date', 'permalink'];
const sent = ['channel', 'ts', 'threadTs'];

const askNode = node(
  'ask',
  { text: 'string', choices: 'string', channel: 'shared', threadTs: 'shared', timeoutMinutes: 'number' },
  ['text'],
);
askNode.input.properties.timeoutMinutes.exclusiveMinimum = 0;

const channelSource = source(
  'channel-messages',
  { channel: 'string', mentionOnly: 'boolean', keyword: 'string', days: 'number' },
  ['channel'],
);
const reactedSource = source('reacted-messages', { emoji: 'string', channel: 'string', days: 'number' }, ['emoji']);
for (const { params } of [channelSource, reactedSource]) params.properties.days.exclusiveMinimum = 0;

export default {
  profiles: { bot },
  nodes: {
    'send-message': {
      ...node('send-message', { text: 'string', channel: 'shared', threadTs: 'shared', broadcast: 'boolean' }, [
        'text',
      ]),
      output: output(sent),
      execute: sendMessage,
    },
    'update-message': {
      ...node('update-message', { ts: 'string', text: 'string', channel: 'shared' }, ['ts', 'text']),
      execute: updateMessage,
    },
    'send-file': {
      ...node('send-file', { path: 'string', comment: 'string', channel: 'shared', threadTs: 'shared' }, ['path']),
      output: output(['fileId', 'channel'], ['ts', 'threadTs']),
      execute: sendFile,
    },
    react: {
      ...node('react', { ts: 'string', emoji: 'string', channel: 'shared', remove: 'boolean' }, ['ts', 'emoji']),
      execute: react,
    },
    'read-thread': {
      ...node('read-thread', { link: 'string', channel: 'shared', threadTs: 'string' }),
      output: output(['text', 'channel', 'threadTs', 'count'], [], { count: { type: 'number' } }),
      execute: readThread,
    },
    ask: {
      ...askNode,
      output: output(['answer', 'from', 'fromId', 'answeredAt', ...sent], [], {
        from: { title: '%node.ask.output.from.title%' },
        fromId: { title: '%node.ask.output.fromId.title%' },
      }),
      pollIntervalSeconds: 10,
      execute: ask,
      poll,
    },
  },
  sources: {
    'reacted-messages': {
      ...reactedSource,
      output: output([...message, 'reactedBy', 'reactedById']),
      items: reactedMessages,
    },
    'channel-messages': { ...channelSource, output: output(message), items: channelMessages },
  },
};
