import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced, eventSource, event_types } from '../../../../script.js';

const MODULE = 'next_turn';
const DEFAULT_PRESET_ID = '__default__';
const DEFAULT_PROMPT = `(OOC: There is no new IC input from the user this turn. Continue the narrative naturally from the character's last response. Do not repeat or summarize the previous user input or character response.)`;
const POSITIONS = ['end', 'before_prefill', 'after_char'];
const DEFAULT_POSITION = 'before_prefill';
const CLICK_TIMEOUT_MS = 10000;
const ENTER_SEND_WINDOW_MS = 1500;
const SEND_DEDUPE_MS = 400;
const DEFAULTS = { enabled: true, prompt: '', position: 'before_prefill', presets: [], activePreset: '', customPrompt: '', defaultSeeded: false };

/* ---------- 설정 ---------- */
function settings() {
    if (!extension_settings[MODULE]) extension_settings[MODULE] = {};
    const s = extension_settings[MODULE];
    migrateLegacySettings(s);
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (!Object.prototype.hasOwnProperty.call(s, k)) s[k] = Array.isArray(v) ? [] : v;
    }
    seedDefaultPreset(s);
    return s;
}

/** 구버전 설정(프롬프트 한 칸만 있던 시절)을 새 구조(customPrompt + 저장 항목)로 옮긴다. */
function migrateLegacySettings(s) {
    if (typeof s.customPrompt === 'string') return;
    const legacyPrompt = typeof s.prompt === 'string' ? s.prompt : '';
    const legacyActive = typeof s.activePreset === 'string' ? s.activePreset : '';
    s.customPrompt = '';
    if (legacyActive !== '') return;
    if (legacyPrompt === DEFAULT_PROMPT) {
        s.activePreset = DEFAULT_PRESET_ID; // 예전 기본값을 쓰던 사람은 '기본'을 고른 상태로 이어 간다
    } else if (legacyPrompt.trim() !== '') {
        s.customPrompt = legacyPrompt; // 직접 써 둔 내용은 직접 입력 칸으로 옮긴다
    }
}

/* ---------- 프롬프트 저장 항목 (추가 / 선택 / 저장 / 삭제) ---------- */
const isValidPreset = (p) => !!p && typeof p.id === 'string' && typeof p.name === 'string' && typeof p.text === 'string';

/** 처음 한 번만 '기본'을 저장 목록에 넣어 둔다. 이미 있으면 그 항목을 이어 쓰고, 지운 뒤에는 다시 넣지 않는다. */
function seedDefaultPreset(s) {
    if (s.defaultSeeded === true) return;
    if (!Array.isArray(s.presets)) s.presets = [];
    let def = s.presets.find((p) => isValidPreset(p) && p.name === '기본');
    if (!def) {
        // 예전 기본의 id(__default__)를 그대로 써야 저장돼 있던 activePreset(__default__)이 그대로 이어진다.
        def = { id: DEFAULT_PRESET_ID, name: '기본', text: DEFAULT_PROMPT, position: DEFAULT_POSITION };
        s.presets.unshift(def);
    }
    const wasDefaultSelected = s.activePreset === DEFAULT_PRESET_ID;
    const noSavedPrompt = s.activePreset === '' && String(s.prompt || '') === '' && String(s.customPrompt || '') === '';
    if (wasDefaultSelected || noSavedPrompt) {
        s.activePreset = def.id;
        s.prompt = def.text;
        s.position = POSITIONS.includes(def.position) ? def.position : DEFAULT_POSITION;
    }
    s.defaultSeeded = true;
    saveSettingsDebounced();
}

function cleanPresets() {
    const s = settings();
    if (!POSITIONS.includes(s.position)) s.position = DEFAULT_POSITION;
    s.presets = Array.isArray(s.presets) ? s.presets.filter(isValidPreset) : [];
    const active = typeof s.activePreset === 'string' ? s.presets.find((p) => p.id === s.activePreset) : null;
    if (active) {
        s.prompt = active.text;
        if (typeof active.position === 'string' && POSITIONS.includes(active.position)) s.position = active.position;
    } else {
        s.activePreset = '';
        s.prompt = s.customPrompt;
    }
}

function newId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

/** 같은 이름이 있으면 덮어쓰고, 없으면 새로 만든다. 저장한 프리셋을 선택 상태로 둔다. 주입 위치도 프리셋에 함께 저장한다. */
function upsertPreset(name, text, position) {
    const s = settings();
    const pos = POSITIONS.includes(position) ? position : 'before_prefill';
    let p = s.presets.find((x) => x.name === name);
    if (p) {
        p.text = text;
        p.position = pos;
    } else {
        p = { id: newId(), name, text, position: pos };
        s.presets.push(p);
    }
    s.activePreset = p.id;
    s.prompt = p.text;
    return p;
}

