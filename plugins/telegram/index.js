// 플러그인 갱신은 진입 모듈만 다시 읽으므로 이 파일 안에서 API, 수신 상태, 노드를 정의한다.
// 봇마다 하나인 getUpdates 큐는 질문과 목록이 공유한다. 저장할 때는 봇 ID만 쓰고 토큰은 남기지 않는다.
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const API_BASE = 'https://api.telegram.org';
const TITLE_LENGTH = 80;
const MESSAGE_LIMIT = 4096;
const CAPTION_LIMIT = 1024;
const MB = 1024 * 1024;
const DOCUMENT_LIMIT = 50 * MB;
const PHOTO_LIMIT = 10 * MB;

const HUBS = Symbol.for('yes-chef-plugin-telegram/hubs');
const UPDATE_TYPES = ['message', 'callback_query'];
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const KEEP_FOR = 24 * 60 * 60 * 1000;
const KEEP_COUNT = 2000;
const KEEP_QUESTIONS = 500;
const PULL_TIMEOUT = 30_000;

const filled = (value) => (typeof value === 'string' ? value.trim() || undefined : undefined);

function requireText(value, label, limit) {
  if (!filled(value)) throw new Error(`${label}이 비어 있습니다.`);
  if (limit && value.length > limit)
    throw new Error(`${label}이 너무 깁니다 (${value.length}자). 메시지 하나는 ${limit}자까지입니다.`);
  return value;
}

function listOf(value) {
  return typeof value === 'string' ? value.split(',').map(filled).filter(Boolean) : [];
}

function tokenOf(profile) {
  const token = filled(profile?.botToken);
  if (token === undefined) {
    throw new Error(
      '플러그인 설정 프로필에 봇 토큰이 없습니다. 텔레그램 봇 플러그인 설정 프로필에 BotFather가 준 토큰을 적으세요.',
    );
  }
  return token;
}

function botIdOf(token) {
  const match = /^(\d+):./.exec(token);
  if (match === null) {
    throw new Error(
      '봇 토큰의 모양이 틀렸습니다. BotFather가 준 토큰은 "123456789:AAH…"처럼 숫자로 된 봇 ID와 :로 시작합니다.',
    );
  }
  return match[1];
}

function chatOf(input, profile) {
  const chatId = filled(input.chatId) ?? filled(profile?.chatId);
  if (chatId === undefined) {
    throw new Error(
      '보낼 채팅이 없습니다. 노드 입력에 채팅 ID를 적거나 플러그인 설정 프로필에 기본 채팅 ID를 적으세요.',
    );
  }
  return chatId;
}