function removePreset(id) {
    const s = settings();
    s.presets = s.presets.filter((p) => p.id !== id);
    if (s.activePreset === id) {
        s.activePreset = '';
        s.customPrompt = '';
        s.prompt = '';
        s.position = DEFAULT_POSITION;
    }
}

/** 드롭다운 항목을 선택하고 그 내용을 현재 프롬프트로 쓴다. 저장한 항목이면 저장된 주입 위치도 함께 되살린다. 직접 입력이면 빈칸으로 비우고 주입 위치를 기본값으로 되돌린다. */
function applyPreset(id) {
    const s = settings();
    const p = s.presets.find((x) => x.id === id) || null;
    if (p) {
        s.activePreset = p.id;
        s.prompt = p.text;
        if (typeof p.position === 'string' && POSITIONS.includes(p.position)) s.position = p.position;
        return p.text;
    }
    s.activePreset = '';
    s.customPrompt = '';
    s.prompt = '';
    s.position = DEFAULT_POSITION;
    return '';
}

/* ---------- 실행 기록 (메모리 전용) ----------
 * 요청 하나(전송 버튼 클릭 또는 생성 요청)가 블록 하나가 된다.
 *
 *   #3 15:02:58  전송 버튼 클릭 (빈 입력)
 *     요청: normal · openai · 메시지 9개 · 클릭 유효
 *     마지막: 캐릭터 Ghost
 *     → 주입함: 맨 끝 (6/6번째), 같은 문장 0→1회
 *     확인: 최종 전송본에 포함 (문장 1회, 마지막 등장 6/6번째, 맨 끝 역할 user)
 *     끝 15:03:20 (22초)
 *
 * 오류는 "! 오류"로 시작하고, 문제가 있는 확인 결과는 "! 확인"으로 시작한다.
 */
const MAX_ENTRIES = 80;
const logEntries = [];  // { no, time, head, lines, startMs }  (no가 null이면 한 줄짜리 알림)
let logOpen = false;
let reqSeq = 0;
let activeEntry = null; // 지금 이어 적고 있는 요청 블록
let clickEntry = null;  // 전송 버튼 클릭 때 만든 블록 { entry, time } (이어지는 생성 요청이 이어 적는다)

function timestamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function renderText() {
    const out = [];
    let prevReq = false;
    for (const e of logEntries) {
        if (e.no === null) {
            if (prevReq) out.push('');
            out.push(`${e.time}  ${e.head}`);
            prevReq = false;
        } else {
            if (out.length) out.push('');
            out.push(`#${e.no} ${e.time}  ${e.head}`);
            for (const l of e.lines) out.push(`  ${l}`);
            prevReq = true;
        }
    }
    return out.join('\n');
}

function renderLog() {
    const el = document.getElementById('nt_log_text');
    if (!el) return;
    el.value = logEntries.length ? renderText() : '아직 기록이 없습니다.';
    el.scrollTop = el.scrollHeight;
}

function pushEntry(entry) {
    logEntries.push(entry);
    while (logEntries.length > MAX_ENTRIES) logEntries.shift();
    return entry;
}

/** 새 요청 블록을 만들고 이어 적을 블록으로 지정한다. */
function newRequestEntry(head) {
    reqSeq += 1;
    const entry = pushEntry({ no: reqSeq, time: timestamp(), head, lines: [], startMs: Date.now() });
    activeEntry = entry;
    if (logOpen) renderLog();
    return entry;
}

/** 특정 블록에 한 줄 덧붙인다. */
function logTo(entry, msg) {
    entry.lines.push(msg);
    if (logOpen) renderLog();
}

/** 한 줄짜리 알림 (요청과 상관없는 일) */
function logNote(msg) {
    pushEntry({ no: null, time: timestamp(), head: msg, lines: [], startMs: Date.now() });
    if (logOpen) renderLog();
}

/** 진행 중인 요청 블록에 한 줄 덧붙인다. 진행 중인 블록이 없으면 한 줄 알림으로 남긴다. */
function log(msg) {
    if (activeEntry) logTo(activeEntry, msg);
    else logNote(msg);
}

/** 진행 중인 요청 블록을 마무리한다. */
function endActive(label) {
    if (activeEntry) {
        const sec = Math.round((Date.now() - activeEntry.startMs) / 1000);
        logTo(activeEntry, `${label} ${timestamp()} (${sec}초)`);
        activeEntry = null;
    }
}

async function copyLog() {
    if (!logEntries.length) {
        toastr.info('아직 기록이 없습니다.');
        return;
    }
    const text = renderText();
    try {
        await navigator.clipboard.writeText(text);
        toastr.success('실행 기록을 복사했습니다.');
        return;
    } catch (e) { /* 선택 복사로 대체 */ }
    try {
        const el = document.getElementById('nt_log_text');
        el.focus();
        el.select();
        el.setSelectionRange(0, el.value.length);
        if (document.execCommand('copy')) {
            toastr.success('실행 기록을 복사했습니다.');
            return;
        }
    } catch (e) { /* 아래 안내 */ }
    toastr.warning('자동 복사에 실패했습니다. 기록 칸을 길게 눌러 직접 복사하세요.');
}

/* ---------- 오류 기록: 한글 설명 + 브라우저 원문 + 위치(스택 앞부분) ---------- */
function stackHead(err, count = 3) {
    const raw = err && err.stack ? String(err.stack).split('\n') : [];
    const msg = err && err.message ? String(err.message) : '';
    const lines = raw.map((s) => s.trim()).filter(Boolean);
    // Chrome 계열은 첫 줄이 "Error: 메시지"라서 건너뛴다. (Safari/Firefox는 첫 줄부터 위치)
    if (lines.length && msg && lines[0].includes(msg)) lines.shift();
    return lines.slice(0, count).map((s) => s.split(location.origin).join('')).join(' | ');
}

function reportError(err, what = '알 수 없는 단계') {
    console.error('[Next Turn]', err);
    const name = err && err.name ? err.name : 'Error';
    const msg = err && err.message ? err.message : String(err);
    log(`! 오류: ${what} 중 문제 발생 → ${name}: ${msg}`);
    const where = stackHead(err);
    if (where) log(`  위치: ${where}`);
}

/* ---------- 요청 상태 (요청 단위 임시 데이터) ---------- */
let pendingClick = null; // { time, timer }
let request = null;      // { type, skip, injected, verified, text, before }
const groupRound = { active: false, valid: false, early: false };

function clearPending() {
    if (pendingClick) {
        clearTimeout(pendingClick.timer);
        pendingClick = null;
    }
}

function skip(reason) {
    if (request) request.skip = true;
    log(`→ 주입 안 함: ${reason}`);
}

/** 채팅 메시지를 기록용 한 줄로 설명한다. */
function describeMsg(m) {
    if (!m) return '없음';
    const who = m.is_system ? '시스템' : m.is_user ? '유저' : '캐릭터';
    return m.name ? `${who} ${m.name}` : who;
}

/* ---------- 메시지 속 문장 세기 ---------- */
function contentTexts(m) {
    if (!m) return [];
    if (typeof m.content === 'string') return [m.content];
    if (Array.isArray(m.content)) {
        return m.content.filter((p) => p && typeof p.text === 'string').map((p) => p.text);
    }
    return [];
}
function countIn(m, text) {
    let n = 0;
    for (const t of contentTexts(m)) n += t.split(text).length - 1;
    return n;
}
function countAll(messages, text) {
    return messages.reduce((n, m) => n + countIn(m, text), 0);
}
function lastIndexWith(messages, text) {
    for (let i = messages.length - 1; i >= 0; i--) {
        if (countIn(messages[i], text) > 0) return i;
    }
    return -1;
}

/** 공백을 하나로 줄여서 비교한다. (프롬프트로 바뀌면서 줄바꿈/공백이 달라져도 찾기 위해) */
function norm(s) {
    return String(s ?? '').replace(/\s+/g, ' ').trim();
}

/** 채팅 메시지의 끝부분(30자)을 찾을 표식으로 쓴다. */
function snippetOf(mes) {
    return norm(mes).slice(-30);
}

/** 프롬프트 메시지 목록에서 표식이 들어 있는 가장 뒤쪽 메시지의 위치를 찾는다. 없으면 -1. */
function findMessageIndex(messages, snip) {
    if (!snip) return -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (contentTexts(messages[i]).some((t) => norm(t).includes(snip))) return i;
    }
    return -1;
}

/** 메시지 목록에서 캐릭터 마지막 메시지(주입 기준점)를 찾는다. 없으면 -1. onPromptReady·onSettingsReady 공용. */
function findAnchorIndex(messages, tail) {
    for (let k = tail.length - 1; k >= 0; k--) {
        const c = tail[k];
        if (!c || !c.snip || c.is_user || c.is_system) continue;
        const i = findMessageIndex(messages, c.snip);
        if (i >= 0) return i;
    }
    return -1;
}

/**
 * 주입 위치를 정한다.
 *  - end            : 프롬프트 맨 끝
 *  - before_prefill : 캐릭터 마지막 메시지 뒤에 이어지는 "맨 끝 assistant 메시지"를 프리필로 보고 그 앞
 *  - after_char     : 캐릭터 마지막 메시지 바로 뒤
 * 캐릭터 마지막 메시지를 프롬프트에서 못 찾으면(anchorIdx < 0) 맨 끝으로 대신한다.
 */