function messageIdOf(value, label) {
  const text = typeof value === 'number' ? String(value) : filled(value);
  if (text === undefined) return undefined;
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label}가 숫자가 아닙니다: ${text}`);
  }
  return Number(text);
}

function allowedUsersOf(profile) {
  const ids = new Set();
  const names = new Set();
  for (const entry of listOf(profile?.allowedUsers)) {
    if (/^\d+$/.test(entry)) ids.add(entry);
    else if (entry !== '@') names.add(entry.replace(/^@/, '').toLowerCase());
  }
  if (!ids.size && !names.size) {
    throw new Error(
      '플러그인 설정 프로필에 허용 사용자가 없습니다. 아무나 보낸 메시지로 워크플로가 돌지 않도록, 텔레그램 봇 플러그인 설정 프로필의 허용 사용자에 메시지를 받을 사용자 ID나 @사용자이름을 쉼표로 구분해 적으세요.',
    );
  }
  return (user) =>
    isObject(user) &&
    (ids.has(String(user.id)) || (typeof user.username === 'string' && names.has(user.username.toLowerCase())));
}

function nameOf(user) {
  return user?.username ?? user?.first_name ?? '';
}

function isAbort(error, signal) {
  return signal?.aborted === true || error?.name === 'AbortError';
}

function networkCode(error) {
  const code = error?.cause?.code ?? error?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : undefined;
}

function telegramError(message, temporary = false) {
  return Object.assign(new Error(message), { temporary });
}

// fetch 오류에는 토큰이 담긴 URL이 포함될 수 있다. 오류 코드와 마스킹한 설명만 노출한다.
async function callTelegram(token, method, body, signal) {
  const multipart = body instanceof FormData;
  let response;
  let text;
  try {
    response = await fetch(`${API_BASE}/bot${token}/${method}`, {
      method: 'POST',
      ...(!multipart && { headers: { 'content-type': 'application/json' } }),
      body: multipart ? body : JSON.stringify(body),
      signal,
    });
    text = await response.text();
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    const code = networkCode(error);
    throw telegramError(`텔레그램 ${method} 요청을 보내지 못했습니다${code ? ` (${code})` : ''}.`, true);
  }

  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    // JSON이 아닌 응답(프록시의 오류 화면 등)은 아래에서 HTTP 상태로 알립니다.
    payload = undefined;
  }

  if (response.ok && payload?.ok === true) return payload.result;

  const status = `HTTP ${response.status}`;
  if (!response.ok || payload?.ok === false) {
    const reason = typeof payload?.description === 'string' ? `: ${payload.description.replaceAll(token, '***')}` : '';
    throw telegramError(
      `텔레그램 ${method} 요청이 실패했습니다 (${status})${reason}`,
      response.status >= 500 || response.status === 429,
    );
  }
  throw telegramError(`텔레그램 ${method}의 응답이 올바르지 않습니다 (${status}).`, false);
}

// 버튼 알림과 질문 문구 갱신 실패는 이미 받은 답을 무효화하지 않는다.
async function optionalCall(token, method, body, signal) {
  try {
    await callTelegram(token, method, body, signal);
  } catch (error) {
    if (isAbort(error, signal)) throw error;
  }
}

// 한 작업을 중단해도 다른 작업이 기다리는 요청은 계속된다.
async function untilSettled(promise, signal) {
  signal.throwIfAborted();
  const { promise: cancelled, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/* 수신 상태 */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 동시에 읽기 시작하면 저장소 조회도 공유한다. 로드에 실패하면 다음 요청이 재시도한다.
function hubOf(token, store) {
  const id = botIdOf(token);
  const hubs = (globalThis[HUBS] ??= new Map());
  if (!hubs.has(id)) {
    hubs.set(
      id,
      loadHub(`hub:${id}`, store).catch((error) => {
        hubs.delete(id);
        throw error;
      }),
    );
  }
  return hubs.get(id);
}

async function loadHub(key, store) {
  const saved = await store.get(key);
  const valid = (entry) => Number.isInteger(entry?.update?.update_id) && typeof entry.receivedAt === 'number';
  return {
    key,
    denied: new WeakSet(),
    pending: null,
    dirty: false,
    offset: Number.isInteger(saved?.offset) ? saved.offset : undefined,
    updates: Array.isArray(saved?.updates) ? saved.updates.filter(valid) : [],
    questions: Array.isArray(saved?.questions) ? saved.questions.filter((q) => typeof q === 'string') : [],
  };
}

async function saveHub(hub, store) {
  if (!hub.dirty) return;
  hub.dirty = false;
  try {
    await store.set(hub.key, pick(hub, ['offset', 'updates', 'questions']));
  } catch (error) {
    hub.dirty = true;
    throw error;
  }
}

function pick(value, keys) {
  return Object.fromEntries(keys.filter((key) => value?.[key] !== undefined).map((key) => [key, value[key]]));
}

// 프로필이나 첨부 파일의 원본 대신 이후 매핑과 응답에 필요한 필드만 보관한다.
function slimUpdate({ update_id, message, callback_query: query }) {
  const result = { update_id };
  function header(value, keys) {
    const data = pick(value, keys);
    if (isObject(value.chat)) data.chat = pick(value.chat, ['id']);
    if (isObject(value.from)) data.from = pick(value.from, ['id', 'username', 'first_name']);
    return data;
  }
  if (isObject(message)) {
    const data = header(message, ['message_id', 'date', 'text', 'caption']);
    if (Array.isArray(message.photo))
      data.photo = message.photo.map((size) => pick(size, ['file_id', 'width', 'height']));
    if (isObject(message.document)) data.document = pick(message.document, ['file_id', 'file_name']);
    if (isObject(message.reply_to_message)) data.reply_to_message = pick(message.reply_to_message, ['message_id']);
    result.message = data;
  }
  if (isObject(query)) {
    const data = pick(query, ['id', 'data']);
    if (isObject(query.from)) data.from = pick(query.from, ['id', 'username', 'first_name']);
    if (isObject(query.message)) {
      data.message = pick(query.message, ['message_id']);
      if (isObject(query.message.chat)) data.message.chat = pick(query.message.chat, ['id']);
    }
    result.callback_query = data;
  }
  return result;
}

async function getUpdates(token, offset) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PULL_TIMEOUT);
  try {
    const body = { offset, timeout: 0, limit: PAGE_SIZE, allowed_updates: UPDATE_TYPES };
    const updates = await callTelegram(token, 'getUpdates', body, controller.signal);
    if (!Array.isArray(updates)) throw telegramError('텔레그램 getUpdates의 응답이 올바르지 않습니다.');
    return updates;
  } catch (error) {
    if (controller.signal.aborted) {
      throw telegramError(`텔레그램 getUpdates 요청이 ${PULL_TIMEOUT / 1000}초 안에 끝나지 않았습니다.`, true);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function drain(token, hub) {
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const updates = await getUpdates(token, hub.offset);
    const receivedAt = Date.now();
    for (const update of updates) {
      const id = update?.update_id;
      if (!Number.isInteger(id)) continue;
      // 이미 받은 것은 다시 쌓지 않습니다.
      if (hub.offset !== undefined && id < hub.offset) continue;
      hub.updates.push({ update: slimUpdate(update), receivedAt });
      hub.offset = id + 1;
      hub.dirty = true;
    }
    if (updates.length < PAGE_SIZE) return;
  }
}

function prune(hub, now) {
  const kept = hub.updates.filter(({ receivedAt }) => now - receivedAt < KEEP_FOR).slice(-KEEP_COUNT);
  if (kept.length !== hub.updates.length) hub.dirty = true;
  hub.updates = kept;
}

async function pullUpdates(token, hub, store, signal) {
  signal.throwIfAborted();
  hub.pending ??= drain(token, hub)
    .finally(() => {
      prune(hub, Date.now());
      return saveHub(hub, store);
    })
    .finally(() => {
      hub.pending = null;
    });
  await untilSettled(hub.pending, signal);
  return hub.updates;
}

async function rememberQuestion(hub, store, asked) {
  const id = `${asked.chatId}:${asked.messageId}`;
  if (hub.questions.includes(id)) return;
  hub.questions = [...hub.questions, id].slice(-KEEP_QUESTIONS);
  hub.dirty = true;
  await saveHub(hub, store);
}

// 수신 권한과 현재 토큰은 매번 읽는다. 공유하는 것은 봇의 수신 상태뿐이다.
async function inbox(profile, { store, signal }) {
  const token = tokenOf(profile);
  const accepts = allowedUsersOf(profile);
  signal.throwIfAborted();
  const hub = await hubOf(token, store);
  return {
    token,
    signal,
    accepts,
    denied: hub.denied,
    read: () => pullUpdates(token, hub, store, signal),
    remember: (asked) => rememberQuestion(hub, store, asked),
    isReply: (message) => hub.questions.includes(`${message.chat?.id}:${message.reply_to_message?.message_id}`),
  };
}

/* 메시지 전송과 수신 */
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

async function sendText(token, chatId, text, { format, silent, replyTo }, signal) {
  const messageId = messageIdOf(replyTo, '답장할 메시지 ID');
  const body = { chat_id: chatId };
  if (format === 'html') body.parse_mode = 'HTML';
  if (silent === true) body.disable_notification = true;
  if (messageId !== undefined) body.reply_parameters = { message_id: messageId, allow_sending_without_reply: true };
  // 나눠 보내면 첫 메시지만 원본에 답장하고 그 번호를 결과로 쓴다.
  let first;
  for (const chunk of splitText(text, MESSAGE_LIMIT)) {
    const message = await callTelegram(token, 'sendMessage', { ...body, text: chunk }, signal);
    first ??= message;
    delete body.reply_parameters;
  }
  return first;
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function sizeText(bytes) {
  return `${(bytes / MB).toFixed(1)}MB`;
}

async function workspaceFile(workspace, target, asPhoto) {
  if (filled(workspace) === undefined) {
    throw new Error('워크스페이스를 알 수 없어 파일을 보낼 수 없습니다.');
  }
  const given = filled(target);
  if (given === undefined) throw new Error('보낼 파일의 경로가 비어 있습니다.');

  const root = path.resolve(workspace);
  const full = path.resolve(root, given);
  if (!isInside(root, full)) {
    throw new Error(`워크스페이스 밖의 파일은 보낼 수 없습니다: ${given}`);
  }
  let real;
  try {
    real = await realpath(full);
  } catch (error) {
    const missing = error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
    throw new Error(missing ? `파일이 없습니다: ${given}` : `파일을 읽을 수 없습니다: ${given}`, { cause: error });
  }
  // 링크를 푼 경로로 다시 봅니다. 워크스페이스 자신이 링크 너머에 있어도(macOS의 /var → /private/var) 맞게 비교합니다.
  if (!isInside(await realpath(root), real)) {
    throw new Error(`워크스페이스 밖을 가리키는 파일은 보낼 수 없습니다: ${given}`);
  }
  const info = await stat(real);
  if (!info.isFile()) throw new Error(`파일이 아닙니다: ${given}`);

  const limit = asPhoto ? PHOTO_LIMIT : DOCUMENT_LIMIT;
  if (info.size > limit) {
    throw new Error(
      `파일이 너무 큽니다 (${sizeText(info.size)}). 텔레그램 봇은 ${asPhoto ? '사진을 10MB' : '파일을 50MB'}까지 보낼 수 있습니다: ${given}`,
    );
  }
  // 받는 사용자에게 보이는 파일 이름은 적은 경로의 이름입니다.
  return { file: real, name: path.basename(full) };
}

/* 메시지 매핑 */

function titleOf(text) {
  const line = text.trim().split(/\r?\n/)[0].trim();
  const chars = Array.from(line);
  return chars.length > TITLE_LENGTH ? `${chars.slice(0, TITLE_LENGTH - 1).join('')}…` : line;
}

function commandOf(value) {
  const text = filled(value)
    ?.replace(/^\//, '')
    .replace(/@[A-Za-z0-9_]*$/, '');
  if (text === undefined || text === '') return undefined;
  if (!/^[A-Za-z0-9_]+$/.test(text)) {
    throw new Error(`명령 이름에는 영문자, 숫자, _만 쓸 수 있습니다: ${String(value)}`);
  }
  return text.toLowerCase();
}

function parseCommand(text) {
  const match = /^\/([A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(text);
  if (match) return { command: match[1], args: (match[2] ?? '').trim() };
}

function attachmentOf(message) {
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    // 텔레그램은 같은 사진을 여러 크기로 줍니다.
    const area = (size) => (size.width ?? 0) * (size.height ?? 0);
    const largest = message.photo.reduce((a, b) => (area(b) > area(a) ? b : a));
    return { fileId: largest.file_id, fileType: 'photo' };
  }
  const document = message.document;
  if (typeof document?.file_id === 'string') {
    return {
      fileId: document.file_id,
      ...(typeof document.file_name === 'string' && { fileName: document.file_name }),
      fileType: 'document',
    };
  }
  return undefined;
}

function messageData(message) {
  const text =
    typeof message.text === 'string' ? message.text : typeof message.caption === 'string' ? message.caption : '';
  const attachment = attachmentOf(message);
  if (text === '' && attachment === undefined) return undefined;
  return {
    text,
    chatId: String(message.chat.id),
    from: nameOf(message.from),
    // 텔레그램의 date는 유닉스 시각(초)입니다.
    date: new Date(message.date * 1000).toISOString(),
    messageId: String(message.message_id),
    fromId: String(message.from?.id ?? ''),
    ...parseCommand(text),
    ...attachment,
  };
}

function itemTitle(data) {
  const title = titleOf(data.text);
  if (title !== '') return title;
  if (data.fileType === 'photo') return '[사진]';
  return titleOf(data.fileName ? `[문서] ${data.fileName}` : '[문서]');
}

function askedOf(state) {
  const valid =
    isObject(state) &&
    typeof state.chatId === 'string' &&
    Number.isInteger(state.messageId) &&
    typeof state.key === 'string' &&
    Array.isArray(state.choices) &&
    state.choices.every((choice) => typeof choice === 'string') &&
    typeof state.question === 'string' &&
    (state.minutes === null || typeof state.minutes === 'number') &&
    (state.deadline === null || typeof state.deadline === 'number');
  if (!valid) {
    throw new Error('묻고 기다리기의 폴링 상태가 올바르지 않아 답을 찾을 수 없습니다. ‘노드 재실행’을 선택하세요.');
  }
  return state;
}

async function findAnswer({ token, signal, read, accepts, denied }, asked) {
  const { key, choices, chatId, messageId } = asked;
  for (const { update, receivedAt } of await read()) {
    if (!choices.length) {
      const { message } = update;
      if (
        message?.reply_to_message?.message_id !== messageId ||
        String(message.chat?.id) !== chatId ||
        !accepts(message.from)
      )
        continue;
      const text = message.text ?? message.caption;
      if (filled(text)) return { answer: text, user: message.from, at: message.date * 1000 };
      continue;
    }
    const query = update.callback_query;
    if (query?.message?.message_id !== messageId || String(query.message.chat?.id) !== chatId || denied.has(query))
      continue;
    const answer = choices.find((_, index) => query.data === `${key}:${index}`);
    if (answer === undefined) continue;

    // 거절 알림만 중복을 막는다. 수락한 답은 중단 후에도 같은 폴링 상태로 다시 읽어야 한다.
    const body = { callback_query_id: query.id };
    if (!accepts(query.from)) {
      denied.add(query);
      body.text = '이 질문에 답할 권한이 없습니다.';
    }
    await optionalCall(token, 'answerCallbackQuery', body, signal);
    if (!body.text) return { answer, user: query.from, at: receivedAt };
  }
}

function closeQuestion({ token, signal }, asked, text) {
  if (!asked.choices.length) return;
  const target = { chat_id: asked.chatId, message_id: asked.messageId, reply_markup: { inline_keyboard: [] } };
  return text && text.length <= MESSAGE_LIMIT
    ? optionalCall(token, 'editMessageText', { ...target, text }, signal)
    : optionalCall(token, 'editMessageReplyMarkup', target, signal);
}

async function ask({ input, profile }, ctx) {
  const box = await inbox(profile, ctx);
  const chatId = chatOf(input, profile);
  const question = requireText(input.text, '질문', MESSAGE_LIMIT);
  const choices = listOf(input.choices);
  const minutes = typeof input.timeoutMinutes === 'number' && input.timeoutMinutes > 0 ? input.timeoutMinutes : null;
  // callback_data는 64바이트까지다. 같은 채팅의 다른 질문과 구별할 키를 붙인다.
  const key = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const buttons = choices.map((text, index) => [{ text, callback_data: `${key}:${index}` }]);
  const reply_markup = buttons.length ? { inline_keyboard: buttons } : { force_reply: true };
  const message = await callTelegram(
    box.token,
    'sendMessage',
    { chat_id: chatId, text: question, reply_markup },
    ctx.signal,
  );
  const deadline = minutes === null ? null : Date.now() + minutes * 60_000;
  const asked = { ...receipt(message, chatId), key, choices, question, minutes, deadline };
  await box.remember(asked);
  return asked;
}

async function poll({ state, profile }, ctx) {
  const asked = askedOf(state);
  const box = await inbox(profile, ctx);
  // 질문 전송과 저장 사이에 앱이 종료된 경우도 다시 기록한다.
  await box.remember(asked);
  let found;
  try {
    found = await findAnswer(box, asked);
  } catch (error) {
    if (isAbort(error, ctx.signal) || !error?.temporary) throw error;
  }
  if (found) {
    const { answer, user, at } = found;
    const from = nameOf(user);
    const fromId = String(user.id ?? '');
    const who = user.username ? `@${user.username}` : from || fromId;
    await closeQuestion(box, asked, `${asked.question}\n\n→ ${answer} (${who})`);
    return { done: true, result: { answer, from, fromId, answeredAt: new Date(at).toISOString() } };
  }
  if (asked.deadline !== null && Date.now() >= asked.deadline) {
    await closeQuestion(box, asked);
    throw new Error(`${asked.minutes}분 동안 답이 없었습니다.`);
  }
  return { done: false };
}

async function items({ params, profile }, ctx) {
  const chatId = filled(params.chatId);
  const command = commandOf(params.command);
  const box = await inbox(profile, ctx);
  const result = [];
  // 어느 항목이 새것인지는 앱이 항목 ID로 판단한다 (AX-35).
  for (const { update } of await box.read()) {
    const { message } = update;
    if (!box.accepts(message?.from) || box.isReply(message)) continue;
    if (chatId !== undefined && String(message.chat?.id) !== chatId) continue;
    const data = messageData(message);
    if (!data || (command !== undefined && data.command?.toLowerCase() !== command)) continue;
    result.push({ id: String(update.update_id), title: itemTitle(data), data });
  }
  return result;
}

async function sendMessage({ token, chatId, input, signal }) {
  const text = requireText(input.text, '보낼 내용');
  const first = await sendText(token, chatId, text, input, signal);
  return receipt(first, chatId);
}

async function sendFile({ token, chatId, input, signal, task }) {
  const asPhoto = input.photo === true;
  const silent = input.silent === true;
  const { file, name } = await workspaceFile(task?.workspace, input.path, asPhoto);
  const caption = filled(input.caption) ? input.caption : undefined;
  const inline = caption && caption.length <= CAPTION_LIMIT;
  const form = new FormData();
  form.append('chat_id', chatId);
  if (inline) form.append('caption', caption);
  if (silent) form.append('disable_notification', 'true');
  const bytes = await readFile(file, { signal });
  form.append(asPhoto ? 'photo' : 'document', new Blob([bytes]), name);
  const message = await callTelegram(token, asPhoto ? 'sendPhoto' : 'sendDocument', form, signal);
  if (caption && !inline) await sendText(token, chatId, caption, { silent }, signal);
  return receipt(message, chatId);
}

async function editMessage({ token, chatId, input, signal }) {
  const messageId = messageIdOf(input.messageId, '고칠 메시지 ID');
  if (messageId === undefined) throw new Error('고칠 메시지 ID가 비어 있습니다.');
  const text = requireText(input.text, '고칠 내용', MESSAGE_LIMIT);
  const body = { chat_id: chatId, message_id: messageId, text };
  if (input.format === 'html') body.parse_mode = 'HTML';
  try {
    await callTelegram(token, 'editMessageText', body, signal);
  } catch (error) {
    // 이미 같은 문구면 편집 목적을 달성했다.
    if (isAbort(error, signal) || !/message is not modified/i.test(error?.message ?? '')) throw error;
  }
}

// 번역 키와 JSON Schema를 같은 필드 목록에서 만든다. 출력 필드는 기본적으로 제목만 가진다.
function label(key) {
  return { name: `%${key}.name%`, description: `%${key}.description%` };
}
function field(key, type = 'string') {
  return { type, title: `%${key}.title%`, description: `%${key}.description%` };
}
function fields(prefix, names) {
  return Object.fromEntries(names.map((name) => [name, field(`${prefix}.${name}`)]));
}
function schema(properties, required) {
  return required ? { type: 'object', properties, required } : { type: 'object', properties };
}
function output(prefix, required, more = {}) {
  const props = required.map((name) => [name, { type: 'string', title: `%${prefix}.${name}.title%` }]);
  return schema({ ...Object.fromEntries(props), ...more }, required);
}
const common = {
  chatId: field('shared.chat-input'),
  format: { ...field('shared.format-input'), enum: ['text', 'html'] },
  silent: field('shared.silent-input', 'boolean'),
};
const sent = output('shared.sent-output', ['messageId', 'chatId'], {
  messageId: { type: 'number', title: '%shared.sent-output.messageId.title%' },
});

function receipt(message, chatId) {
  return { messageId: message.message_id, chatId: String(message.chat?.id ?? chatId) };
}

function node(name, keys, required, extra = {}) {
  const prefix = `node.${name}`;
  const properties = Object.fromEntries(
    keys.map((key) => [key, extra[key] ?? common[key] ?? field(`${prefix}.input.${key}`)]),
  );
  return { ...label(prefix), profile: 'bot', input: schema(properties, required) };
}

function send(action) {
  return async ({ input, profile }, { task, signal }) =>
    action({ token: tokenOf(profile), chatId: chatOf(input, profile), input, signal, task });
}

function button(key, action) {
  const prefix = `detail.${key}`;
  return {
    kind: 'button',
    text: `%${prefix}%`,
    success: `%${prefix}.success%`,
    failure: `%${prefix}.failure%`,
    async execute({ profile, signal }) {
      const token = tokenOf(profile);
      botIdOf(token);
      return action(token, signal, profile);
    },
  };
}

const bot = {
  ...label('profile.bot'),
  details: {
    guide: { kind: 'label', text: '%detail.guide%' },
    'check-bot': button('check', async (token, signal) => {
      const me = await callTelegram(token, 'getMe', {}, signal);
      if (!me?.id) throw new Error('봇 정보를 확인하지 못했습니다.');
    }),
    'test-message': button('send', async (token, signal, profile) => {
      const chatId = requireText(profile.chatId, '채팅 ID').trim();
      const test = await sendText(token, chatId, 'yes-chef · Telegram connection test', { silent: true }, signal);
      if (!test?.message_id) throw new Error('보낸 메시지를 확인하지 못했습니다.');
    }),
  },
  schema: schema(
    {
      botToken: { ...field('profile.bot.schema.botToken'), format: 'password' },
      ...fields('profile.bot.schema', ['chatId', 'allowedUsers']),
    },
    ['botToken'],
  ),
};

const source = 'source.new-messages';
const result = `${source}.output`;
const newMessages = {
  ...label(source),
  profile: 'bot',
  params: schema(fields(`${source}.params`, ['chatId', 'command'])),
  output: output(result, ['text', 'chatId', 'from', 'date', 'messageId', 'fromId'], {
    ...fields(result, ['command', 'args', 'fileId', 'fileName']),
    fileType: { ...field(`${result}.fileType`), enum: ['photo', 'document'] },
  }),
  items,
};

export default {
  profiles: { bot },
  nodes: {
    'send-message': {
      ...node('send-message', ['text', 'chatId', 'format', 'silent', 'replyTo'], ['text']),
      output: sent,
      execute: send(sendMessage),
    },
    'send-file': {
      ...node('send-file', ['path', 'caption', 'chatId', 'photo', 'silent'], ['path'], {
        photo: field('node.send-file.input.photo', 'boolean'),
      }),
      output: sent,
      execute: send(sendFile),
    },
    'edit-message': {
      ...node('edit-message', ['messageId', 'text', 'chatId', 'format'], ['messageId', 'text']),
      execute: send(editMessage),
    },
    ask: {
      ...node('ask', ['text', 'choices', 'chatId', 'timeoutMinutes'], ['text'], {
        timeoutMinutes: { ...field('node.ask.input.timeoutMinutes', 'number'), exclusiveMinimum: 0 },
      }),
      output: output('node.ask.output', ['answer', 'from', 'fromId', 'answeredAt']),
      pollIntervalSeconds: 2,
      execute: ask,
      poll,
    },
  },
  sources: { 'new-messages': newMessages },
};