function choosePosition(mode, chat, anchorIdx) {
    const end = chat.length;
    const notFound = '맨 끝 (캐릭터 마지막 메시지를 프롬프트에서 찾지 못함)';
    if (mode === 'after_char') {
        if (anchorIdx < 0) return { at: end, how: notFound };
        return { at: anchorIdx + 1, how: '캐릭터 마지막 메시지 바로 뒤' };
    }
    if (mode === 'before_prefill') {
        if (anchorIdx < 0) return { at: end, how: notFound };
        let at = end;
        while (at - 1 > anchorIdx && chat[at - 1] && chat[at - 1].role === 'assistant') at--;
        if (at === end) return { at: end, how: '맨 끝 (프리필 없음)' };
        return { at, how: `프리필 ${end - at}개 앞` };
    }
    return { at: end, how: '맨 끝' };
}

/* ---------- 전송 감지 (입력창이 비워지기 전에 캡처) ---------- */
let enterSend = null;   // { time, empty } Enter 키로 보낸 전송 후보 (모바일 줄바꿈 Enter는 생성이 시작될 때만 인정한다)
let lastClickAt = 0;

/** 실제로 보내는 동작(전송 버튼 클릭)을 기록한다. 빈 입력이면 대기 타이머를 걸어 둔다. */
function recordSend(head) {
    const textarea = document.getElementById('send_textarea');
    const text = String(textarea ? textarea.value : '').trim();
    const empty = text === '';
    clearPending();
    const entry = newRequestEntry(`${head} (${empty ? '빈 입력' : '입력 있음'})`);
    clickEntry = { entry, time: Date.now() };
    if (empty) {
        const timer = setTimeout(() => {
            if (pendingClick && pendingClick.timer === timer) {
                pendingClick = null;
                logTo(entry, `! 대기 시간 초과: 클릭 후 ${CLICK_TIMEOUT_MS / 1000}초 안에 생성 요청이 오지 않음`);
                if (clickEntry && clickEntry.entry === entry) clickEntry = null;
                if (activeEntry === entry) activeEntry = null;
            }
        }, CLICK_TIMEOUT_MS);
        pendingClick = { time: Date.now(), timer };
    } else {
        activeEntry = null; // 내용이 있는 전송은 주입 대상이 아님. 이어지는 생성 요청이 이 블록에 이어 적는다.
    }
}

function onDocumentClick(e) {
    const btn = e.target instanceof Element ? e.target.closest('#send_but') : null;
    if (!btn) return;
    try {
        const now = Date.now();
        // 같은 전송이 Enter 키와 클릭으로 겹쳐 들어오면 한 번만 기록한다.
        if (enterSend && now - enterSend.time < SEND_DEDUPE_MS) return;
        lastClickAt = now;
        recordSend('전송 버튼 클릭');
    } catch (err) {
        reportError(err, '전송 버튼 클릭 감지');
    }
}

function onDocumentKeydown(e) {
    try {
        if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
        const target = e.target;
        if (!target || target.id !== 'send_textarea') return;
        const now = Date.now();
        // 같은 전송이 클릭과 Enter로 겹쳐 들어오면 한 번만 기록한다.
        if (now - lastClickAt < SEND_DEDUPE_MS) return;
        const text = String(target.value || '').trim();
        // 여기서는 후보만 적어 둔다. (입력창 Enter가 전송이 아니라 줄바꿈일 때 기록이 남지 않도록)
        enterSend = { time: now, empty: text === '' };
    } catch (err) {
        reportError(err, 'Enter 키 전송 감지');
    }
}

/* ---------- 생성 요청 도착 ---------- */
function onGenerationStarted(type, params, dryRun) {
    try {
        if (dryRun === true) return;
        const t = type || 'normal';
        const ctx = getContext();
        const chat = ctx.chat || [];
        // 끝에 붙은 숨김(is_system) 메시지는 건너뛰고 보이는 마지막 메시지를 찾는다.
        let lastVisibleIdx = -1;
        for (let i = chat.length - 1; i >= 0; i--) {
            if (chat[i] && chat[i].is_system) continue;
            lastVisibleIdx = i;
            break;
        }
        const lastVisible = lastVisibleIdx >= 0 ? chat[lastVisibleIdx] : null;
        const hiddenCount = lastVisibleIdx >= 0 ? chat.length - 1 - lastVisibleIdx : chat.length;
        const api = ctx.mainApi;
        const now = Date.now();

        // 진행 중인 요청에 끼어든 생성(quiet 등)은 그 요청의 블록을 뺏지 않는다.
        // 다시 생성·스와이프·이어 쓰기·대신 말하기가 남아 있던 요청에 끼어들면 그 요청을 버리고, 새 요청의 건너뛰기 경로로 간다.
        if (['regenerate', 'swipe', 'continue', 'impersonate'].includes(t)) request = null;
        if (request && t !== 'normal') {
            if (t === 'quiet') request.quietPending = true;
            logNote(`생성 요청 (${t}) 끼어듦 · 주입 안 함 (다른 요청이 진행 중)`);
            return;
        }

        const clickValid = !!(pendingClick && now - pendingClick.time <= CLICK_TIMEOUT_MS);
        const clickSend = t === 'normal' && clickEntry && now - clickEntry.time <= CLICK_TIMEOUT_MS ? clickEntry : null;
        const enter = t === 'normal' && enterSend && now - enterSend.time <= ENTER_SEND_WINDOW_MS ? enterSend : null;
        const isGroup = !!ctx.groupId || groupRound.active || groupRound.early;

        // 요청 블록: 빈 입력 전송으로 시작된 일반 요청은 그 전송 때 만든 블록에 이어 적고, 아니면 새 블록을 만든다.
        let emptySend = false;
        if (clickSend) {
            activeEntry = clickSend.entry;
            clickEntry = null;
            emptySend = clickValid;
        } else if (enter) {
            newRequestEntry(`Enter 키 전송 (${enter.empty ? '빈 입력' : '입력 있음'})`);
            emptySend = enter.empty;
        } else {
            newRequestEntry(`생성 요청 (${t})`);
        }
        const entry = activeEntry;
        if (t === 'normal') enterSend = null;

        // 빈 입력 전송 판정. 클릭 기록은 일반 전송 요청만 소모한다.
        let valid = false;
        if (t === 'normal') {
            const hadPending = !!pendingClick;
            valid = emptySend || (hadPending && clickValid);
            if (hadPending) clearPending();
            if (isGroup && (hadPending || emptySend)) {
                groupRound.valid = valid;
                if (!groupRound.active) groupRound.early = true; // 라운드 시작 이벤트가 늦게 와도 판정을 유지한다
            } else if (!hadPending && !emptySend) {
                valid = isGroup && groupRound.valid && (groupRound.active || groupRound.early);
            }
        } else if (pendingClick) {
            valid = clickValid;
            log('클릭 기록은 그대로 둠 (다른 유형 요청)');
        }

        // 기준점 탐색에 쓸 꼬리: 숨김 메시지를 뺀 마지막 보이는 메시지 2개
        const visibleTail = [];
        for (let i = chat.length - 1; i >= 0 && visibleTail.length < 2; i--) {
            if (chat[i] && chat[i].is_system) continue;
            visibleTail.unshift(chat[i]);
        }
        const tail = visibleTail.map((m) => ({
            is_user: !!(m && m.is_user),
            is_system: !!(m && m.is_system),
            snip: snippetOf(m && m.mes),
        }));
        request = { no: entry.no, entry, type: t, tail, skip: false, injected: false, verified: false, text: null, before: 0 };

        log(`요청: ${t} · ${api ?? 'API 미확인'} · 메시지 ${chat.length}개${isGroup ? ' · 그룹' : ''} · 클릭 ${valid ? '유효' : '없음'}`);
        log(`마지막: ${describeMsg(lastVisible)}${hiddenCount > 0 ? ` (숨김 ${hiddenCount}개 건너뜀)` : ''}`);

        // 빈 입력 전송(normal)일 때만 주입한다.
        // 다시 생성·스와이프(regenerate/swipe)와 그 밖의 생성 요청(quiet·impersonate·continue 등)에는 넣지 않는다.
        const s = settings();
        let reason = null;
        if (!s.enabled) reason = '비활성화';
        else if (!String(s.prompt || '').trim()) reason = '프롬프트 비어 있음';
        else if (api && api !== 'openai') reason = 'Chat Completion API가 아님';
        else if (t === 'regenerate' || t === 'swipe') reason = `빈 입력 전송이 아닌 생성 (${t === 'regenerate' ? '다시 생성' : '스와이프'})`;
        else if (t !== 'normal') reason = '일반 전송이 아닌 생성';
        else if (!valid) reason = '빈 입력 전송이 아님';
        else if (!chat.length) reason = '마지막 메시지가 없음';
        else if (!lastVisible) reason = '보이는 마지막 메시지가 없음';
        else if (lastVisible.is_user) reason = '마지막 메시지가 유저 것';
        if (reason) skip(reason);
    } catch (err) {
        reportError(err, '생성 요청 확인');
    }
}

/* ---------- 프롬프트 완성 직후: 임시 주입 ---------- */
function onPromptReady(data) {
    try {
        if (!data || data.dryRun) return;
        if (!request || request.skip) return;
        if (request.quietPending) { request.quietPending = false; return; }
        if (request.injected) {
            log('→ 주입 안 함: 이미 주입됨');
            return;
        }
        if (!Array.isArray(data.chat)) {
            skip('채팅 방식 프롬프트가 아님');
            return;
        }
        const text = String(settings().prompt || '').trim();
        if (!text) {
            skip('프롬프트 비어 있음');
            return;
        }

        // 캐릭터 마지막 메시지가 프롬프트의 어디 있는지 찾는다. (주입 위치 계산에 쓴다. onSettingsReady와 같은 탐색을 쓴다)
        const anchorIdx = findAnchorIndex(data.chat, request.tail);
        const { at, how } = choosePosition(settings().position, data.chat, anchorIdx);

        // 안전장치: 넣을 자리 바로 앞뒤에 이미 같은 문장의 유저 메시지가 있으면 건너뜀 (멀티모달 배열 포함)
        const near = [data.chat[at - 1], data.chat[at]];
        const wantText = norm(text);
        if (near.some((m) => m && m.role === 'user' && norm(contentTexts(m).join('\n')) === wantText)) {
            skip('안전장치로 건너뜀');
            return;
        }

        // 이번 요청의 임시 배열에만 추가 (채팅/메시지 객체는 건드리지 않음)
        const before = countAll(data.chat, text);
        data.chat.splice(at, 0, { role: 'user', content: text });
        request.injected = true;
        request.text = text;
        request.before = before;
        log(`→ 주입함: ${how} (${at + 1}/${data.chat.length}번째), 같은 문장 ${before}→${countAll(data.chat, text)}회`);
    } catch (err) {
        reportError(err, '프롬프트 주입');
    }
}

/* ---------- 실제 전송 직전: 최종 확인 ---------- */
function onSettingsReady(generateData) {
    try {
        if (!request || !request.injected || request.verified) return;
        request.verified = true;
        const msgs = generateData && generateData.messages;
        if (!Array.isArray(msgs)) {
            log('! 확인: 최종 메시지 목록이 배열이 아니라 확인하지 못함');
            return;
        }
        const text = request.text;
        const total = countAll(msgs, text);
        if (total > request.before) {
            const idx = lastIndexWith(msgs, text);
            const lastRole = msgs.length ? msgs[msgs.length - 1].role : '없음';
            log(`확인: 최종 전송본에 포함 (문장 ${total}회, 마지막 등장 ${idx + 1}/${msgs.length}번째, 맨 끝 역할 ${lastRole})`);
        } else {
            // data.chat 기준 인덱스는 변환 후 목록과 길이가 달라질 수 있어, 최종 목록 안에서 기준점을 다시 찾아 자리를 정한다.
            const anchorIdx = findAnchorIndex(msgs, request.tail);
            const { at, how } = choosePosition(settings().position, msgs, anchorIdx);
            msgs.splice(at, 0, { role: 'user', content: text });
            log(`! 확인: 최종 전송본에서 빠져 있어 다시 추가 (문장 ${total}→${total + 1}회, ${at + 1}/${msgs.length}번째, ${how})`);
        }
    } catch (err) {
        reportError(err, '최종 프롬프트 확인');
    }
}

/* ---------- SillyTavern 이벤트 ---------- */
function onGenerationEnded() {
    endActive('끝');
    request = null;
}
function onGenerationStopped() {
    endActive('중지');
    request = null;
}
function onChatChanged() {
    logNote('채팅 전환');
    clearPending();
    clickEntry = null;
    activeEntry = null;
    enterSend = null;
    request = null;
    groupRound.active = false;
    groupRound.valid = false;
    groupRound.early = false;
}
function onGroupStarted() {
    log('그룹 라운드 시작');
    groupRound.active = true;
    // 첫 생성 요청이 라운드 시작 이벤트보다 먼저 들어왔으면 그 판정(early)을 유지한다.
    if (groupRound.early) groupRound.early = false;
    else groupRound.valid = false;
}
function onGroupFinished() {
    log('그룹 라운드 끝');
    groupRound.active = false;
    groupRound.valid = false;
    groupRound.early = false;
}

function listen(name, fn) {
    if (!name) return;
    eventSource.on(name, (...args) => {
        try { fn(...args); } catch (err) { reportError(err, `이벤트 처리 (${name})`); }
    });
}

/* ---------- 설정 UI ---------- */
function renderPresets() {
    const sel = document.getElementById('nt_preset');
    if (!sel) return;
    const s = settings();
    sel.innerHTML = '';
    const add = (value, label) => {
        const o = document.createElement('option');
        o.value = value;
        o.textContent = label;
        sel.appendChild(o);
    };
    add('', '직접 입력');
    for (const p of s.presets) add(p.id, p.name);
    sel.value = s.activePreset;
    // 직접 입력에서는 추가만 활성 / 저장한 항목(기본 포함)에서는 셋 다 활성
    const isSaved = s.presets.some((p) => p.id === s.activePreset);
    $('#nt_add').removeClass('disabled').attr('aria-disabled', 'false');
    $('#nt_save').toggleClass('disabled', !isSaved).attr('aria-disabled', String(!isSaved));
    $('#nt_delete').toggleClass('disabled', !isSaved).attr('aria-disabled', String(!isSaved));
}

function buildUI() {
    if (document.querySelector('.nt-settings')) return;
    cleanPresets();
    const s = settings();
    const html = `
<div class="nt-settings inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
        <b><i class="fa-solid fa-arrow-right"></i> 다음 턴</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
        <div class="nt-enable-row">
            <label class="nt-enable-label" for="nt_enabled">사용</label>
            <label class="nt-switch" for="nt_enabled">
                <input type="checkbox" id="nt_enabled" role="switch" aria-label="사용">
                <span class="nt-slider"></span>
            </label>
        </div>
        <div class="nt-preset-row">
            <select id="nt_preset" class="text_pole nt-select" aria-label="저장한 프롬프트 선택"></select>
            <div id="nt_add" class="menu_button nt-icon-btn" title="새로 추가" aria-label="새로 추가"><i class="fa-solid fa-plus"></i></div>
            <div id="nt_save" class="menu_button nt-icon-btn" title="저장" aria-label="저장"><i class="fa-solid fa-floppy-disk"></i></div>
            <div id="nt_delete" class="menu_button nt-icon-btn" title="삭제" aria-label="삭제"><i class="fa-solid fa-trash"></i></div>
        </div>
        <textarea id="nt_prompt" class="text_pole nt-prompt" placeholder="빈 입력 전송 시 보낼 프롬프트를 입력하세요."></textarea>
        <div class="nt-position-row">
            <label for="nt_position">주입 위치</label>
            <select id="nt_position" class="text_pole nt-select">
                <option value="end">맨 끝</option>
                <option value="before_prefill">프리필 앞</option>
                <option value="after_char">캐릭터 메세지 뒤</option>
            </select>
        </div>
        <div class="nt-icon-row">
            <div id="nt_reset" class="menu_button nt-icon-btn" title="기본값 복원" aria-label="기본값 복원"><i class="fa-solid fa-rotate-left"></i><span>기본값</span></div>
            <div id="nt_log_btn" class="menu_button nt-icon-btn" title="실행 기록" aria-label="실행 기록"><i class="fa-solid fa-clipboard-list"></i><span>실행 기록</span></div>
        </div>
        <div id="nt_log_wrap" class="nt-log-wrap">
            <textarea id="nt_log_text" class="text_pole nt-log" readonly></textarea>
            <div class="nt-icon-row">
                <div id="nt_copy" class="menu_button nt-icon-btn" title="복사" aria-label="복사"><i class="fa-solid fa-copy"></i><span>복사</span></div>
                <div id="nt_clear" class="menu_button nt-icon-btn" title="기록 지우기" aria-label="기록 지우기"><i class="fa-solid fa-eraser"></i><span>지우기</span></div>
            </div>
        </div>
    </div>
</div>`;
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container) {
        console.warn('[Next Turn] 확장 설정 영역을 찾지 못해 UI를 추가하지 못했습니다.');
        return;
    }
    $(container).append(html);

    $('#nt_enabled').prop('checked', !!s.enabled).on('change', function () {
        settings().enabled = $(this).prop('checked');
        saveSettingsDebounced();
    });
    $('#nt_position').val(s.position).on('change', function () {
        const v = String($(this).val());
        settings().position = POSITIONS.includes(v) ? v : 'before_prefill';
        saveSettingsDebounced();
    });
    $('#nt_prompt').val(s.prompt).on('input', function () {
        const v = String($(this).val());
        const cur = settings();
        if (cur.activePreset === '') {
            cur.customPrompt = v;
        }
        // 저장한 항목을 고른 채 고친 글은 '저장'을 누르기 전까지 저장된 내용을 건드리지 않는다. (선택은 그대로 둔다)
        cur.prompt = v;
        saveSettingsDebounced();
    });
    $('#nt_reset').on('click', () => {
        const cur = settings();
        let def = cur.presets.find((p) => p.name === '기본');
        if (def && def.text === DEFAULT_PROMPT && def.position === DEFAULT_POSITION) {
            // 이미 원본 그대로: '기본'을 보고 있으면 입력칸에 남은 수정 글자만 되돌린다.
            if (cur.activePreset === def.id && (String($('#nt_prompt').val()) !== DEFAULT_PROMPT || String($('#nt_position').val()) !== DEFAULT_POSITION)) {
                cur.prompt = DEFAULT_PROMPT;
                cur.position = DEFAULT_POSITION;
                $('#nt_prompt').val(DEFAULT_PROMPT);
                $('#nt_position').val(DEFAULT_POSITION);
                saveSettingsDebounced();
                toastr.success("'기본'을 복구했습니다.");
                return;
            }
            toastr.info("'기본'이 이미 기본값 상태입니다.");
            return;
        }
        if (def) {
            def.text = DEFAULT_PROMPT;
            def.position = DEFAULT_POSITION;
            if (cur.activePreset === def.id) {
                cur.prompt = DEFAULT_PROMPT;
                cur.position = DEFAULT_POSITION;
                $('#nt_prompt').val(DEFAULT_PROMPT);
                $('#nt_position').val(DEFAULT_POSITION);
            }
            renderPresets();
            saveSettingsDebounced();
            toastr.success("'기본'을 복구했습니다.");
            return;
        }
        // '기본'이 삭제된 상태: 목록에만 다시 넣고 보고 있던 칸·선택은 그대로 둔다.
        def = { id: newId(), name: '기본', text: DEFAULT_PROMPT, position: DEFAULT_POSITION };
        cur.presets.unshift(def);
        renderPresets();
        saveSettingsDebounced();
        toastr.success("'기본'을 복구했습니다.");
    });
    $('#nt_preset').on('change', function () {
        applyPreset(String($(this).val()));
        $('#nt_prompt').val(settings().prompt);
        $('#nt_position').val(settings().position);
        renderPresets();
        saveSettingsDebounced();
    });
    $('#nt_add').on('click', () => {
        const text = String($('#nt_prompt').val()).trim();
        if (!text) {
            toastr.warning('프롬프트가 비어 있어서 저장할 수 없습니다.');
            return;
        }
        const input = window.prompt('저장할 이름을 입력하세요. (같은 이름이면 덮어씁니다)', '');
        if (input === null) return;
        const name = input.trim().slice(0, 40);
        if (!name) {
            toastr.warning('이름을 입력해 주세요.');
            return;
        }
        if (name === '직접 입력') {
            toastr.warning("'직접 입력'은 사용할 수 없는 이름입니다.");
            return;
        }
        const cur = settings();
        const other = cur.presets.find((p) => p.name === name);
        if (other && !window.confirm(`'${name}'을(를) 덮어쓸까요?`)) return;
        upsertPreset(name, text, String($('#nt_position').val()));
        renderPresets();
        saveSettingsDebounced();
        toastr.success(`'${name}' 추가했습니다.`);
    });
    $('#nt_save').on('click', () => {
        const cur = settings();
        const active = cur.presets.find((p) => p.id === cur.activePreset);
        if (!active) return;
        const text = String($('#nt_prompt').val()).trim();
        if (!text) {
            toastr.warning('프롬프트가 비어 있어서 저장할 수 없습니다.');
            return;
        }
        const pos = String($('#nt_position').val());
        active.text = text;
        active.position = POSITIONS.includes(pos) ? pos : DEFAULT_POSITION;
        cur.prompt = text;
        cur.position = active.position;
        saveSettingsDebounced();
        toastr.success(`'${active.name}' 저장했습니다.`);
    });
    $('#nt_delete').on('click', () => {
        const cur = settings();
        const active = cur.presets.find((p) => p.id === cur.activePreset);
        if (!active) return;
        if (!window.confirm(`'${active.name}'을(를) 삭제할까요?`)) return;
        removePreset(active.id);
        $('#nt_prompt').val(settings().prompt);
        $('#nt_position').val(settings().position);
        renderPresets();
        saveSettingsDebounced();
    });
    $('#nt_log_btn').on('click', () => {
        logOpen = !logOpen;
        $('#nt_log_wrap').toggle(logOpen);
        if (logOpen) renderLog();
    });
    $('#nt_copy').on('click', copyLog);
    $('#nt_clear').on('click', () => {
        logEntries.length = 0;
        activeEntry = null;
        clickEntry = null;
        if (logOpen) renderLog();
    });
    renderPresets();
}

jQuery(() => {
    try {
        settings();
        buildUI();
        document.addEventListener('click', onDocumentClick, true);
        document.addEventListener('keydown', onDocumentKeydown, true);

        listen(event_types.GENERATION_STARTED, onGenerationStarted);
        listen(event_types.CHAT_COMPLETION_PROMPT_READY, onPromptReady);
        listen(event_types.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady);
        listen(event_types.GENERATION_ENDED, onGenerationEnded);
        listen(event_types.GENERATION_STOPPED, onGenerationStopped);
        listen(event_types.CHAT_CHANGED, onChatChanged);
        listen(event_types.GROUP_WRAPPER_STARTED, onGroupStarted);
        listen(event_types.GROUP_WRAPPER_FINISHED, onGroupFinished);

        logNote('확장 로드 완료');
    } catch (err) {
        console.error('[Next Turn] 로드 실패', err);
    }
});
