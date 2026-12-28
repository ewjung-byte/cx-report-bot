const fs = require('fs');
const https = require('https');

// ── 설정 로드 ──────────────────────────────────────────
function readJson(path) {
  return JSON.parse(fs.readFileSync(path, 'utf8').replace(/^﻿/, ''));
}
function tryReadJson(p) {
  try { return readJson(p); } catch(e) { return null; }
}

// ★공유드라이브 폴더명이 정렬번호 붙어 바뀜(2026-07-24: 이태리정미소-자동화 → "4. 이태리정미소-자동화").
//   또 바뀔 수 있으니 신·구 경로 둘 다 시도 (로컬 실행용. GitHub Actions는 Drive API로 별도 조회).
const _cf  = tryReadJson('G:/공유 드라이브/4. 이태리정미소-자동화/tokens/italy.token.json')
          || tryReadJson('G:/공유 드라이브/이태리정미소-자동화/tokens/italy.token.json')
          || tryReadJson('../cafe24_token.json') || {};
const _mt  = tryReadJson('../meta_token.json') || {};
const _tg  = tryReadJson('../telegram_config.json') || {};
const _cl  = tryReadJson('../claude_api.json') || {};
const _ga  = tryReadJson('../ga4_oauth.json') || {};
const _cla = (() => { try { return fs.readFileSync('../clarity_token.txt', 'utf8').trim(); } catch(e) { return ''; } })();

async function getMemos() {
  try {
    const res = await postToAppsScript({ action: 'get_memos' }, APPS_SCRIPT_URL);
    return res.memos || [];
  } catch(e) { console.error('[메모 조회 오류]', e.message); return []; }
}

// COMPASS 은우 개인메모 — /메모로 추가한 줄("• ")만 데일리에 자동 표시 (잊지 않게)
async function getCompassMemos() {
  try {
    const res = await postToAppsScript({ action: 'get_eunwoo_memo' }, APPS_SCRIPT_URL);
    const memo = res.memo || '';
    return memo.split('\n').filter(l => l.trim().startsWith('•')).map(l => l.replace(/^•\s*/, '').trim()).filter(Boolean);
  } catch(e) { console.error('[COMPASS 메모 조회 오류]', e.message); return []; }
}

// ── 리마인드 (GAS Sheets 기반) ────────────────────────
async function getRemindersFromSheet() {
  try {
    const res = await postToAppsScript({ action: 'get_reminders' }, APPS_SCRIPT_URL);
    return res.reminders || [];
  } catch(e) { console.error('[리마인드 조회 오류]', e.message); return []; }
}

const TAGS = ['/결정', '/액션', '/아이디어', '/공유', '/광고', '/소싱', '/CS', '/운영', '/디자인'];

// 태그를 토큰 단위로 정확 매칭 (대소문자 무시). "송장/CS/봇" 부분일치 오탐 방지.
function detectTags(text) {
  const tokens = text.toLowerCase().split(/\s+/);
  return TAGS.filter(tag => {
    const t = tag.toLowerCase();
    return tokens.some(tok => tok === t || tok.replace(/[^a-z0-9가-힣/]+$/, '') === t);
  });
}

// 어제 그룹 대화를 '일일대화' 시트에서 읽기 (요약 입력)
async function getDailyMessagesFromSheet(date) {
  try {
    const res = await postToAppsScript({ action: 'get_daily_messages', date }, APPS_SCRIPT_URL);
    return res.messages || [];
  } catch(e) { console.error('[일일대화 조회 오류]', e.message); return []; }
}

async function getRecentActivities(hours = 24) {
  try {
    const res = await postToAppsScript({ action: 'get_activities', hours }, APPS_SCRIPT_URL);
    return res.activities || [];
  } catch(e) { console.error('[활동로그 조회 오류]', e.message); return []; }
}

// ── 텔레그램 getUpdates → 일일대화·태그·리마인드 GAS 저장 ────────
async function processTelegramMessages() {
  try {
    let lastUpdateId = 0;
    try {
      const data = JSON.parse(require('fs').readFileSync('./last_update_id.json', 'utf8'));
      lastUpdateId = data.id || 0;
    } catch(e) {}

    const offset = lastUpdateId ? lastUpdateId + 1 : 0;
    const res = await fetchJson(`https://api.telegram.org/bot${TG_TOKEN}/getUpdates?offset=${offset}&limit=100&allowed_updates=%5B%22message%22%5D`);
    if (!res.ok || !res.result.length) return { messages: [] };

    const messages = [];
    const dailyMsgs = [];
    const remindersToAdd = [];
    const remindersDone = [];
    let newLastId = lastUpdateId;

    for (const update of res.result) {
      newLastId = Math.max(newLastId, update.update_id);
      const msg = update.message;
      if (!msg || !msg.text) continue;
      if (String(msg.chat.id) !== String(GROUP_CHAT_ID)) continue;

      const text = msg.text.trim();
      const from = msg.from || {};
      const sender = from.first_name ? from.first_name + (from.last_name ? ' ' + from.last_name : '') : '알수없음';
      const isBot = !!from.is_bot;
      const kst = new Date(msg.date * 1000 + 9 * 3600 * 1000);
      const dateStr = kst.toISOString().split('T')[0];
      const timeStr = kst.toISOString().slice(11, 16);

      messages.push({ time: timeStr, sender, isBot, text, date: dateStr });

      const addMatch = text.match(/^\/추가\s+([\s\S]+)/);
      if (addMatch) { remindersToAdd.push({ text: addMatch[1].trim(), sender, date: dateStr }); continue; }
      const doneMatch = text.match(/^\/완료\s+(.+)/);
      if (doneMatch) { remindersDone.push(...doneMatch[1].trim().split(/\s+/)); continue; }

      dailyMsgs.push({ date: dateStr, time: timeStr, sender, isBot, text });

      const foundTags = detectTags(text);
      if (foundTags.length > 0) {
        await postToAppsScript({ action: 'save_tagged', date: dateStr, time: timeStr, sender, tags: foundTags.join(', '), text }, APPS_SCRIPT_URL)
          .catch(e => console.error('[태그저장 오류]', e.message));
      }
    }

    if (dailyMsgs.length > 0) {
      await postToAppsScript({ action: 'save_daily', messages: dailyMsgs }, APPS_SCRIPT_URL).catch(() => {});
    }
    for (const r of remindersToAdd) {
      await postToAppsScript({ action: 'add_reminder', ...r }, APPS_SCRIPT_URL).catch(() => {});
    }
    if (remindersDone.length > 0) {
      await postToAppsScript({ action: 'update_reminder_done', ids: remindersDone, texts: remindersDone }, APPS_SCRIPT_URL).catch(() => {});
    }

    require('fs').writeFileSync('./last_update_id.json', JSON.stringify({ id: newLastId }), 'utf8');
    return { messages };
  } catch(e) { console.error('[메시지 처리 오류]', e.message); return { messages: [] }; }
}

// ── 회의록 자동화 ──────────────────────────────────────
function postToAppsScript(data, url) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(data);
    const u = new URL(url);
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
        // GAS는 doPost 실행 후 302로 응답을 전달 → GET으로 받아야 JSON 정상 수신
        res.resume();
        https.get(res.headers.location, (r) => {
          r.setEncoding('utf8'); // 한글 청크 경계 깨짐 방지
          let d = ''; r.on('data', c => d += c);
          r.on('end', () => { try { resolve(JSON.parse(d)); } catch(e) { resolve({ ok: true }); } });
        }).on('error', reject);
        return;
      }
      res.setEncoding('utf8');
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch(e) { resolve({ ok: true }); } });
    });
    req.on('error', reject); req.write(body); req.end();
  });
}

async function saveMeetingNotes(messages, date) {
  if (!messages.length) return;
  const convo = messages.map(m => `[${m.time}] ${m.sender}${m.isBot ? '(봇)' : ''}: ${m.text}`).join('\n');
  const prompt = `다음은 ${date} 송마망 팀 텔레그램 그룹 대화야.
의미 있는 업무 논의가 있으면 회의록 형식으로 JSON 출력해줘.
잡담만 있거나 내용이 없으면 null 반환.

대화:
${convo}

출력 형식 (JSON만, 설명 없이):
{
  "title": "주요 논의 제목",
  "participants": "참석자 이름들 (쉼표 구분)",
  "agenda": "주요 안건 (줄바꿈 구분)",
  "decisions": "결정 사항 (줄바꿈 구분, 없으면 빈문자열)",
  "actions": "액션 아이템 (줄바꿈 구분, 없으면 빈문자열)",
  "assignee": "담당자",
  "notes": "기타 메모"
}`;

  try {
    const body = JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 1000, messages: [{ role: 'user', content: prompt }] });
    const raw = await new Promise((resolve, reject) => {
      const req = https.request({ hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST', headers: { 'x-api-key': CLAUDE_API_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
        res.setEncoding('utf8');
        let d = ''; res.on('data', c => d += c); res.on('end', () => { try { const j = JSON.parse(d); aiUse('회의록', j); resolve(j); } catch (e) { reject(e); } });
      });
      req.on('error', reject); req.write(body); req.end();
    });
    const text = raw.content?.[0]?.text?.trim();
    if (!text || text === 'null') { console.log('[회의록] 업무 내용 없음, 스킵'); return; }
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return;
    const notes = JSON.parse(jsonMatch[0]);
    await postToAppsScript({ date, status: '🟡 진행중', ...notes }, APPS_SCRIPT_URL);
    console.log('[회의록] 시트 저장 완료:', notes.title);
    const tgSummary = `📋 <b>어제 요약</b> · ${date}
<b>${notes.title}</b> · 👥 ${notes.participants}${notes.agenda ? `\n📌 ${notes.agenda}` : ''}${notes.decisions ? `\n✅ ${notes.decisions}` : ''}${notes.actions ? `\n🎯 ${notes.actions}` : ''}${notes.notes ? `\n💬 ${notes.notes}` : ''}`;
    await sendTelegramGroup(tgSummary);
    console.log('[회의록] 단톡방 발송 완료');
  } catch(e) { console.error('[회의록] 오류:', e.message); }
}

const CAFE24_BASE        = 'https://italyjungmiso.cafe24api.com/api/v2/admin/';
let   CAFE24_ACCESS_TOKEN = (_cf.access_token || '').trim();
const CAFE24_API_VERSION = '2025-12-01';
const CAFE24_CLIENT_ID   = 'Vv3AL9nXIZ9uDs0f8CXrHA';
const META_TOKEN         = (process.env.META_ACCESS_TOKEN || _mt.access_token    || '').trim();
const META_AD_ACCOUNT    = (process.env.META_AD_ACCOUNT   || _mt.ad_account_id   || '').toString().trim();
const TG_TOKEN           = (process.env.TG_BOT_TOKEN      || _tg.bot_token       || '').trim();
const TG_CHAT_ID         = (process.env.TG_CHAT_ID        || _tg.chat_id         || '').toString().trim();
// 은우 개인 DM = 자비스봇(2026-11-05 T282 · 은우 「은우봇으로 오는 것들 다 자비스봇으로」) — 시크릿 JARVIS_BOT_TOKEN 없으면 예전처럼 은우봇
//   단추 달린 DM 은 자비스 수신기가 그 단추를 받게 될 때까지(T283) 은우봇 그대로 → 그때 DM_BUTTONS_TO_JARVIS = true
const DM_TOKEN           = (process.env.JARVIS_BOT_TOKEN  || '').trim() || TG_TOKEN;
const DM_BUTTONS_TO_JARVIS = true;   // 11/5 T283 자비스 수신기가 dzc·uxc·ux·cxa·work·memo 단추를 GAS cx_callback 으로 넘김(@194)
// ★AI 분석 OFF (2026-07-28 은우 C안) — 봇 API 크레딧 소진(3달 무료분 소진, Max 구독과 별개).
//   AI가 쓰던 문단(🤖CX 판단·🎯CX 관리자 분석·디자인 케이스 생성)만 끄고, 숫자·발송·시트는 그대로.
//   분석은 은우가 클로드 창에서 실데이터 까며 함(품질↑·추가비용 0).
//   ★되살리려면: 크레딧 충전 후 AI_ANALYSIS_ON=1 환경변수(GitHub 시크릿)만 추가하면 됨.
const AI_ANALYSIS_ON     = process.env.AI_ANALYSIS_ON === '1';
const CLAUDE_API_KEY     = AI_ANALYSIS_ON ? (process.env.CLAUDE_API_KEY || _cl.api_key || '').trim() : '';
const CLAUDE_MODEL       = (process.env.CLAUDE_MODEL      || _cl.model           || 'claude-sonnet-4-6').trim();
const CLARITY_PROJECT_ID = 'vzm43te29q';
const clarityToken       = (process.env.CLARITY_TOKEN     || _cla).trim();
const GROUP_CHAT_ID      = (process.env.TG_GROUP_CHAT_ID  || _tg.group_chat_id   || '').toString().trim();
// 2026-12-08 은우 「CX 일간 데이터는 단톡에서 빼고 우리 내부용으로 · 적절한지 판단 후에 단톡에」 → 일간 본문은 은우 개인 DM(자비스봇)으로만.
//   단톡엔 사람이 줄인 판을 따로 올린다(jarvis draft). 다시 단톡으로 = 시크릿 CX_DAILY_TO_GROUP=1. 주간(월)도 같이(은우 「주간도 같이 빼고」) · 회의록 요약은 그대로 단톡.
const DAILY_TO_GROUP     = (process.env.CX_DAILY_TO_GROUP || '').trim() === '1';
// 2026-12-22 1창 · 은우 「쓸데없는 보고 다 없애주고 … 나한테 오는 것들」: 아침 CX DM 3통(🔒 일간 · ☀️ 데일리 · 🔒 줄인 판)과 주간 DM 을 끔.
//   까닭 = 12/22 실측 74줄 중 은우 할 일로 이어진 줄 2개 · 버팀 「어제 매출」「어제 장사」(09:01·09:31 단톡)와 거의 겹침.
//   숫자 쌓기(일별 스냅샷 시트)·디자인 사례 넣기는 그대로. 다시 켜기 = 시크릿 CX_DM_ON=1
const CX_DM_OFF          = (process.env.CX_DM_ON || '').trim() !== '1';
// REMINDERS_PATH 제거 — 리마인드는 GAS Google Sheets에서 관리
const APPS_SCRIPT_URL    = process.env.APPS_SCRIPT_URL || 'https://script.google.com/macros/s/AKfycby_4WNcHLvcgCUIb3qhRi-h9_qApHSLXwCQa3_Qmw4xDNbdaZvPVeshmlGPg661KMRG/exec';
const ga4Config = {
  client_id:     (process.env.GA4_CLIENT_ID     || _ga.client_id     || '').trim(),
  client_secret: (process.env.GA4_CLIENT_SECRET || _ga.client_secret || '').trim(),
  refresh_token: (process.env.GA4_REFRESH_TOKEN || _ga.refresh_token || '').trim(),
  property_id:   (process.env.GA4_PROPERTY_ID   || _ga.property_id   || '').toString().trim(),
};

// ── 카페24 토큰 자동 갱신 ──────────────────────────────
// 1순위: Google Drive의 italy.token.json 직접 읽기 (VPS가 매시간 회전 → 항상 최신).
//        GA4 OAuth refresh_token이 drive.readonly scope 포함하도록 재발급됨 (2026-05-20).
// 2순위(fallback): 기존 Secret 기반 refresh API 호출.
// → refresh_token 회전 시 Secret이 옛 거가 되어 깨지는 문제 영구 해결.
// Drive 파일 객체 통째로 가져옴 (access_token + refresh_token 둘 다)
// byName(12/8 3창): 파일 번호가 404 면 같은 이름 파일(가장 최근 고친 것)을 찾아 읽는다 — 카마솥 토큰 파일이 10/3 새로 만들어져
//   번호가 바뀐 뒤 12/8까지 클라우드 보고의 카마솥 매출이 「카페24 조회 실패」로 조용히 빠져 있었다(오류 글도 없음).
async function loadCafe24FromDrive(fileIdOverride, byName) {
  const fileId = fileIdOverride || process.env.CAFE24_TOKEN_DRIVE_FILE_ID;
  if (!fileId) return null;
  if (!ga4Config.client_id || !ga4Config.refresh_token) return null;
  try {
    const tokenBody = `client_id=${ga4Config.client_id}&client_secret=${ga4Config.client_secret}&refresh_token=${ga4Config.refresh_token}&grant_type=refresh_token`;
    const tokenRes = await new Promise((resolve, reject) => {
      const req = https.request({ hostname: 'oauth2.googleapis.com', path: '/token', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(tokenBody) } }, (r) => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { resolve(JSON.parse(d)); } catch(e) { reject(e); } }); });
      req.on('error', reject); req.write(tokenBody); req.end();
    });
    const accessToken = tokenRes.access_token;
    if (!accessToken) return null;
    const gget = (p) => new Promise((resolve, reject) => {
      https.get({ hostname: 'www.googleapis.com', path: p, headers: { 'Authorization': 'Bearer ' + accessToken } }, (r) => { let d = ''; r.on('data', c => d += c); r.on('end', () => resolve(d)); }).on('error', reject);
    });
    const j = JSON.parse(await gget(`/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`));
    if (j && j.access_token) return j;
    if (!byName) return j;
    console.warn(`[카페24] Drive 파일 ${fileId.slice(0, 6)}… 못 읽음(${j && j.error ? j.error.code : '토큰 없음'}) → 이름 「${byName}」으로 찾음`);
    const q = encodeURIComponent(`name='${byName}' and trashed=false`);
    const list = JSON.parse(await gget(`/drive/v3/files?q=${q}&corpora=allDrives&includeItemsFromAllDrives=true&supportsAllDrives=true&orderBy=modifiedTime%20desc&fields=files(id)&pageSize=5`));
    const f = list && list.files && list.files[0];
    if (!f) { console.warn(`[카페24] 이름 「${byName}」 파일 없음`); return null; }
    console.warn(`[카페24] 새 파일 번호 ${f.id} — report.js 기본값도 바꿔 둘 것`);
    return JSON.parse(await gget(`/drive/v3/files/${f.id}?alt=media&supportsAllDrives=true`));
  } catch (e) { console.error('[카페24] Drive 읽기 오류:', e.message); return null; }
}

// 카페24 access_token 실제 유효성 검사 (expires_at 메타 신뢰 X — 회전 정책으로 만료 임의)
async function testCafe24Token(accessToken) {
  return new Promise((resolve) => {
    https.get({
      hostname: 'italyjungmiso.cafe24api.com',
      path: '/api/v2/admin/products?limit=1',
      headers: { 'Authorization': 'Bearer ' + accessToken, 'X-Cafe24-Api-Version': CAFE24_API_VERSION }
    }, r => { resolve(r.statusCode === 200); }).on('error', () => resolve(false));
  });
}

// refresh_token으로 새 access_token 발급
async function cafe24OauthRefresh(refreshToken) {
  const secret = process.env.CAFE24_CLIENT_SECRET;
  if (!secret || !refreshToken) return null;
  const auth = Buffer.from(`${CAFE24_CLIENT_ID}:${secret}`).toString('base64');
  const body = `grant_type=refresh_token&refresh_token=${refreshToken}`;
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'italyjungmiso.cafe24api.com',
      path: '/api/v2/oauth/token',
      method: 'POST',
      headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }
    }, r => { let d=''; r.on('data', c=>d+=c); r.on('end', () => { try { resolve(JSON.parse(d).access_token || null); } catch(e) { resolve(null); } }); });
    req.on('error', () => resolve(null)); req.write(body); req.end();
  });
}

async function refreshCafe24Token() {
  // 0) 로컬 실행 폴백 — CAFE24_TOKEN_DRIVE_FILE_ID는 GitHub 시크릿 전용이라 로컬에선 Drive 읽기가 항상 null.
  //    이때 마운트된 공유드라이브 파일(_cf)이 유효하면 그대로 사용 (VPS가 회전한 최신본).
  if (!process.env.CAFE24_TOKEN_DRIVE_FILE_ID && _cf && _cf.access_token) {
    if (await testCafe24Token(_cf.access_token)) {
      CAFE24_ACCESS_TOKEN = _cf.access_token;
      console.log('[카페24] 토큰 = 로컬 공유드라이브 파일 (Drive API 미설정)');
      return true;
    }
  }
  // 1) Drive에서 token 파일 가져오기
  const drive = await loadCafe24FromDrive();
  if (drive && drive.access_token) {
    // 1a) Drive의 access_token 실호출 검증 (expires_at 메타 신뢰 X)
    if (await testCafe24Token(drive.access_token)) {
      CAFE24_ACCESS_TOKEN = drive.access_token;
      console.log('[카페24] 토큰 갱신 완료 (drive)');
      return true;
    }
    // 1b) invalid면 Drive의 refresh_token으로 새 access 발급
    if (drive.refresh_token) {
      const newAt = await cafe24OauthRefresh(drive.refresh_token);
      if (newAt) {
        CAFE24_ACCESS_TOKEN = newAt;
        console.log('[카페24] 토큰 갱신 완료 (drive refresh)');
        return true;
      }
    }
    // 1c) 검증 step false지만 Drive 토큰은 있는 경우 — 일단 set + 부분 성공 신호
    // (testCafe24Token이 일부 케이스에서 false 반환하지만 실제 fetch는 되는 케이스 있음)
    CAFE24_ACCESS_TOKEN = drive.access_token;
    console.warn('[카페24] 토큰 검증 step 실패 — Drive 토큰 그대로 사용. fetch 단계 결과 의존.');
    return true;
  }

  // fallback refresh 제거 — VPS가 단일 갱신 주체. 여기서 refresh API 직접 호출 시
  // 카페24 refresh_token 소비 → VPS 보유 토큰 폐기 → 22시간 dead zone 발생.
  console.error('[카페24] Drive 토큰 자체 읽기 실패 — VPS 상태 확인 필요.');
  return false;
}

// ── 날짜 헬퍼 ──────────────────────────────────────────
function dateStr(daysAgo = 0) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return d.toISOString().split('T')[0];
}
function formatDate(s) { return s.replace(/-/g, '.'); }
function formatMoney(n) { return Math.round(n).toLocaleString('ko-KR') + '원'; }
function pct(a, b) { return b > 0 ? ((a / b) * 100).toFixed(1) + '%' : '-'; }
function diff(cur, prev) {
  if (!prev) return '';
  const d = ((cur - prev) / prev * 100).toFixed(0);
  return d > 0 ? ` ↑${d}%` : d < 0 ? ` ↓${Math.abs(d)}%` : ' -';
}
function diffCount(cur, prev) {
  if (prev === undefined || prev === null) return '';
  const d = cur - prev;
  return d > 0 ? ` (+${d}건)` : d < 0 ? ` (${d}건)` : ' (0건)';
}
function icon(val, warn, bad) {
  return val > bad ? '🔴' : val > warn ? '🟡' : '🟢';
}
function isMonday() { return new Date().getDay() === 1; }

// ── HTTP 헬퍼 ──────────────────────────────────────────
function fetchJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { headers }, (res) => {
      res.setEncoding('utf8'); // ★한글 청크 경계 깨짐(유나��시피) 방지 — 공구시트 등 한글 응답 (2026-07-01 fix)
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch(e) { reject(new Error(d.slice(0,200))); } });
    });
    req.on('error', reject); req.end();
  });
}
// ── 클로드 API 사용량 기록(2026-10-28 T187) — AI 문단을 다시 켜며 하루 쓴 양을 재려고. 부를 때마다 한 줄 + 끝날 때 합계 한 줄
//   (월 $100 Max 크레딧 · 다음 달로 안 넘어감). 잔액은 콘솔에서만 보여서 이 줄이 유일한 재료다.
const AI_USE = { calls: 0, in: 0, out: 0, cacheIn: 0, search: 0 };
function aiUse(tag, res) {
  const u = res && res.usage; if (!u) return;
  const s = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
  AI_USE.calls++; AI_USE.in += u.input_tokens || 0; AI_USE.out += u.output_tokens || 0; AI_USE.cacheIn += (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0); AI_USE.search += s;
  // 모델·캐시까지 찍음 — 은우 PC 의 tools/claude_api.js bot 이 이 줄을 읽어 금액으로 바꿔 한 달 합계에 더함(목표 $90)
  console.log('[AI 사용량]', tag, `입력 ${u.input_tokens || 0} · 출력 ${u.output_tokens || 0} · 캐시 ${(u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)}` + (s ? ` · 웹서치 ${s}번` : '') + ` · 모델 ${res.model || CLAUDE_MODEL}`);
}
process.on('exit', () => { if (AI_USE.calls) console.log('[AI 사용량 합계]', `${AI_USE.calls}번 · 입력 ${AI_USE.in} · 출력 ${AI_USE.out} · 캐시 ${AI_USE.cacheIn} · 웹서치 ${AI_USE.search}번`); });

function postJson(hostname, path, headers, body) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(body);
    const req = https.request({ hostname, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr), ...headers } }, (res) => {
      res.setEncoding('utf8'); // ★한글(3바이트)이 청크 경계서 잘려 ��로 깨지는 것 방지 (2026-06-29 fix)
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { const j = JSON.parse(d); if (hostname === 'api.anthropic.com') aiUse('분석(max ' + (body && body.max_tokens) + ')', j); resolve(j); } catch(e) { reject(new Error(d.slice(0,200))); } });
    });
    req.on('error', reject); req.write(bodyStr); req.end();
  });
}

// ── Google Sheets CSV 읽기 (리다이렉트 처리) ──────────
function fetchCsvWithRedirects(url, hops) {
  if (hops === undefined) hops = 5;
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Node' } }, (res) => {
      if ([301,302,307,308].includes(res.statusCode) && res.headers.location && hops > 0) {
        res.resume();
        resolve(fetchCsvWithRedirects(res.headers.location, hops - 1));
        return;
      }
      res.setEncoding('utf8'); // 시트 CSV 한글 깨짐 방지
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d));
    }).on('error', reject);
  });
}

function parseCSV(text) {
  const rows = [];
  let row = [], cur = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"' && text[i+1] === '"') { cur += '"'; i++; }
      else if (c === '"') inQ = false;
      else cur += c;
    } else {
      if (c === '"') inQ = true;
      else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else if (c !== '\r') cur += c;
    }
  }
  if (cur !== '' || row.length > 0) { row.push(cur); rows.push(row); }
  return rows;
}

async function getSheetsTasks() {
  try {
    const url = 'https://docs.google.com/spreadsheets/d/1EQaNYcJz1c_WmPKiDbtecCNKtJ5LX4P8zg6m1-xkTBs/export?format=csv&gid=468452180';
    const csv = await fetchCsvWithRedirects(url);
    const rows = parseCSV(csv);
    if (!rows.length) return null;

    const hi = rows.findIndex(r => r.some(c => c.includes('담당')));
    if (hi < 0) return null;
    const headers = rows[hi];
    const ci = {
      person: headers.findIndex(h => h.includes('담당')),
      main:   headers.findIndex(h => h.includes('ONE THING')),
      status: headers.findIndex(h => h.includes('상태')),
      sub:    headers.findIndex(h => h.includes('서브')),
      note:   headers.findIndex(h => h.includes('비고')),
    };

    const myRow = rows.slice(hi + 1).find(r => (r[ci.person] || '').includes('은우'));
    if (!myRow) return null;

    const oneThing = (myRow[ci.main]   || '').trim().replace(/\n/g, ' ');
    const isDone   = (myRow[ci.status] || '').includes('✅');
    const subs     = (myRow[ci.sub]    || '').trim().split('\n').map(s => s.trim()).filter(Boolean);
    const note     = ci.note >= 0 ? (myRow[ci.note] || '').trim() : '';

    return { oneThing, isDone, subs, note };
  } catch(e) { console.error('Sheets 오류:', e.message); return null; }
}

// ── 결제 실험 주문 빼기 (12/11 3창 T540) ──
// italy-jungmiso/tools/test_order_daily.js 가 평일 10:20·16:10 두 몰에 무통장 주문을 넣고 바로 취소한다(주문자·받는 분 = 「송마망테스트」).
//   그대로 세면 일간 🍳 줄에 「(취소 2)」, 이태리 주문·취소 수에 하루 2건씩 섞였다(12/8~12/10 실측 · 두 몰 6건씩 · 모두 취소).
//   장부(cx-data/test_orders.jsonl)는 로컬 파일이라 깃허브에서 못 읽음 → 주문 줄의 billing_name 으로 가린다.
const TEST_ORDER_NAME = '송마망테스트';
const notTestOrder = o => String((o && o.billing_name) || '').trim() !== TEST_ORDER_NAME;

// ── 주문별 실매출 (네이버페이·카카오페이는 payment_amount=0이라 못 씀) ──
// actual_order_amount.order_price_amount(상품금액) + shipping_fee 가 모든 결제수단에 기록됨.
// 검증(2026-05-21): canceled=F 합계 = 카페24 대시보드 매출 2,043,300원과 정확히 일치.
function cafe24OrderRevenue(o) {
  const a = (o && o.actual_order_amount) || {};
  // 실결제(payment_amount)=쿠폰·적립·멤버십 할인 반영한 받은 돈. 단 네이버주문형 등 외부결제는
  // cafe24에 payment_amount=0(네이버가 결제처리)이라 주문가(상품+배송)로 폴백. 둘 섞인 하이브리드가 가장 정확.
  const pay = parseFloat(a.payment_amount || 0);
  return pay > 0 ? pay : (parseFloat(a.order_price_amount || 0) + parseFloat(a.shipping_fee || 0));
}

// ── 카마솥 어제 매출·주문 (2026-09-28 은우 OK) ─────────────
// 토큰 = 버팀이 공유 드라이브에 30분마다 올리는 kamasot.token.json(9/25~). ★읽기만 한다 — 우리 쪽에서 갱신하면
//   refresh_token 이 회전해 그쪽 자동화가 멈춘다(이태리 토큰과 같은 규칙). 토큰이 안 먹으면 조용히 빠진다(보고는 그대로).
// 로컬 = 마운트된 G: 파일 · 클라우드 = Drive API(파일 번호는 비밀이 아님 — 읽으려면 구글 인증이 필요).
const KAMASOT_TOKEN_DRIVE_FILE_ID = process.env.KAMASOT_TOKEN_DRIVE_FILE_ID || '1U0kCjg1qlOrhEkPXEHCZLKSyFIePuTcR'; // 12/8: 10/3 새 파일(옛 1rYO1l… = 404)
// ★12/7 T540: 기간으로 넓힘(주간 보고 카마솥 칸) · 일간은 getKamasotDaily 가 하루로 부른다
async function getKamasotDaily(date) { return getKamasotRange(date, date); }
async function getKamasotRange(startDate, endDate) {
  endDate = endDate || startDate;
  try {
    let tok = tryReadJson('G:/공유 드라이브/4. 이태리정미소-자동화/tokens/kamasot.token.json');
    if (!tok || !tok.access_token) tok = await loadCafe24FromDrive(KAMASOT_TOKEN_DRIVE_FILE_ID, 'kamasot.token.json');
    if (!tok || !tok.access_token) return null;
    const mall = tok.mall_id || 'kamasot92';
    const all = [];
    for (let offset = 0; offset <= 2000; offset += 100) {
      // ⚠️버전 머리말을 붙이지 않는다 — 카마솥 앱은 기본 2026-03-01 이라 이태리용 2025-12-01 을 붙이면 400 으로 거절된다(9/28 실측)
      const data = await fetchJson(`https://${mall}.cafe24api.com/api/v2/admin/orders?start_date=${startDate}&end_date=${endDate}&limit=100&offset=${offset}`,
        { 'Authorization': `Bearer ${tok.access_token}` });
      if (!data || !Array.isArray(data.orders)) { if (offset === 0) { console.warn('[카마솥] 주문 조회 실패 — 토큰·권한 확인 필요'); return null; } break; }
      all.push(...data.orders.filter(notTestOrder));   // 결제 실험 주문 뺌(12/11 T540)
      if (data.orders.length < 100) break;
    }
    const valid = all.filter(o => o.canceled === 'F');
    return { count: valid.length, revenue: valid.reduce((s, o) => s + cafe24OrderRevenue(o), 0), canceled: all.length - valid.length };
  } catch (e) { console.warn('[카마솥] 매출 조회 오류:', e.message); return null; }
}

// ── 카마솥 공구 안·밖 나누기 (T544 줄인 판 ③ · 2026-12-08) ─────────────
// 카마솥 우리 홈페이지에서 파는 공구 전용 상품 — 다른 공구는 판매자 채널에서 팔고 발주서로 온다(여기 안 셈).
//   새 홈페이지 공구가 생기면 한 줄 · italy-jungmiso/cx-data/gongu/config.json 의 home.product_no 와 같게
const KM_GONGU_HOME = [
  { no: '20', who: '르미뇽살림', start: '2026-10-23', end: '2026-10-28' },
  { no: '28', who: '더리테이블', start: '2026-12-04', end: '2026-12-08' },
];
// 기간 안 카마솥 주문(취소 뺌)을 날짜별 공구·공구 밖으로 → { 'YYYY-MM-DD': { gongu:[건,원], out:[건,원], who:Set } } · 실패 = null
async function getKamasotGonguSplit(startDate, endDate) {
  try {
    let tok = tryReadJson('G:/공유 드라이브/4. 이태리정미소-자동화/tokens/kamasot.token.json');
    if (!tok || !tok.access_token) tok = await loadCafe24FromDrive(KAMASOT_TOKEN_DRIVE_FILE_ID, 'kamasot.token.json');
    if (!tok || !tok.access_token) return null;
    const mall = tok.mall_id || 'kamasot92';
    const all = [];
    for (let offset = 0; offset <= 3000; offset += 100) {
      const data = await fetchJson(`https://${mall}.cafe24api.com/api/v2/admin/orders?start_date=${startDate}&end_date=${endDate}&limit=100&offset=${offset}&embed=items`,
        { 'Authorization': `Bearer ${tok.access_token}` });
      if (!data || !Array.isArray(data.orders)) { if (offset === 0) return null; break; }
      all.push(...data.orders);
      if (data.orders.length < 100) break;
    }
    const nos = new Map(KM_GONGU_HOME.map(g => [g.no, g.who]));
    const byDay = {};
    all.filter(o => o.canceled === 'F' && notTestOrder(o)).forEach(o => {
      const d = String(o.order_date || '').slice(0, 10);
      const c = (byDay[d] = byDay[d] || { gongu: [0, 0], out: [0, 0], who: new Set() });
      const hit = (o.items || []).find(it => nos.has(String(it.product_no)));
      const k = hit ? 'gongu' : 'out';
      c[k][0]++; c[k][1] += cafe24OrderRevenue(o);
      if (hit) c.who.add(nos.get(String(hit.product_no)));
    });
    return byDay;
  } catch (e) { console.warn('[카마솥 공구 나누기] 오류:', e.message); return null; }
}

// 게스트 전화번호 추출 (게스트→회원 매칭 키). ★top-level buyer_cellular/buyer_phone은 항상 빈값 —
// embed=buyer의 buyer.phone/cellphone에 실번호가 옴(마스킹 X, 2026-06-17 실주문 검증). 회원은 member_id로 매칭.
function guestTel(o) {
  const b = (o && o.buyer) || {};
  return String(b.phone || b.cellphone || o.buyer_cellular || o.buyer_phone || '').replace(/[^0-9]/g, '');
}

// ── 카페24 매출 (단순 합계) ────────────────────────────
async function getCafe24Sales(startDate, endDate) {
  endDate = endDate || startDate;
  try {
    let allOrders = [], offset = 0;
    while (true) {
      const url = `${CAFE24_BASE}orders?start_date=${startDate}&end_date=${endDate}&limit=100&offset=${offset}`;
      const data = await fetchJson(url, { 'Authorization': `Bearer ${CAFE24_ACCESS_TOKEN}`, 'X-Cafe24-Api-Version': CAFE24_API_VERSION });
      if (!data.orders || data.orders.length === 0) break;
      allOrders = allOrders.concat(data.orders);
      if (data.orders.length < 100) break;
      offset += 100;
    }
    const valid = allOrders.filter(o => o.canceled === 'F');
    return { sales: valid.reduce((s, o) => s + cafe24OrderRevenue(o), 0), count: valid.length };
  } catch(e) { console.error('Cafe24 오류:', e.message); return { sales: 0, count: 0 }; }
}

// ── 카페24 매출 (상품별 집계) ──────────────────────────
async function getCafe24SalesByProduct(startDate, endDate) {
  endDate = endDate || startDate;
  try {
    let allOrders = [], offset = 0;
    while (true) {
      const url = `${CAFE24_BASE}orders?start_date=${startDate}&end_date=${endDate}&limit=100&offset=${offset}&embed=items`;
      const data = await fetchJson(url, { 'Authorization': `Bearer ${CAFE24_ACCESS_TOKEN}`, 'X-Cafe24-Api-Version': CAFE24_API_VERSION });
      if (!data.orders || data.orders.length === 0) break;
      allOrders = allOrders.concat(data.orders);
      if (data.orders.length < 100) break;
      offset += 100;
    }
    // ★paid==='T' 필터를 뺐다 (2026-08-03). 무통장 입금대기 등 미결제 주문이 빠지면서
    //   주간 리포트가 실제보다 낮게 나오고 있었음. 7/27~8/2 실측 기준 #88 -141,000 ·
    //   #83 -79,600 · #106 -61,400 = 총 28만원 누락. 이 숫자가 광고 ROAS 분모로 쓰여
    //   유튜브·피맥스 효율이 실제보다 나쁘게 보였다. 취소는 아이템 단위(order_status C*)로 뺀다.
    const valid = allOrders.filter(o => o.canceled === 'F');

    const byProduct = {};
    valid.forEach(o => {
      const items = Array.isArray(o.items) ? o.items : (o.items ? [o.items] : []);
      items.forEach(item => {
        if (/^C/.test(String(item.order_status || ''))) return; // 취소·반품 아이템 제외
        const raw = item.product_name_default || item.product_name || '';
        const name = raw.replace(/^\[.*?\]\s*/, '').trim();
        if (!name) return;
        const productNo = item.product_no;
        const key = `${productNo}`;
        const price = parseFloat(item.product_price || 0) + parseFloat(item.option_price || 0);
        const qty = parseInt(item.quantity || 1);
        if (!byProduct[key]) byProduct[key] = { productNo, name, count: 0, amount: 0, orders: new Set() };
        byProduct[key].count += qty;      // ★수량이지 주문수가 아니다 (문구는 "개")
        byProduct[key].amount += price * qty;
        byProduct[key].orders.add(o.order_id);
      });
    });
    Object.values(byProduct).forEach(v => { v.orderCount = v.orders.size; delete v.orders; });

    const totalSales = Object.values(byProduct).reduce((s, v) => s + v.amount, 0);
    // ★공구 전용상품이 들어간 주문의 "장바구니 전체" 합계 (2026-08-01)
    //   byProduct는 전용상품만 세므로 크로스셀(파스타·빵 동반구매)이 안 보인다.
    //   꿀동이 2차 실측: 전용상품 2,624,800 vs 장바구니 전체 3,767,750 = 크로스셀이 매출의 30%.
    //   인플루언서 재계약 협상에서 공구의 실제 값어치가 이 차액에 들어있다.
    const basketBy = (pno) => {
      const key = String(pno);
      let orders = 0, qty = 0, amount = 0;
      valid.forEach(o => {
        const items = Array.isArray(o.items) ? o.items : (o.items ? [o.items] : []);
        if (!items.some(i => String(i.product_no) === key)) return;
        orders++;
        items.forEach(i => {
          if (/^C/.test(String(i.order_status || ''))) return; // 취소·반품 아이템 제외
          const q = parseInt(i.quantity || 1);
          qty += q;
          amount += q * (parseFloat(i.product_price || 0) + parseFloat(i.option_price || 0));
        });
      });
      return { orders, qty, amount };
    };
    return { totalSales, count: valid.length, byProduct, basketBy };
  } catch(e) { console.error('Cafe24 상품별 오류:', e.message); return { totalSales: 0, count: 0, byProduct: {}, basketBy: () => ({ orders: 0, qty: 0, amount: 0 }) }; }
}

// ── 신규 가입 회원 수 (구매까지 온 회원) ──────────────────
// 총 회원수는 우리 토큰으로 못 센다: /customers 는 member_id·cellphone 중 하나가 필수(422),
//   /customersprivacy 는 403(insufficient_scope), /customers/count 는 없는 API(404), /customergroups 엔 회원수 필드가 없다.
// 되는 길: /customers?member_id=a,b,c 는 200 이고 created_date(가입일)를 준다 — 2026-09-18 실측.
//   → 그 주 주문에서 회원 아이디를 모아 가입일이 그 주인 사람을 센다.
//   같은 날 실측: 가입자의 92.4%가 가입 당일 주문(7일 내 98%)이라 최근 주 과소집계는 무시 가능.
//   빠지는 건 「가입만 하고 아직 안 산 사람」 → 이 숫자는 "구매까지 온 신규 회원"으로 읽어야 한다.
async function getCafe24NewMembers(startDate, endDate) {
  try {
    const H = { 'Authorization': `Bearer ${CAFE24_ACCESS_TOKEN}`, 'X-Cafe24-Api-Version': CAFE24_API_VERSION };
    let all = [], offset = 0;
    while (true) {
      const d = await fetchJson(`${CAFE24_BASE}orders?start_date=${startDate}&end_date=${endDate}&limit=100&offset=${offset}`, H);
      if (!d.orders || !d.orders.length) break;
      all = all.concat(d.orders);
      if (d.orders.length < 100) break;
      offset += 100; if (offset > 20000) break;
    }
    const paid = all.filter(o => o.paid === 'T' && o.canceled === 'F');   // 비회원비율과 같은 기준
    const ids = [...new Set(paid.map(o => String(o.member_id || '').trim()).filter(Boolean))];
    let neu = 0;
    for (let i = 0; i < ids.length; i += 50) {                            // 콤마로 50명씩 — 호출 수를 1/50 로
      const d = await fetchJson(`${CAFE24_BASE}customers?member_id=${encodeURIComponent(ids.slice(i, i + 50).join(','))}&limit=50`, H).catch(() => ({}));
      (d.customers || []).forEach(c => {
        const cd = String(c.created_date || '').slice(0, 10);
        if (cd >= startDate && cd <= endDate) neu++;
      });
      await new Promise(r => setTimeout(r, 250));
    }
    return { newMembers: neu, buyingMembers: ids.length };
  } catch (e) { console.error('Cafe24 신규가입 오류:', e.message); return null; }
}

// ── 일별 주문 요약 (매출 + 유입경로 + 결제수단) ──────────
// order_place_name = 주문이 일어난 곳(모바일웹/네이버페이/톡체크아웃/PC). 광고소재별 X.
async function getCafe24DailyOrders(startDate, endDate) {
  endDate = endDate || startDate;
  try {
    let all = [], offset = 0;
    while (true) {
      const url = `${CAFE24_BASE}orders?start_date=${startDate}&end_date=${endDate}&limit=100&offset=${offset}`;
      const data = await fetchJson(url, { 'Authorization': `Bearer ${CAFE24_ACCESS_TOKEN}`, 'X-Cafe24-Api-Version': CAFE24_API_VERSION });
      if (!data.orders || data.orders.length === 0) break;
      all = all.concat(data.orders);
      if (data.orders.length < 100) break;
      offset += 100;
    }
    all = all.filter(notTestOrder);   // 결제 실험 주문 뺌(12/11 T540 · 하루 2건 취소로 섞였음)
    const valid = all.filter(o => o.canceled === 'F');
    const paidCount = all.filter(o => o.paid === 'T').length; // 대시보드 '결제' 기준(취소 포함)
    const revenue = valid.reduce((s, o) => s + cafe24OrderRevenue(o), 0);
    const LABEL = { '네이버 페이': '네이버페이', '톡체크아웃': '톡(카카오)', '모바일웹': '모바일웹', 'PC쇼핑몰': 'PC' };
    const channels = {};
    valid.forEach(o => { const k = LABEL[o.order_place_name] || o.order_place_name || '기타'; channels[k] = (channels[k] || 0) + 1; });
    const channelList = Object.entries(channels).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
    // 결제수단 분포 — ★order_place 우선(네이버페이 주문형은 payment_gateway가 빈값이라 gateway만 보면 자체결제로 오분류됨).
    // 네이버페이/카카오 총합 = 외부(주문형·톡체크아웃) + 결제창 내 버튼(gateway). 2026-06-08 fix.
    // 세부 분해: 외부(주문형/톡)=거의 100% 게스트 vs 결제창버튼=거의 회원, + 회원/비회원(member_id)
    const payMethods = {
      자체결제: 0, 네이버페이: 0, 카카오페이: 0, 기타간편: 0,
      자체_회원: 0, 자체_게스트: 0, 네이버_외부: 0, 네이버_버튼: 0, 카카오_외부: 0, 카카오_버튼: 0,
      회원: 0, 비회원: 0,
    };
    const _memSet = new Set();   // 회원 「사람 수」(2026-10-19 은우 「회원으로 사는 사람 몇 명, 비회원 몇 명」) — 비회원은 이 호출에 buyer 가 없어 주문 건수만
    valid.forEach(o => {
      const place = String(o.order_place_name || '');
      const gw = (o.payment_gateway_names || []).join('').toLowerCase();
      const mem = String(o.member_id || '').trim() !== '';
      if (mem) { payMethods.회원++; _memSet.add(String(o.member_id).trim()); } else payMethods.비회원++;
      if (place.indexOf('네이버') >= 0) { payMethods.네이버페이++; payMethods.네이버_외부++; }       // 네이버페이 주문형(외부, 게스트)
      else if (place.indexOf('톡') >= 0) { payMethods.카카오페이++; payMethods.카카오_외부++; }      // 톡체크아웃(외부 카카오, 게스트)
      else if (gw.includes('naver')) { payMethods.네이버페이++; payMethods.네이버_버튼++; }          // 결제창 내 네이버페이 버튼(회원多)
      else if (gw.includes('kakao')) { payMethods.카카오페이++; payMethods.카카오_버튼++; }          // 결제창 내 카카오페이 버튼(회원多)
      else if (gw.includes('payco') || gw.includes('toss') || gw.includes('ssg') || gw.includes('smilepay')) payMethods.기타간편++;
      else { payMethods.자체결제++; mem ? payMethods.자체_회원++ : payMethods.자체_게스트++; }          // 결제창 카드·계좌 등
    });
    payMethods.회원_사람 = _memSet.size;
    return {
      totalCount: all.length,
      validCount: valid.length,
      paidCount,
      canceledCount: all.length - valid.length,
      revenue,
      // (2026-11-02 3창 T243) 미입금(무통장 입금 전 · paid F) 금액 — 세그먼트는 결제 끝난 주문만 세서 이만큼 늘 모자람(10/31 56,800원 1건 = 7.3% → 「합계 불일치」 경고)
      unpaidRevenue: valid.filter(o => o.paid !== 'T').reduce((s, o) => s + cafe24OrderRevenue(o), 0),
      channels: channelList,
      payMethods,
    };
  } catch(e) { console.error('Cafe24 일별주문 오류:', e.message); return null; }
}

// ── 재구매·리텐션 분석 (카페24 회원 주문 이력) ──────────
// OKR "바질 재구매자 300명" 추적용. 송마망 봇 미커버 영역.
async function getRepurchaseStats(lookbackDays, periodStart, periodEnd) {
  try {
    const start = dateStr(lookbackDays);
    const end = dateStr(1);
    let allOrders = [], offset = 0;
    while (true) {
      const url = `${CAFE24_BASE}orders?start_date=${start}&end_date=${end}&limit=100&offset=${offset}`;
      const data = await fetchJson(url, { 'Authorization': `Bearer ${CAFE24_ACCESS_TOKEN}`, 'X-Cafe24-Api-Version': CAFE24_API_VERSION });
      if (!data.orders || data.orders.length === 0) break;
      allOrders = allOrders.concat(data.orders);
      if (data.orders.length < 100) break;
      offset += 100;
      if (offset > 20000) break;
    }
    const valid = allOrders.filter(o => o.paid === 'T' && o.canceled === 'F');

    // 회원별 주문 이력 (게스트는 신원 식별 불가 → 신규로 취급)
    const byMember = {};
    valid.forEach(o => {
      const mid = (o.member_id || '').trim();
      if (!mid) return;
      const d = String(o.order_date || '').slice(0, 10);
      const amt = cafe24OrderRevenue(o);
      (byMember[mid] = byMember[mid] || []).push({ date: d, amt });
    });
    Object.values(byMember).forEach(list => list.sort((a, b) => a.date < b.date ? -1 : 1));

    const distinctMembers = Object.keys(byMember).length;
    const repeatMembers = Object.values(byMember).filter(l => l.length >= 2).length;
    const repurchaseRate = distinctMembers ? (repeatMembers / distinctMembers * 100) : 0;

    // 재구매까지 평균 일수 (1→2회차)
    let gapSum = 0, gapN = 0;
    Object.values(byMember).forEach(l => {
      if (l.length >= 2) {
        const g = (new Date(l[1].date) - new Date(l[0].date)) / 86400000;
        if (g >= 0) { gapSum += g; gapN++; }
      }
    });
    const avgDaysToRepeat = gapN ? Math.round(gapSum / gapN) : null;

    // 이번 기간(주간) 신규 vs 재구매 매출 분리
    let newCount = 0, newAmt = 0, repCount = 0, repAmt = 0, guestCount = 0, guestAmt = 0;
    valid.forEach(o => {
      const od = String(o.order_date || '').slice(0, 10);
      if (od < periodStart || od > periodEnd) return;
      const amt = cafe24OrderRevenue(o);
      const mid = (o.member_id || '').trim();
      if (!mid) { guestCount++; guestAmt += amt; return; }
      const hist = byMember[mid] || [];
      const earlier = hist.some(x => x.date < od);
      if (earlier) { repCount++; repAmt += amt; }
      else { newCount++; newAmt += amt; }
    });
    const periodTotal = newAmt + repAmt + guestAmt;
    const repShare = periodTotal ? (repAmt / periodTotal * 100) : 0;

    return {
      lookbackDays, distinctMembers, repeatMembers, repurchaseRate, avgDaysToRepeat,
      week: { newCount, newAmt, repCount, repAmt, guestCount, guestAmt, repShare },
    };
  } catch (e) { console.error('재구매 분석 오류:', e.message); return null; }
}

// ── 고객 세그먼트 (Cafe24 raw 기준 — GA4 newVsReturning 신뢰 X) ──
// 어제 주문자의 진짜 NEW/RETURN을 회원ID·전화번호로 식별.
// lookbackDays: 어제 이전 윈도우 (기본 90일). 베이스라인 코호트 비교용은 365일 권장.
async function fetchCafe24OrdersRange(startDate, endDate) {
  // date range가 너무 길면 카페24 측 한도 의심 → 30일 단위로 분할 호출
  const SPAN = 30;
  const all = [];
  let s = new Date(startDate + 'T00:00:00Z');
  const e = new Date(endDate + 'T00:00:00Z');
  while (s <= e) {
    const chunkEnd = new Date(Math.min(s.getTime() + (SPAN - 1) * 86400000, e.getTime()));
    const cs = s.toISOString().slice(0, 10);
    const ce = chunkEnd.toISOString().slice(0, 10);
    let offset = 0;
    while (true) {
      const url = `${CAFE24_BASE}orders?start_date=${cs}&end_date=${ce}&limit=100&offset=${offset}&embed=buyer`;
      let data = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        data = await fetchJson(url, { 'Authorization': `Bearer ${CAFE24_ACCESS_TOKEN}`, 'X-Cafe24-Api-Version': CAFE24_API_VERSION });
        if (data && Array.isArray(data.orders)) break;   // 정상 응답(빈 배열 포함) — 재시도 불필요
        await new Promise(r => setTimeout(r, 600));        // rate limit/일시 오류 → 대기 후 재시도 (부분 데이터 방지)
      }
      if (!data || !Array.isArray(data.orders) || data.orders.length === 0) break;
      all.push(...data.orders);
      if (data.orders.length < 100) break;
      offset += 100;
      if (offset > 20000) break;
    }
    s = new Date(chunkEnd.getTime() + 86400000);
  }
  return all.filter(o => o.paid === 'T' && o.canceled === 'F');
}

// ⚠️ cafe24 customers API에 first_order_date 필드 X (검증 2026-05-26). 주문 raw lookback이 유일한 정확 경로.
// 그래서 기본 lookback을 365일로 확대 — 베이스라인(5개월) 코호트 비교 충분 커버.

async function getCafe24CustomerSegments(date, lookbackDays = 365) {
  try {
    // 1) 어제 주문 raw
    const todayOrders = await fetchCafe24OrdersRange(date, date);
    if (todayOrders.length === 0) return null;

    // 2) 어제 주문에서 식별자 추출
    const memberIds = new Set();
    const guestPhones = new Set();
    todayOrders.forEach(o => {
      const mid = (o.member_id || '').trim();
      if (mid) memberIds.add(mid);
      else {
        const tel = guestTel(o);
        if (tel) guestPhones.add(tel);
      }
    });

    // 3) lookback 윈도우 내 모든 prior 주문 fetch (회원·게스트 둘 다 식별용)
    const lookbackStart = new Date(new Date(date + 'T00:00:00Z').getTime() - lookbackDays * 86400000).toISOString().slice(0, 10);
    const lookbackEnd = new Date(new Date(date + 'T00:00:00Z').getTime() - 86400000).toISOString().slice(0, 10);
    const priorOrders = await fetchCafe24OrdersRange(lookbackStart, lookbackEnd);

    // 4) 회원별 첫 주문일 / 게스트별 이전 주문 횟수 빌드
    const firstOrderByMember = {};
    const priorCountByPhone = {};
    priorOrders.forEach(o => {
      const od = String(o.order_date || '').slice(0, 10);
      const mid = (o.member_id || '').trim();
      if (mid) {
        if (!firstOrderByMember[mid] || od < firstOrderByMember[mid]) firstOrderByMember[mid] = od;
      } else {
        const tel = guestTel(o);
        if (tel) priorCountByPhone[tel] = (priorCountByPhone[tel] || 0) + 1;
      }
    });

    // 5) 어제 주문 분류
    const member = { newCount: 0, newAmt: 0, retCount: 0, retAmt: 0 };
    const guest = { newCount: 0, newAmt: 0, repeatCount: 0, repeatAmt: 0 };
    const returnMemberIds = []; // 재방문 회원 list (디버그용)
    const repeatGuestPhones = []; // 반복 게스트 list (디버그용)
    todayOrders.forEach(o => {
      const amt = cafe24OrderRevenue(o);
      const mid = (o.member_id || '').trim();
      if (mid) {
        const first = firstOrderByMember[mid];
        if (first && first < date) { member.retCount++; member.retAmt += amt; returnMemberIds.push(mid); }
        else { member.newCount++; member.newAmt += amt; }
      } else {
        const tel = guestTel(o);
        if (tel && priorCountByPhone[tel] > 0) { guest.repeatCount++; guest.repeatAmt += amt; repeatGuestPhones.push(tel); }
        else { guest.newCount++; guest.newAmt += amt; }
      }
    });

    return {
      date, lookbackDays,
      totalOrders: todayOrders.length,
      totalAmt: todayOrders.reduce((s, o) => s + cafe24OrderRevenue(o), 0),
      member, guest,
      memberShare: todayOrders.length ? ((member.newCount + member.retCount) / todayOrders.length) : 0,
      memberRetRate: (member.newCount + member.retCount) > 0 ? (member.retCount / (member.newCount + member.retCount)) : 0,
      guestPhones: Array.from(guestPhones), // CRM join용 노출
      returnMemberIds, repeatGuestPhones,
    };
  } catch (e) { console.error('고객 세그먼트 오류:', e.message); return null; }
}

// CRM 고객목록 시트 매칭 — 게스트 buyer_tel을 회원 전화번호와 join하면
// "회원 가입했는데 비회원으로 산 사람" 또는 "이전 게스트가 결국 회원이 된 사람" 식별 가능
const CRM_SHEET_ID = '1AQX7-CAEfWuJ4cbnxA-1jq4pK9CqEusMgY6cY--ZQ34';
async function enrichGuestSegmentsWithCRM(segments) {
  if (!segments || !segments.guestPhones || segments.guestPhones.length === 0) return segments;
  try {
    const token = await getGA4Token(); // drive.readonly + spreadsheets.readonly 같은 scope
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${CRM_SHEET_ID}/values/${encodeURIComponent('고객목록!A2:F2000')}`;
    const data = await fetchJson(url, { 'Authorization': `Bearer ${token}` });
    const phoneSet = new Set();
    (data.values || []).forEach(row => {
      const tel = String(row[1] || '').replace(/[^0-9]/g, '');
      if (tel) phoneSet.add(tel);
    });
    let matched = 0;
    segments.guestPhones.forEach(tel => { if (phoneSet.has(tel)) matched++; });
    segments.crmMatchedGuests = matched;
    segments.crmMatchRate = segments.guestPhones.length ? (matched / segments.guestPhones.length) : 0;
    return segments;
  } catch (e) { console.error('CRM 매칭 오류:', e.message); return segments; }
}

// ── CRM 시트 (재입고알림 / 최근 VOC) ───────────────────
async function fetchRestockRequests() {
  try {
    const token = await getGA4Token();
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${CRM_SHEET_ID}/values/${encodeURIComponent('재입고알림!A2:D1000')}`;
    const data = await fetchJson(url, { 'Authorization': `Bearer ${token}` });
    const rows = (data.values || []).filter(r => r[0]);
    const today = dateStr(0);
    const todayCount = rows.filter(r => String(r[2] || '').startsWith(today)).length;
    const thisMonth = today.slice(0, 7);
    const lastMonth = (() => { const d = new Date(today); d.setMonth(d.getMonth() - 1); return d.toISOString().slice(0, 7); })();
    const thisMonthCount = rows.filter(r => String(r[2] || '').startsWith(thisMonth)).length;
    const lastMonthCount = rows.filter(r => String(r[2] || '').startsWith(lastMonth)).length;
    const sentCount = rows.filter(r => r[3] === 'Y').length;
    const pendingCount = rows.length - sentCount;
    return {
      totalCount: rows.length, sentCount, pendingCount,
      todayCount, thisMonthCount, lastMonthCount,
      paceVsLastMonth: lastMonthCount > 0 ? (thisMonthCount / lastMonthCount) : null,
    };
  } catch (e) { console.error('재입고알림 fetch 오류:', e.message); return null; }
}

async function fetchNegativeVOC(dateStrYmd) {
  // dateStrYmd: 'YYYY-MM-DD' — 어제 + 오늘 VOC 중 부정/중립/개선만
  try {
    const token = await getGA4Token();
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${CRM_SHEET_ID}/values/${encodeURIComponent('📢 VOC!A2:H1500')}`;
    const data = await fetchJson(url, { 'Authorization': `Bearer ${token}` });
    const rows = (data.values || []).filter(r => r[0] === dateStrYmd || r[0] === dateStr(0));
    const negs = rows.filter(r => !/긍정/.test(r[6] || ''));
    return {
      totalToday: rows.length,
      negCount: negs.length,
      items: negs.slice(0, 3).map(r => ({ date: r[0], cls: r[6], product: r[3], rating: r[4], excerpt: String(r[5] || '').slice(0, 80) })),
    };
  } catch (e) { console.error('VOC fetch 오류:', e.message); return null; }
}

// ── 솔라피 잔액 (읽기전용 모니터링 — 발송 API 호출 절대 금지, 2026-07-02) ──
// 키: env(Actions) 또는 로컬 C:/Users/user/solapi_token.json. CRM(알림톡)이 잔액 고갈로 조용히 멈추는 것 방지.
function getSolapiBalance() {
  return new Promise((resolve) => {
    let key = process.env.SOLAPI_API_KEY, sec = process.env.SOLAPI_API_SECRET;
    if (!key || !sec) {
      try { const t = JSON.parse(fs.readFileSync('C:/Users/user/solapi_token.json', 'utf8')); key = t.apiKey; sec = t.apiSecret; } catch (e) { return resolve(null); }
    }
    if (!key || !sec) return resolve(null);
    const crypto = require('crypto');
    const date = new Date().toISOString(), salt = crypto.randomBytes(16).toString('hex');
    const sig = crypto.createHmac('sha256', sec).update(date + salt).digest('hex');
    https.get({ hostname: 'api.solapi.com', path: '/cash/v1/balance', headers: { Authorization: `HMAC-SHA256 apiKey=${key}, date=${date}, salt=${salt}, signature=${sig}` } }, res => {
      let d = ''; res.setEncoding('utf8'); res.on('data', c => d += c);
      res.on('end', () => { try { const j = JSON.parse(d); resolve(j.balance != null ? Math.round(j.balance) : null); } catch (e) { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}

// ── CRM 실제 운영 현황 (발송이력 + 실행기록) ───────────────────
// 봇이 "이미 돌리는 CRM"을 알아야 죽은/중복 액션을 안 뱉음 (2026-06-29: 단톡방 헛소리 fix)
async function fetchCrmStatus() {
  try {
    const token = await getGA4Token();
    const auth = { 'Authorization': `Bearer ${token}` };
    // 발송이력: 발송일·상품·대상수·성공·실패·메모
    const hData = await fetchJson(`https://sheets.googleapis.com/v4/spreadsheets/${CRM_SHEET_ID}/values/${encodeURIComponent('발송이력!A2:F300')}`, auth);
    const today = dateStr(0);
    const cutoff = (() => { const d = new Date(today); d.setDate(d.getDate() - 35); return d.toISOString().slice(0, 10); })();
    const sends = (hData.values || []).filter(r => r[0]).map(r => ({
      date: String(r[0]).slice(0, 10), name: String(r[1] || ''), count: parseInt(String(r[2] || '').replace(/[^0-9]/g, '')) || 0,
    }));
    const recent = sends.filter(s => s.date >= cutoff);
    const has = re => recent.some(s => re.test(s.name));
    // 실행기록: 상태칸(C)='운영중'인 도구명(B)
    let running = [];
    try {
      const eData = await fetchJson(`https://sheets.googleapis.com/v4/spreadsheets/${CRM_SHEET_ID}/values/${encodeURIComponent('📅 CRM 실행 기록!A1:F80')}`, auth);
      (eData.values || []).forEach(r => {
        if (String(r[2] || '').trim() === '운영중' && r[1]) running.push(String(r[1]).split('\n')[0].replace(/↳.*/, '').trim().slice(0, 30));
      });
      running = [...new Set(running)];
    } catch (e) {}
    // ★운영중 목록(실행기록)이 "지금 돌리는 것"의 권위 소스. 발송이력은 보조.
    const runJoin = running.join(' ');
    return {
      recent, recentCount: recent.length, running,
      runningRemind: /리마인더|리마인드|윈백|재구매/.test(runJoin) || has(/리마인드|윈백/),
      runningCoupon: /등급쿠폰|쿠폰/.test(runJoin) || has(/등급쿠폰|쿠폰/),
      runningRecipe: /레시피/.test(runJoin),
      runningRestock: /재입고/.test(runJoin) || has(/재입고/),
    };
  } catch (e) { console.error('CRM 상태 fetch 오류:', e.message); return null; }
}

// ── 🎨 디자인 케이스북 자동 보충 (재고 떨어지면 Claude가 새 케이스 생성·적재) ──
// 2026-06-29: "큐 소진형→자동 보충형". 미발송<1인 브랜드만, Claude 지식 생성(웹 X)=토큰 적음(회당 ~1.5k).
const DESIGN_SHEET_ID = '1nxnsbqQSxv-lRcCDsUh6r16qoyeywVRJhPScd2N21bA';
// Claude Messages 스트리밍 호출 — SSE 이벤트를 논스트리밍과 같은 {content, stop_reason} 모양으로 재조립.
// (웹서치 등 긴 요청이 Actions에서 논스트리밍으로는 응답을 못 받는 문제의 근본 해결)
function claudeStreamMessage(body, totalMs) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ ...body, stream: true });
    let done = false;
    const fail = (msg) => { if (!done) { done = true; try { req.destroy(); } catch (e) {} reject(new Error(msg)); } };
    const totalTimer = setTimeout(() => fail('웹서치 stream 전체 ' + Math.round(totalMs/1000) + 's 초과'), totalMs);
    let idleTimer = null;
    const kick = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => fail('웹서치 stream 45s 무소식(연결 사망)'), 45000); };
    const req = https.request({
      hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'x-api-key': CLAUDE_API_KEY, 'anthropic-version': '2023-06-01', 'accept': 'text/event-stream' }
    }, (res) => {
      res.setEncoding('utf8');
      if (res.statusCode >= 400) { let d = ''; res.on('data', c => d += c); res.on('end', () => fail('HTTP ' + res.statusCode + ' ' + d.slice(0, 300))); return; }
      kick();
      let buf = ''; const blocks = []; let stop = null; const usage = {}; let model = body.model;
      res.on('data', chunk => {
        kick(); buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const evt = buf.slice(0, i); buf = buf.slice(i + 2);
          const dl = evt.split('\n').find(l => l.startsWith('data:'));
          if (!dl) continue;
          let j; try { j = JSON.parse(dl.slice(5)); } catch (e) { continue; }
          if (j.type === 'message_start' && j.message && j.message.usage) { Object.assign(usage, j.message.usage); model = j.message.model || model; }
          if (j.type === 'message_delta' && j.usage) Object.assign(usage, j.usage);
          if (j.type === 'content_block_start') blocks[j.index] = j.content_block;
          else if (j.type === 'content_block_delta' && blocks[j.index]) {
            const b = blocks[j.index];
            if (j.delta.type === 'text_delta') b.text = (b.text || '') + j.delta.text;
            else if (j.delta.type === 'input_json_delta') b.__pj = (b.__pj || '') + j.delta.partial_json;
            else if (j.delta.type === 'citations_delta') (b.citations = b.citations || []).push(j.delta.citation);
          }
          else if (j.type === 'message_delta' && j.delta) stop = j.delta.stop_reason || stop;
          else if (j.type === 'error') fail('stream error: ' + JSON.stringify(j.error || j).slice(0, 200));
        }
      });
      res.on('end', () => {
        clearTimeout(totalTimer); clearTimeout(idleTimer);
        if (done) return; done = true;
        // server_tool_use 블록의 input은 partial_json 조각 합쳐 복원 (pause_turn 재개 시 필요)
        blocks.forEach(b => { if (b && b.__pj !== undefined) { try { b.input = JSON.parse(b.__pj || '{}'); } catch (e) {} delete b.__pj; } });
        aiUse('웹서치 사례', { usage, model });
        resolve({ content: blocks.filter(Boolean), stop_reason: stop, usage });
      });
      res.on('error', e => { clearTimeout(totalTimer); clearTimeout(idleTimer); fail('stream res error: ' + e.message); });
    });
    req.on('error', e => { clearTimeout(totalTimer); clearTimeout(idleTimer); fail('stream req error: ' + e.message); });
    req.write(payload); req.end();
  });
}
async function generateDesignCasesViaClaude(brandKr, n, excludeTitles) {
  if (!CLAUDE_API_KEY) return [];
  // ── D 홈페이지 (2026-08-01 신설) — 업종 무관, 홈 "1페이지"의 UI/UX 디테일만 모은다 ──
  //    은우: "카테고리 상관없어 그냥 개쩌는 것". A·B와 달리 브랜드 전략이 아니라 화면 위 장치를 기록.
  if (brandKr === 'D 홈페이지') {
    const dPrompt = `너는 웹 UI/UX 분석가야. **홈페이지 1페이지의 UI·UX 디테일**이 뛰어난 사이트 ${n}개를 찾아.
★검색 예산: web_search 최대 2회. 후보를 넓게 훑지 말고 아는 사이트가 지금 살아있는지만 확인하고 즉시 JSON 출력. 시간 초과되면 결과가 통째로 버려진다.
★업종·카테고리 무관 — 식품이든 금융이든 스튜디오든 상관없다. 기준은 오직 "홈 1페이지가 잘 만들어졌나".
★반드시 web_search로 실제 확인 — 기억으로 지어내지 마(죽은 도메인 방지).
★수집원(대표 선정 갤러리 8곳) 안에서 고를 것: awwwards.com(Site of the Day·Food & Drink) · lapa.ninja(랜딩 8,000+) · siteinspire.com(Minimal 필터) · cssdesignawards.com(타이포 정교) · thefwa.com(인터랙티브·모션·3D) · maxibestof.one · dribbble.com · behance.net. 검색어 예: "awwwards site of the day", "siteinspire minimal", "lapa ninja landing page".
★기록 단위는 브랜드 전략이 아니라 **화면 위의 구체적 장치 1개**. 예: 첫 화면 CTA를 하나로 줄이고 그것만 컬러 / 내비를 화면 하단에 알약으로 띄움 / 스크롤 힌트 배지 / 페이지 높이를 뷰포트 1화면으로 끝냄 / 좌하단 상시 정보카드.
⛔ 금지: "감성적이다" "세련됐다" 같은 인상 서술, 브랜드 스토리 요약, 업종 분석. 위치·크기·순서·색·개수처럼 **따라 만들 수 있는 사실**만.
이미 있는 제목(중복 금지): ${excludeTitles.join(', ')}
각 케이스 = JSON 객체: {"title":"사이트명 · 그 장치를 한 줄로(예: Jeton · 내비를 화면 하단에 띄움)","sub":"[영역] 그 장치가 화면 어디에 어떻게 있는지 구체적으로(줄표 금지)","point":"★따라 하려면 알아야 할 디테일(위치·개수·색·순서)","apply":"이태리정미소 자사몰 홈에 어떻게 옮길지 한 문장","src":"검색으로 확인한 실제 도메인"}
마지막 답변은 JSON 배열만(마크다운·설명·코드펜스 금지).`;
    try {
      let body = { model: CLAUDE_MODEL, max_tokens: 3000, tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 4 }], messages: [{ role: 'user', content: dPrompt }] };
      let res = await claudeStreamMessage(body, 330000);
      if (res.stop_reason === 'pause_turn' && res.content) {
        body.messages.push({ role: 'assistant', content: res.content });
        res = await claudeStreamMessage(body, 330000);
      }
      const txt = (res.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
      const m = txt.match(/\[[\s\S]*\]/);
      return m ? JSON.parse(m[0]) : [];
    } catch (e) { console.error('[디자인 케이스 D 생성]', e.message); return []; }
  }
  const subject = brandKr === 'A 식품'
    ? '이태리정미소(이탈리아 프리미엄 식품: 올리브유·바질페스토·파스타·빵)'
    : '카마솥(프리미엄 주방기기: 무쇠·스테인리스·인덕션)';
  // ★업종 강제 — 카테고리 안 맞는 브랜드(주방기기 칸에 화장품 등) 방지 (2026-06-30 Aesop 오분류 fix)
  const CATEGORY = brandKr === 'A 식품'
    ? '식품·음료·차·커피·조미료·장류·소스·디저트 D2C (서양: Graza·Fly By Jing·Omsom·Brightland / 일본: 茅乃舎 kayanoya·一保堂 ippodo·Minimal·久世福商店·中川政七商店 / 한국: 오설록·테라로사·프릳츠·명인명촌·소금집)'
    : '주방기기·쿡웨어·조리도구 + 도자기·자기·테이블웨어·식기 (냄비·팬·그릇·도예, 예: Made In·Caraway·HexClad·Smithey / 도자기: Hasami Porcelain·Kinto·Jicon·Kohyo·광주요·이도·Loveramics·Shang Xia)';
  // 디자인 가이드 큐레이션 풀 = "디자인 톤" 참고용 (업종 무관, 감각만 참고)
  const CURATED = 'aesop.com·muji.com·apple.com(미니멀·세계관), eataly.com·casperscaviar.com(프리미엄 식품)';
  const prompt = `너는 D2C 이커머스 홈페이지 디자인 분석가야. ${subject} 자사몰 홈 개편 레퍼런스로 쓸 브랜드 케이스 ${n}개를 찾아.
★★★검색 예산 제한 (2026-07-27, 330s 타임아웃 방지): **web_search는 최대 2회만** 호출하고 바로 답해. 후보를 넓게 훑지 말고, 아는 브랜드 1~2개를 검색으로 "지금 살아있는지"만 확인한 뒤 즉시 JSON 출력. 완벽한 후보를 찾느라 검색을 반복하지 마 — 시간 초과되면 결과가 통째로 버려진다.
★★반드시 web_search로 실제 검색해서 **현재 운영 중인 진짜 브랜드**만 골라 — 기억으로 지어내지 마(죽은 도메인 방지). 검색어 예: "${brandKr === 'A 식품' ? '일본 한국 프리미엄 식품 브랜드 웹사이트 디자인 (차·장류·디저트·커피) / premium Japanese Korean artisanal food brand website design' : 'best premium cookware kitchenware D2C brand website design'}".
★반드시 "${CATEGORY}" 업종만. ⛔다른 업종 절대 금지 (주방기기 칸에 화장품·식품, 식품 칸에 주방기기 넣지 마).
${brandKr === 'A 식품' ? '★식품 카테고리는 **올리브유에 치우치지 말 것** — 차·커피·장류·조미료·디저트·전통식품까지 폭넓게 (올리브유 브랜드는 많아야 1개).\n★★가장 중요: **한국·일본 식품 브랜드를 절반 이상** 골라. 일본(다시·녹차·간장·화과자·크래프트 초콜릿), 한국(차·장류·전통식품·스페셜티커피·한과)의 고유한 미감을 현대적으로 풀어낸 브랜드 우선. 서양 D2C 일변도 금지.' : '★주방 카테고리는 쿡웨어뿐 아니라 **도자기·자기·테이블웨어(그릇·도예)** 브랜드도 적극 포함해.\n★★가장 중요: **각 나라 고유의 멋을 담은 브랜드**를 우선 골라 — 일본(하사미·기요미즈·아리타·민게이), 중국(청화·자사호·송대 미감), 한국(백자·분청·달항아리·옹기)의 전통미를 현대적으로 풀어낸 브랜드. 서양 D2C 일변도 말고 동아시아 헤리티지 브랜드를 절반 이상.'}
큐레이션 톤 레퍼런스(${CURATED})는 "디자인 감각"만 참고 — 업종 맞을 때만 브랜드로.
이미 있는 제목(중복 금지): ${excludeTitles.join(', ')}
각 케이스 = JSON 객체: {"title":"브랜드명","sub":"한 줄 전략(줄표 금지)","point":"① 히어로 선언/핵심 홈 패턴 한 문장","apply":"${brandKr === 'A 식품' ? '이태리정미소' : '카마솥'} 적용 한 문장","src":"검색으로 확인한 실제 홈 도메인(예: graza.co)"}
검색 후, 마지막 답변은 JSON 배열만 출력(마크다운·설명·코드펜스 금지). src는 검색 결과에서 확인한 실제 도메인만.`;
  try {
    // ★스트리밍 필수 (2026-07-13): 논스트리밍 웹서치는 GitHub Actions에서 응답 대기 중 연결이 조용히 죽어
    // 8/8회 전부 75s timeout(7/11·7/12 디자인 DM 미발송). 스트리밍은 바이트가 계속 흘러 중간 차단 안 당함.
    // 가드 2중: 이벤트 45초 무소식(죽은 연결) + 전체 240초 캡.
    let body = { model: CLAUDE_MODEL, max_tokens: 3000, tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 4 }], messages: [{ role: 'user', content: prompt }] };
    let res = await claudeStreamMessage(body, 330000); // 240s→330s (동아시아 헤리티지 검색이 길어 4회 연속 타임아웃, B 재고 전멸 2026-07-14)
    // 서버사이드 웹서치 루프가 10회 초과 시 pause_turn — 어시스턴트 응답 붙여 한 번 재개
    if (res.stop_reason === 'pause_turn' && res.content) {
      body.messages.push({ role: 'assistant', content: res.content });
      res = await claudeStreamMessage(body, 330000);
    }
    // 웹서치는 content에 server_tool_use·web_search_tool_result·text 섞임 → text 블록 전부 이어붙여 JSON 추출
    const txt = (res.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    const m = txt.match(/\[[\s\S]*\]/);
    if (!m) return [];
    const cases = JSON.parse(m[0]).filter(c => c && c.title && !excludeTitles.includes(c.title));
    // ★생성된 src 도메인 생존 검증 (2026-07-02 도입 / 2026-07-14 강화)
    // 옛 버전은 statusCode<500만 봐서 404·403·"도메인 매물" 리다이렉트까지 통과 → 죽은 링크가 DM에 나감
    //   (실사고: kanalifestyle.com=404, equalparts.com=302→atom.com 도메인 판매페이지)
    // 지금은 리다이렉트 따라가서 최종 200 + 같은 도메인 유지 + 파킹/매물 페이지 아님 + 실제 본문 있음 까지 확인.
    const alive = await Promise.all(cases.map(c => isLiveBrandSite(c.src)));
    const ok = cases.filter((c, i) => alive[i]);
    if (ok.length < cases.length) console.log('[디자인 생성] 죽은 도메인 제외:', cases.filter((c, i) => !alive[i]).map(c => c.title + '(' + c.src + ')').join(', '));
    return ok;
  } catch (e) { console.error('[디자인 케이스 생성]', e.message); return []; }
}
// ── 브랜드 사이트 생존 검증 (죽은 링크 DM 발송 방지) ──
const PARK_HOSTS = /(atom\.com|hugedomains|sedo\.|afternic|dan\.com|bodis|parkingcrew|sav\.com|undeveloped|namecheap|godaddy)/i;
const PARK_TEXT = /(domain (is )?for sale|buy this domain|this domain is|domain marketplace|parked domain|inquire about this domain|make an offer)/i;
function fetchHead(u, hops = 0) {
  return new Promise(resolve => {
    let uo; try { uo = new URL(u); } catch (e) { return resolve(null); }
    const req = https.request({
      hostname: uo.hostname, path: (uo.pathname || '/') + (uo.search || ''), method: 'GET', timeout: 8000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36', 'Accept': 'text/html' }
    }, r => {
      const loc = r.headers.location;
      if ([301, 302, 303, 307, 308].includes(r.statusCode) && loc && hops < 3) {
        r.resume();
        const next = /^https?:/i.test(loc) ? loc : 'https://' + uo.hostname + (loc.startsWith('/') ? '' : '/') + loc;
        return resolve(fetchHead(next, hops + 1));
      }
      let body = '';
      r.on('data', d => { if (body.length < 5000) body += d; });
      r.on('end', () => resolve({ status: r.statusCode, host: uo.hostname, body }));
      r.on('error', () => resolve({ status: r.statusCode, host: uo.hostname, body: '' }));
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}
const regDom = h => String(h || '').replace(/^www\./, '').split('.').slice(-2).join('.');
async function isLiveBrandSite(src) {
  const dom = String(src || '').replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
  if (!dom) return false;
  let r = await fetchHead('https://' + dom + '/');
  if (!r || r.status !== 200) { const w = await fetchHead('https://www.' + dom + '/'); if (w) r = w; }
  if (!r) return false;                                                  // 연결 자체가 안 됨 = 없는 도메인
  if (r.status === 404 || r.status === 410 || r.status >= 500) return false; // 페이지 없음·서버 죽음 (kanalifestyle=404)
  // ★핵심 판정: 최종 도착지가 다른 도메인이면 = 브랜드 사라짐(매각·리브랜딩·도메인 매물)
  //   equalparts.com → atom.com(도메인 판매), greatjones.co → mynd.co(리브랜딩) 둘 다 여기서 걸림
  if (PARK_HOSTS.test(r.host) || regDom(r.host) !== regDom(dom)) return false;
  if (PARK_TEXT.test(r.body)) return false;                             // 도메인 판매 문구
  // ⚠️본문 길이는 보지 않음 — JS로 그리는 사이트(wmf.co.kr 등)는 초기 HTML이 0자라 멀쩡한 브랜드가 오탐됨
  // ⚠️403/401/429는 통과 — Cloudflare 봇차단이지 죽은 게 아님 (억울한 탈락 → 재고 0 사고 방지)
  return true;
}

// ── 풀 자동 보충 (2026-09-21) ────────────────────────────────────────────────
// 왜: 3개월간 큐 보충을 손으로 6번 했고(8/4·8/20·8/28·9/7·9/13·9/17) 매번 은우가 먼저 말해서 시작됐다.
//     9/17에 「웹서치 생성 → 검증된 풀에서 꺼내기」로 바꿨지만 풀 채우기가 수동이라 병을 옮긴 것뿐이었다.
//     이제 풀도 봇이 채운다. 은우가 큐를 신경 쓸 일이 없어야 한다.
// 웹서치를 쓰지 않는 이유: Actions 에서 330s 스트림 초과로 반복 실패했다(그게 풀 방식으로 바꾼 계기).
//     대신 모델이 아는 브랜드로 후보를 뽑고 **도메인 생존 확인**으로 거른다. 죽었거나 중복이면 버린다.
const POOL_LOW = 12;        // 풀이 이 개수 밑이면 채운다
const POOL_TARGET = 24;     // 채울 때 목표치
// ★별도 스위치 — AI_ANALYSIS_ON(전역)은 2026-07-28 은우가 크레딧 소진으로 끈 것이고, 켜면 CX 판단·관리자 분석까지
//   같이 살아난다(은우는 그 분석을 직접 하기로 했다). 풀 보충만 쓰려면 POOL_AI_ON=1 만 켜면 된다.
//   비용: 브랜드당 짧은 호출 1회 × 풀이 12개 밑일 때만(대략 2주에 한 번) — 1회 수 센트 수준.
const POOL_AI_ON  = process.env.POOL_AI_ON === '1';
const POOL_AI_KEY = POOL_AI_ON ? (process.env.CLAUDE_API_KEY || _cl.api_key || '').trim() : '';
function poolAiMessage(payload) {          // 스트림 없이 짧게 — 웹서치를 안 쓰므로 빨리 끝난다
  return new Promise((resolve, reject) => {
    const s = JSON.stringify(payload);
    const req = https.request({
      hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s), 'x-api-key': POOL_AI_KEY, 'anthropic-version': '2023-06-01' },
      timeout: 90000,
    }, (res) => {
      res.setEncoding('utf8'); let d = '';
      res.on('data', (c) => d += c);
      res.on('end', () => { if (res.statusCode >= 400) return reject(new Error('HTTP ' + res.statusCode + ' ' + d.slice(0, 200))); try { const j = JSON.parse(d); aiUse('디자인 풀', j); resolve(j); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('90s 초과')); });
    req.on('error', reject); req.write(s); req.end();
  });
}
// ★도메인 제외 목록은 「전부」 보낸다 (2026-09-23) — 예전엔 마지막 140개만 보냈다.
//   사례집 도메인이 279개라 오래된 139개를 AI 가 자유롭게 다시 추천했고, 그래서 풀 60건 중 16건(27%)이
//   이미 있는 사이트였다. 같은 사이트가 8월·9월에 두 번 발송된 5쌍(linear·family·teenage·arc·superlist)의 뿌리.
//   도메인은 짧아서 279개를 다 보내도 4KB 남짓이다. 제목은 길어 최근 140개만 유지.
function dedupDomains(list) {
  const seen = new Set();
  (list || []).forEach((u) => {
    let x = String(u || '').trim().toLowerCase();
    const i = x.indexOf('://'); if (i >= 0) x = x.slice(i + 3);
    x = x.split('/')[0].split('?')[0];
    if (x.slice(0, 4) === 'www.') x = x.slice(4);
    if (x) seen.add(x);
  });
  return [...seen].sort();
}
async function refillPoolViaClaude(brandKr, n, excludeTitles, excludeDomains) {
  if (!POOL_AI_KEY) return [];
  const subject = brandKr === 'A 식품'
    ? '식품·음료 D2C 브랜드(이태리정미소 = 이탈리아 프리미엄 식품 레퍼런스용)'
    : brandKr === 'B 주방기기'
      ? '주방기기·쿡웨어·식기 D2C 브랜드(카마솥 = 프리미엄 주방기기 레퍼런스용)'
      : '홈페이지 1페이지의 UI·UX 가 뛰어난 사이트(업종 무관)';
  // ★「한 줄」을 요구하면 진짜 한 줄이 온다 (2026-09-24 실측) — A111 「좁게 파면 전문가로 보인다」 14자,
  //   B141 「레시피에서 도구로 연결」 12자. 그런 카드는 읽어도 남는 게 없어 은우가 매주 「제대로 좀」이라고 했다.
  //   그래서 길이와 「무엇을 쓰라」를 못 박는다. 손으로 쓴 좋은 카드는 핵심·적용이 각 100~200자다.
  const shape = brandKr === 'D 홈페이지'
    ? `{"title":"사이트명 · 첫 화면의 장치 한 줄","sub":"그 장치가 화면에서 하는 일(30~60자)","point":"그 화면에서 실제로 확인되는 것을 구체적으로 — 무엇이 어디에 몇 개 있고 그래서 뭐가 달라지는가 (100자 이상, 2~3문장)","apply":"이태리정미소 또는 카마솥의 어느 화면을 어떻게 바꿀지 (80자 이상, 2문장)","src":"도메인만(예: stripe.com)"}`
    : `{"title":"브랜드명 · 이 브랜드가 하는 한 가지","sub":"어떤 브랜드인지(30~60자)","point":"그 브랜드가 실제로 쓰는 장치를 구체적으로 — 무엇을 어디에 어떻게 두는가, 그래서 뭐가 달라지는가 (100자 이상, 2~3문장)","apply":"이태리정미소 또는 카마솥의 어느 화면을 어떻게 바꿀지 (80자 이상, 2문장)","src":"도메인만(예: graza.co)"}`;
  // ★나눠서 달라고 한다 (2026-09-30) — 9/24 「두꺼운 카드」(핵심 100자·적용 80자) 규칙 뒤로 한 번에 30개를 달라고 하니
  //   답이 max_tokens 4000 에서 잘려 JSON 이 깨졌다(9/28 A 2506자·9/30 B 3779자 「Unterminated string」, 나머지 날은 조용히 0건).
  //   9/24~30 풀 보충이 매일 0건 → 풀 0 → 큐 경고(은우 「디자인큐 경고라는데」). 이제 한 번에 6개씩, 최대 6번, 잘려도 완성된 카드는 살린다.
  // ★매번 다른 갈래로 묻는다 (2026-09-30 실측) — 사례집이 330장이라 「유명 D2C」로만 물으면 이미 쓴 브랜드를 되풀이한다
  //   (A 식품: 받은 19개 중 17개가 이미 있는 것). 나라·분야를 바꿔 가며 묻고, 이미 있는 건 여기서 바로 걸러 개수에 안 친다.
  const ANGLES = brandKr === 'A 식품'
    ? ['일본 식품·음료', '한국 식품 스타트업·로컬 브랜드', '이탈리아 식품(파스타·오일·소스·치즈)', '스페인·포르투갈·그리스 식품', '프랑스·벨기에 식품·제과', '북유럽 식품·음료', '영국·아일랜드 식품', '호주·뉴질랜드 식품', '차(茶)·커피 로스터', '초콜릿·과자·디저트', '발효식품·장류·식초', '베이커리·곡물']
    : brandKr === 'B 주방기기'
      ? ['일본 주방도구·식기', '한국 주방·생활 브랜드', '북유럽 주방·식기', '독일·오스트리아 주방기기', '이탈리아 주방도구·에스프레소 기구', '프랑스 조리도구', '영국 주방·식기', '커피·차 도구', '칼·도마·손도구', '보관용기·수납', '도자기·유리 식기', '주방 소형가전']
      : ['식품·음료 브랜드 홈', '패션·잡화 브랜드 홈', '가구·인테리어 브랜드 홈', '화장품·생활용품 브랜드 홈', '호텔·레스토랑·공간 홈', '일본 브랜드 홈', '한국 브랜드 홈', '북유럽 브랜드 홈', '소프트웨어·앱 랜딩', '출판·매거진·문화 기관 홈', '가전·하드웨어 브랜드 홈', '여행·아웃도어 브랜드 홈'];
  const day0 = Math.floor(Date.now() / 86400000);
  const normD = (u) => dedupDomains([u])[0] || '';
  const usedD = new Set(dedupDomains(excludeDomains));
  const usedT = new Set((excludeTitles || []).map((t) => String(t).trim()));
  const CHUNK = 6;
  const out = [];
  const exT = (excludeTitles || []).slice(-140);
  const exD = [...(excludeDomains || [])];
  for (let call = 0; call < 6 && out.length < n; call++) {
    const k = Math.min(CHUNK, n - out.length);
    const angle = ANGLES[(day0 + call) % ANGLES.length];
    const prompt = `${subject} 중에서 이번엔 「${angle}」 쪽에서만 ${k}개를 골라 JSON 배열로만 답해.
${BRAND_FACTS}
★실재하는 브랜드·사이트만. 도메인은 www 없이 소문자로, 실제로 살아있는 것만(확실하지 않으면 넣지 마).
★아래 제목·도메인은 이미 쓴 것이라 절대 중복 금지.
★point 와 apply 가 짧으면 쓸모가 없다. point 는 100자 이상, apply 는 80자 이상으로 구체적으로 써라.
  「좁게 파면 전문가로 보인다」 같은 한 줄 요약은 안 된다 — 화면에서 확인되는 것을 적어라.
이미 쓴 제목: ${exT.concat(out.map(x => x.title)).join(', ')}
이미 쓴 도메인: ${dedupDomains(exD.concat(out.map(x => x.src))).join(', ')}
각 원소 = ${shape}
설명·마크다운·코드펜스 없이 JSON 배열만 출력.`;
    try {
      const res = await poolAiMessage({ model: CLAUDE_MODEL, max_tokens: 8000, messages: [{ role: 'user', content: prompt }] });
      const txt = (res.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
      const got = parsePoolCards(txt);
      let fresh = 0;
      got.forEach(x => {
        const d = normD(x.src);
        if (!d || usedD.has(d) || usedT.has(String(x.title).trim())) return;   // 이미 사례집에 있는 것 — 개수에 안 친다
        if (out.some(y => y.title === x.title || normD(y.src) === d)) return;
        out.push(x); fresh++;
      });
      console.log('[디자인 풀 생성]', brandKr, `${call + 1}번째 「${angle}」 ${k}개 → ${got.length}개 중 새것 ${fresh}`, res.stop_reason === 'max_tokens' ? '(길이 한도에서 잘림 — 완성된 카드만 살림)' : '');
      if (!got.length) break;   // 한 번 빈손이면 더 불러도 같다
    } catch (e) { console.error('[디자인 풀 생성]', brandKr, e.message); break; }
  }
  return out;
}
// ★우리 가게가 뭘 파는지 못 박는다 (2026-09-30 실측) — 이름의 「정미소」만 보고 AI 가 쌀가게로 알아,
//   풀 56장 중 29장의 「적용」이 쌀 품종·도정·햅쌀 얘기였다. 이태리정미소는 쌀을 안 판다.
const BRAND_FACTS = '★우리 브랜드(적용 칸은 이 사실에 맞게만 써라): 이태리정미소 = 이탈리아 식품 자사몰(바질페스토·엑스트라버진 올리브오일·파스타·빵·커피 드립백). 이름만 「정미소」일 뿐 쌀·도정·곡물과 무관 — 쌀 얘기 금지. 카마솥 = 한국 무쇠·주물 조리도구 브랜드(가마솥·냄비·후라이팬·그리들·뚜껑 홀더).';
const RICE_WORDS = /쌀|도정|정미기|햅쌀|고시히카리|현미|쌀알|밥맛|밥 식감|밥 짓기|벼|논에서/;
// 적용 칸에 「이태리정미소」가 나오는데, 카마솥 얘기가 아닌 문장에 쌀 얘기가 있으면 틀린 카드.
//   (둘째 문장에 「당일 도정」을 슬쩍 붙인 카드 3장이 첫 판(같은 문장만 보기)을 빠져나갔다 — 9/30)
//   카마솥 문장의 「밥 짓기」는 가마솥이라 맞다 — 건드리지 않는다.
function wrongBrandCard(g) {
  const a = String((g && g.apply) || '');
  if (!a.includes('이태리정미소')) return false;
  return a.split(/(?<=[.!?。])\s+|\n/).some((s) => !s.includes('카마솥') && RICE_WORDS.test(s.replace(/이태리정미소/g, '')));
}
// JSON 배열 전체가 멀쩡하면 그대로, 잘렸으면 완성된 {…} 만 하나씩 건진다.
function parsePoolCards(txt) {
  const ok = (x) => x && x.title && x.src;
  const s = String(txt || '');
  const m = s.match(/\[[\s\S]*\]/);
  if (m) { try { return JSON.parse(m[0]).filter(ok); } catch (e) { /* 아래로 */ } }
  const cards = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') { if (depth === 0) start = i; depth++; }
    else if (ch === '}' && depth > 0) { depth--; if (depth === 0 && start >= 0) { try { const o = JSON.parse(s.slice(start, i + 1)); if (ok(o)) cards.push(o); } catch (e) { } start = -1; } }
  }
  return cards;
}

// 풀 AI 보충 — 풀이 POOL_LOW 밑인 칸만 채운다. 바꿨으면 true.
// (2026-09-30 autoRefillDesignCases 안에서 떼어냄 — 수동 채우기 모드 poolfill 도 같은 길을 쓰게)
async function fillPoolViaAI(pool, brands, titles, srcs) {
  let dirty = false;
  for (const b of brands) {
    const have = (pool[b.kr] || []).length;
    if (have >= POOL_LOW) continue;
    const want = POOL_TARGET - have;
    if (!POOL_AI_ON) { console.warn('[디자인 풀 부족]', b.kr, have + '개 — POOL_AI_ON=1 이 아니라 자동 생성 안 함(수동: cx-data/bot/_stock_pool.js)'); continue; }
    const gen = await refillPoolViaClaude(b.kr, want + 6, titles, srcs);   // 죽은 도메인·중복 감안해 넉넉히
    if (!gen.length) { console.warn('[디자인 풀 보충] 생성 0건:', b.kr); continue; }
    let added = 0, thinN = 0, deadN = 0, dupN = 0;
    for (const g of gen) {
      if (added >= want) break;
      const dom = String(g.src || '').replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0].toLowerCase();
      if (!dom) continue;
      if (titles.includes(g.title) || srcs.some(x => String(x).toLowerCase().includes(dom))) { dupN++; continue; }
      if ((pool[b.kr] || []).some(x => x.title === g.title || String(x.src).toLowerCase() === dom)) { dupN++; continue; }
      // ★얇은 카드는 아예 안 들인다 (2026-09-24) — 「좁게 파면 전문가로 보인다」 14자 같은 게 실제로 발송됐다.
      //   읽어도 남는 게 없는 카드가 쌓이는 게 「제대로 안 된다」의 실체였다. 문을 여기서 막는다.
      if (String(g.point || '').length < 60 || String(g.apply || '').length < 50) {
        console.warn('[디자인 풀] 내용이 얇아 버림:', g.title, `(핵심 ${String(g.point || '').length}자 · 적용 ${String(g.apply || '').length}자)`);
        thinN++; continue;
      }
      if (wrongBrandCard(g)) { console.warn('[디자인 풀] 이태리정미소를 쌀가게로 씀, 버림:', g.title); thinN++; continue; }
      const ok = await isLiveBrandSite(dom).catch(() => false);
      if (!ok) { deadN++; continue; }
      (pool[b.kr] = pool[b.kr] || []).push({ title: g.title, sub: g.sub || '', point: g.point || '', apply: g.apply || '', src: dom });
      titles.push(g.title); srcs.push(dom);
      added++; dirty = true;
    }
    console.log('[디자인 풀 보충]', b.kr, have + '→' + (pool[b.kr] || []).length + '개 (생성 ' + gen.length + ' 중 ' + added + '건 통과 · 중복 ' + dupN + ' · 얇음 ' + thinN + ' · 죽은 도메인 ' + deadN + ')');
  }
  return dirty;
}

async function autoRefillDesignCases() {
  try {
    const token = await getGA4Token();
    const auth = { 'Authorization': `Bearer ${token}` };
    // ★A2:J100이었다가 2026-08-01 수정 — 시트가 125행이 되면서 최근 행(A43~·C1~·D1~)을 못 읽어
    //   "미발송 0 = 큐 고갈"로 잘못 판정하고 있었음. 행수가 범위 상한과 같으면 잘림 의심할 것.
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${DESIGN_SHEET_ID}/values/${encodeURIComponent('🎨 디자인_사례!A2:J2000')}`;
    const data = await fetchJson(url, auth);
    const rows = (data.values || []).filter(r => r[0]);
    const titles = rows.map(r => String(r[3] || ''));
    // D 홈페이지 = 2026-08-01 신설(은우 "카테고리 상관없어 그냥 개쩌는 것"). 업종 무관, 홈 1페이지의 UI/UX 디테일만.
    // C 상세페이지는 은우가 수동으로 쌓는 칸이라 자동생성 대상 아님.
    const brands = [{ kr: 'A 식품', pre: 'A' }, { kr: 'B 주방기기', pre: 'B' }, { kr: 'D 홈페이지', pre: 'D' }];
    const newRows = [];
    const starved = []; // 재고 0인데 생성분이 전멸(도메인검증)한 브랜드 — DM 못 나감, 경고 대상
    // ★리필 구조 재설계 (2026-07-27) — 기존 문제 2개:
    //   ①재고 0일 때만 리필 = 매번 벼랑 끝. 한 번 실패하면 바로 발송 끊김
    //   ②한 요청에 3개를 웹서치로 찾아 330s 초과 (2026-07-27 로그: "웹서치 stream 전체 330s 초과" → 1개만 건짐)
    //   → 해결: 재고 3개 미만이면 미리 리필 + 1개씩 나눠 요청(짧아서 타임아웃 회피) + 부분 성공 인정
    // ★3 → 5 (2026-09-21). 3 이면 재고가 1~3 사이를 오가서 하루만 실패해도 바로 바닥이었다.
    //   실제로 9/9~21 발송이 끊긴 동안 B 가 1개까지 내려가 있었다. 5로 두면 4~6에서 논다.
    // ★3 → 8 (2026-09-21). 3 이면 재고가 1~3 을 오가서 하루만 실패해도 바닥이고,
    //   GAS 큐 경고(남은 2개 이하)가 은우 DM 으로 계속 나갔다. 8 이면 7~10 에서 놀아 경고가 안 뜬다.
    //   9/21 실측: A 6 · B 1 · D 2 까지 내려가 있었고 그날 아침에도 「주방기기 2일치」 경고가 갔다.
    const LOW = 8;      // 이 개수 미만이면 미리 채움(고갈 전에)
    const WANT = 3;     // 한 번 돌 때 목표 확보 수
    // ★풀 방식 (2026-09-17) — 웹서치 생성이 Actions 에서 타임아웃·도메인검증 전멸을 반복해 "재고 고갈" 경고가 계속 떴다(9/13·9/17 수동 보충).
    //   → 발송 경로에서 웹서치를 빼고, 미리 도메인 검증해 둔 design_pool.json 에서 꺼내 미발송으로 올린다.
    //   채우기 = italy-jungmiso/cx-data/bot/_stock_pool.js (로컬). 웹서치는 그 브랜드 풀이 비었을 때만 마지막 수단(최대 2회).
    //   풀 파일 저장은 시트 적재가 성공한 뒤에만(실패하면 후보 보존) — 줄어든 파일은 워크플로 "Save bot state" 가 커밋.
    const { loadPool, savePool, takeFromPool, poolDepth } = require('./design_pool');
    const pool = loadPool();
    const srcs = rows.map(r => String(r[7] || ''));
    let poolDirty = false;
    for (const b of brands) {
      const unsent = rows.filter(r => String(r[2] || '').trim() === b.kr && String(r[8] || '').trim() === '미발송').length;
      if (unsent >= LOW) continue; // 여유 있으면 skip
      const maxId = rows.filter(r => String(r[0]).charAt(0) === b.pre).reduce((mx, r) => Math.max(mx, parseInt(String(r[0]).slice(1)) || 0), 0);
      let got = 0, pulled = 0;
      // 풀에서 1개씩 꺼내 "지금" 살아있는 도메인만 적재 — 채울 때 검증했어도 몇 주 뒤 죽을 수 있다. 죽은 건 버리고 다음 것.
      while (got < WANT && pulled < 6) {
        const c = takeFromPool(pool, b.kr, 1, titles, srcs)[0];   // 제목·출처 중복은 안에서 걸러짐
        if (!c) break;
        pulled++; poolDirty = true;
        const alive = await isLiveBrandSite(c.src).catch(() => false);
        if (!alive) { console.warn('[디자인 풀] 도메인 안 살아있음, 버림:', c.title, c.src); continue; }
        newRows.push([b.pre + (maxId + 1 + got), dateStr(0), b.kr, c.title, c.sub || '', c.point || '', c.apply || '', c.src || '', '미발송', '']);
        got++;
      }
      // 풀에 아예 없을 때만 옛 웹서치(1개씩). AI OFF면 건너뜀.
      for (let attempt = 0; pulled === 0 && AI_ANALYSIS_ON && attempt < 2 && got < WANT; attempt++) {
        const gen = await generateDesignCasesViaClaude(b.kr, 1, titles).catch(() => []);
        gen.forEach((c) => {
          newRows.push([b.pre + (maxId + 1 + got), dateStr(0), b.kr, c.title, c.sub || '', c.point || '', c.apply || '', c.src || '', '미발송', '']);
          titles.push(c.title);
          got++;
        });
      }
      // 재고가 0인데 한 개도 못 건졌을 때만 "고갈" 경고
      if (got === 0 && unsent === 0) starved.push(b.kr);
    }
    // ★풀이 얕으면 봇이 직접 채운다 — 이게 수동이라 3개월간 같은 일을 반복했다(2026-09-21).
    //   시트 적재와 별개라 여기서 바로 저장한다(시트에 올릴 게 없어도 풀은 채워져야 한다).
    if (await fillPoolViaAI(pool, brands, titles, srcs)) poolDirty = true;
    const poolLow = brands.filter(b => (pool[b.kr] || []).length <= 2).map(b => b.kr + ' ' + (pool[b.kr] || []).length + '개');
    if (newRows.length) {
      // ★getGA4Token은 읽기전용(403) → 쓰기는 GAS(시트 소유) 통해서
      await postToAppsScript({ action: 'append_design_cases', rows: newRows }, APPS_SCRIPT_URL);
      if (poolDirty) savePool(pool);   // 적재 성공 후에만 풀에서 제거 확정(GAS 실패 시 후보 보존)
      console.log('[디자인 케이스북 자동보충]', newRows.map(r => r[0] + ' ' + r[3]).join(' / '), '| 풀 잔여:', poolDepth(pool));
    } else {
      if (poolDirty) savePool(pool);   // 꺼낸 게 전부 죽은 도메인이었을 때 — 버린 것만 반영
      if (!starved.length) console.log('[디자인 케이스북] 재고 충분 — 보충 없음 | 풀 잔여:', poolDepth(pool));
    }
    if (poolLow.length) console.warn('[디자인 풀 부족]', poolLow.join(' · '), '— cx-data/bot/_stock_pool.js 로 채울 것');
    if (starved.length) console.warn('[디자인 재고 고갈]', starved.join('·'), '— 미발송 0 + 풀 비어 있음, DM 안 나감(풀 채울 것)');

    // ★자가점검 (2026-09-23) — 은우 「주마다 같은 말을 반복하고 싶지 않다」.
    //   같은 사이트가 8월·9월에 두 번 나간 게 5쌍이었는데(linear·family·teenage·arc·superlist)
    //   아무도 몰랐고 은우가 발견했다. 매일 세어서 숫자로 남긴다 — 다시 생기면 로그에 바로 뜬다.
    //   0 이 아니면 은우 DM 으로도 알린다(조용히 쌓이는 게 제일 나쁘다).
    try {
      // 판정 규칙 — 헛알림을 막으려고 좁게 잡는다(2026-09-23 실측으로 조정):
      //   ①같은 칸 안에서만 본다. 칸이 다르면 일부러 겹치는 것(A=브랜드 얘기, D=그 브랜드 첫 화면 얘기).
      //   ②C 상세페이지는 한 브랜드의 여러 상품을 보는 칸이라 같은 도메인이 여러 번인 게 정상.
      //   ③마켓플레이스도 같은 이유로 제외.
      //   ④이미 나간 것은 되돌릴 수 없으니 세기만 하고, 알림은 「아직 안 나간 중복」에만.
      //   이 네 가지를 안 걸면 43건이 떠서 매일 헛알림이 간다(처음 만들 때 실제로 그랬다).
      const dOf = (u) => { let x = String(u || '').trim().toLowerCase(); const i = x.indexOf('://'); if (i >= 0) x = x.slice(i + 3); x = x.split('/')[0].split('?')[0]; return x.slice(0, 4) === 'www.' ? x.slice(4) : x; };
      const MARKET = ['kurly.com', 'smartstore.naver.com', 'coupang.com', 'gmarket.co.kr', '11st.co.kr', 'ohou.se', 'naver.com'];
      const firstSeen = new Map(); const dupOpen = []; let dupSent = 0; const thin = [];
      rows.forEach((r) => {
        const id = String(r[0] || ''); const d = dOf(r[7]); if (!id || !d) return;
        const cat = id.charAt(0), unsent = String(r[8] || '').trim() === '미발송';
        if (cat !== 'C' && !MARKET.some((m) => d.endsWith(m))) {
          const key = cat + '|' + d;
          if (firstSeen.has(key)) { if (unsent) dupOpen.push(`${id}=${firstSeen.get(key)}(${d})`); else dupSent++; }
          else firstSeen.set(key, id);
        }
        if (unsent && (String(r[5] || '').length < 20 || String(r[6] || '').length < 20)) thin.push(id);
      });
      const unsentAll = rows.filter((r) => String(r[8] || '').trim() === '미발송').length;
      console.log(`[사례집 점검] 미발송 ${unsentAll} · 중복(안 나간 것) ${dupOpen.length} · 중복(이미 나감) ${dupSent} · 얇음 ${thin.length} · 풀 ${poolDepth(pool)}`);
      if (dupOpen.length || thin.length) {
        const dupRows = dupOpen;
        console.warn('[사례집 점검] 중복:', dupRows.slice(0, 8).join(' '), '| 얇음:', thin.slice(0, 8).join(' '));
        await sendTelegram([
          '🎨 <b>사례집 점검에서 걸린 게 있습니다</b>',
          dupRows.length ? `· 같은 사이트가 두 번: <b>${dupRows.length}건</b> — ${dupRows.slice(0, 5).join(', ')}` : '',
          thin.length ? `· 내용이 너무 얇음(미발송): <b>${thin.length}건</b> — ${thin.slice(0, 5).join(', ')}` : '',
          '',
          '고치는 법: <code>node cx-data/bot/_case_dedup_d.js --run</code> (중복을 지우지 않고 상태만 「중복」으로)',
        ].filter(Boolean).join('\n')).catch(() => {});
      }
    } catch (e) { console.warn('[사례집 점검] 실패:', e.message); }
    // ── 채택 → 적용 회수 점검 (2026-09-29 은우 「참고 많이 하는 스타일」 — 채택에서 끝나면 남는 게 없다) ──
    //    「✅ 사례집_적용」(사례집 카드의 ✓ 단추가 기록) 과 대조해, 채택인데 적용 표시가 없는 카드를 센다.
    //    매일은 로그만, 월요일에만 DM 1통(개인). 키 = 카드 제목이라 정규화해서 비교한다.
    try {
      const apUrl = `https://sheets.googleapis.com/v4/spreadsheets/${DESIGN_SHEET_ID}/values/${encodeURIComponent("'✅ 사례집_적용'!A2:A2000")}`;
      const apData = await fetchJson(apUrl, auth).catch(() => null);   // 탭이 아직 없으면(첫 표시 전) 조용히 넘어간다
      if (apData) {
        const normT = (t) => String(t || '').toLowerCase().replace(/\s+/g, '').replace(/[^a-z0-9가-힣]/g, '');
        const apSet = new Set((apData.values || []).map((r) => normT(r[0])).filter(Boolean));
        const adopted = rows.filter((r) => String(r[8] || '').trim() === '채택');
        const wait = adopted.filter((r) => !apSet.has(normT(r[3])));
        console.log(`[사례집 적용 점검] 채택 ${adopted.length} · 적용 표시 ${apSet.size} · 아직 안 옮김 ${wait.length}`);
        // 12/21 1창 T606 은우 「알림 끄기」 — 월요일 「채택했는데 안 옮긴 사례 N장」 DM 끔(사례가 바로 채택돼 매주 의미 없이 늘어남 · 숫자는 위 로그에만)
      }
    } catch (e) { console.warn('[사례집 적용 점검] 실패:', e.message); }
    // ── 🗂 레퍼 모음 주간 보고 (12/21 1창 T606 은우 「레퍼 모으는 건 그냥 한 번에 보고」) ──
    //    디자인 사례·해외 상품 카드는 단추 없이 바로 채택되고, 카톡 광고(금 18:30)·인스타는 저절로 쌓인다 → 월요일 아침 한 통으로만 알림.
    //    세는 곳 = 라이브 케이스북 d_items.json(매일 07:40 casebook_daily 가 구움) · 칸 d(날짜) 가 지난 7일인 것
    if (new Date(Date.now() + 9 * 3600e3).getUTCDay() === 1) {
      try {
        const dj = await fetchJson('https://design-casebook.vercel.app/d_items.json', {});
        const since = new Date(Date.now() + 9 * 3600e3 - 7 * 864e5).toISOString().slice(0, 10);
        const c = {};
        (dj.items || []).forEach((o) => { if (String(o.d || '') >= since) c[o.t] = (c[o.t] || 0) + 1; });
        const KIND = [['a', '식품 홈'], ['b', '주방 홈'], ['d', '홈페이지'], ['c', '상세'], ['p', '해외 상품'], ['i', '인스타'], ['k', '카톡 광고'], ['u', 'UX'], ['v', '앱 효과'], ['m', '모션']];
        const parts = KIND.filter(([k]) => c[k]).map(([k, n]) => `${n} ${c[k]}`);
        const total = parts.length ? Object.values(c).reduce((s, n) => s + n, 0) : 0;
        await sendTelegram([
          `🗂 <b>지난주 모은 레퍼 ${total}장</b> (${since.slice(5).replace('-', '/')}~ · 바로 케이스북에 들어감)`,
          parts.length ? '· ' + parts.join(' · ') : '· 새로 들어온 것 없음',
          '',
          '하실 일 없음 · 보기 — design-casebook.vercel.app',
        ].join('\n')).catch(() => {});
        console.log(`[레퍼 주간 보고] ${since}~ ${JSON.stringify(c)}`);
      } catch (e) { console.warn('[레퍼 주간 보고] 실패:', e.message); }
    }
    return newRows.length;
  } catch (e) { console.error('[디자인 자동보충]', e.message); return 0; }
}

// ── 🏁 캠페인 종료 정산 — 어제 종료된 공구/광고의 최종 성적 자동 집계 (2026-07-07 은우 요청) ──
// 공구&광고 시트의 상품번호(S열) 기반. cafe24 전용상품 실매출 = 진실. 늦은 결제 감안 D+2가 최종.
// ── 📣 진행중 캠페인 유입→전환 (2026-07-09 은우 요청) — 활성 공구/광고의 누적 3축을 단톡방 일간에 ──
// 유입=go.italy 실클릭(인앱 포함)+GA4 세션, 구매=cafe24 전용상품(진실). UTM시트에서 슬러그·캠페인명 자동 매칭.
const CLICKLOG_BOT_UA = /axios|curl|python|node-fetch|bot|spider|crawl|Headless|monitor|uptime|Go-http|facebookexternalhit|meta-externalagent/i;
async function getActivePromoFunnel(promos) {
  try {
    const actives = (promos || []).filter(p => p.active && p.productNo);
    if (!actives.length) return '';
    const token = await getGA4Token();
    if (!token) return '';
    const auth = { 'Authorization': 'Bearer ' + token };
    const normN = s => String(s || '').toLowerCase().replace(/공구|광고|바질페스토/g, '').replace(/[^가-힣a-z0-9]/g, '');
    // UTM 시트에서 캠페인명(E)·슬러그(H) 매칭
    const utm = await fetchJson(`https://sheets.googleapis.com/v4/spreadsheets/1nxnsbqQSxv-lRcCDsUh6r16qoyeywVRJhPScd2N21bA/values/${encodeURIComponent('🔗 UTM 링크!A1:J200')}`, auth);
    const urows = utm.values || [];
    actives.forEach(p => {
      p._camps = []; p._slugs = [];
      const key = normN(p.who);
      if (!key) return;
      urows.forEach(r => {
        if (!normN(r[0]).includes(key) && !normN(r[1]).includes(key)) return;
        if (r[4] && !p._camps.includes(r[4])) p._camps.push(String(r[4]));
        const m = String(r[7] || '').match(/go\.italy-jungmiso\.com\/([\w-]+)/);
        if (m && !p._slugs.includes(m[1])) p._slugs.push(m[1]);
      });
    });
    // 클릭로그 1회 로드 → 캠페인별 집계
    let clicks = [];
    try {
      const cl = await fetchJson(`https://sheets.googleapis.com/v4/spreadsheets/1nxnsbqQSxv-lRcCDsUh6r16qoyeywVRJhPScd2N21bA/values/${encodeURIComponent('📊 단축링크_클릭!A2:D50000')}`, auth); // ★A2:D9000이면 로그 12000행 넘어 최근 클릭 잘림→실클릭 0 오표시 (2026-07-22 fix)
      clicks = (cl.values || []).filter(c => !CLICKLOG_BOT_UA.test(String(c[3] || '')));
    } catch (e) { }
    const kd = ts => { const m = String(ts).match(/(\d{4})[.\-]\s*(\d{1,2})[.\-]\s*(\d{1,2})/); return m ? `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}` : ''; };
    // GA4 세션 (모든 활성 캠페인 한 번에)
    const allCamps = actives.flatMap(p => p._camps).filter(Boolean);
    const gaMap = {};
    if (allCamps.length) {
      const g = await ga4FetchIt(token, { dateRanges: [{ startDate: actives.reduce((a, p) => a < p.start ? a : p.start, dateStr(0)), endDate: dateStr(0) }], metrics: [{ name: 'sessions' }], dimensions: [{ name: 'sessionCampaignName' }], dimensionFilter: { filter: { fieldName: 'sessionCampaignName', inListFilter: { values: allCamps } } } });
      (g.rows || []).forEach(x => gaMap[x.dimensionValues[0].value] = +x.metricValues[0].value);
    }
    const lines = [];
    for (const p of actives) {
      const myClicks = clicks.filter(c => p._slugs.includes(String(c[1] || '')) && kd(c[0]) >= p.start);
      const inapp = myClicks.filter(c => /Instagram|FBAN|FBAV|Threads/i.test(String(c[3] || ''))).length;
      const gaS = p._camps.reduce((a, c) => a + (gaMap[c] || 0), 0);
      const sales = await getCafe24SalesByProduct(p.start, dateStr(0));
      const pd = sales.byProduct[String(p.productNo)] || { count: 0, amount: 0 };
      // ★"건"이 아니라 수량이었음(옵션상품은 주문수와 다름) + 크로스셀 별도 표기 (2026-08-01)
      const bk = sales.basketBy ? sales.basketBy(p.productNo) : { orders: 0, amount: 0 };
      const cross = Math.round(bk.amount - pd.amount);
      lines.push(`${p.type === '공구' ? '🟠' : '🔵'} <b>${p.who}</b> (${p.start.slice(5).replace('-', '/')}~ 누적)`
        + `\n· 유입: 실클릭 ${myClicks.length}${inapp ? ` (인앱 ${inapp})` : ''}${gaS ? ` · GA4 ${gaS}세션` : ''}`
        + `\n· 구매: #${p.productNo} <b>${pd.count}개 · ${formatMoney(Math.round(pd.amount))}</b> (전용상품만${bk.orders ? ` · 주문 ${bk.orders}건` : ''})`
        + (cross > 0 ? `\n· 크로스셀 포함 총매출 <b>${formatMoney(Math.round(bk.amount))}</b> (+${formatMoney(cross)}, ${Math.round(cross / bk.amount * 100)}%)` : ''));
    }
    return lines.length ? `\n\n📣 <b>진행중 캠페인</b> (시작~지금 · 구매=cafe24 진실)\n${lines.join('\n')}` : '';
  } catch (e) { console.error('[진행중 캠페인 퍼널]', e.message); return ''; }
}

async function getPromoWrapups(promoSchedule) {
  try {
    const yday = dateStr(1);
    const ended = (promoSchedule || []).filter(p => p.end === yday);
    if (!ended.length) return '';
    const lines = [];
    for (const p of ended) {
      let line = `${p.type === '공구' ? '🟠' : '🔵'} <b>${p.who}</b> ${p.type} 종료 (${p.start.slice(5)}~${p.end.slice(5)})`;
      if (p.productNo) {
        const s = await getCafe24SalesByProduct(p.start, p.end);
        const pd = s.byProduct[p.productNo] || { count: 0, amount: 0 };
        const bk = s.basketBy ? s.basketBy(p.productNo) : { orders: 0, amount: 0 };
        const cr = Math.round(bk.amount - pd.amount);
        line += `\n· 💰 전용상품 #${p.productNo}: <b>${pd.count}개 · ${formatMoney(Math.round(pd.amount))}</b>${bk.orders ? ` (주문 ${bk.orders}건)` : ''}`;
        if (cr > 0) line += `\n· 🛒 크로스셀 포함 총매출: <b>${formatMoney(Math.round(bk.amount))}</b> (+${formatMoney(cr)}, ${Math.round(cr / bk.amount * 100)}%) — 재계약 협상 근거`;
      } else {
        line += `\n· ⚠️ 상품번호 미기입(공구&광고 시트 상품번호 열) — 매출 자동집계 불가`;
      }
      lines.push(line);
    }
    return `\n\n🏁 <b>캠페인 종료 정산</b> (cafe24 실매출·기간 내)\n${lines.join('\n')}\n※ 늦은 결제 반영 위해 D+2 숫자가 최종`;
  } catch (e) { console.error('[종료 정산]', e.message); return ''; }
}

// ── 데일리 데이터 신호 (어제 vs 직전7일평균) — DM이 공구만/평이하지 않게 "변한 것"을 매일 ──
// 2026-06-29: 은우 "개인DM 평이하고 공구만 옴". 담기율·채널 급변을 매일 다른 실데이터로.
// ★2026-08-27 은우 결정 — 매일은 "끊김"만, 흔들림은 주간으로.
//   근거(14일 실측): 확인거리 26건 중 알림 덕에 처음 안 사건이 0건이었다.
//     · 직접유입 급락 3건 = 전부 같은 오탐(8/20 공구 시작일 1,247이 7일평균에 남아 계속 울림)
//     · 오가닉 담기율 7건 = ↓64 ↓66 ↓54 ↑60 ↓51 ↓59 ↑92 로 며칠 간격 진동 = 신호 아님
//     · 메타·구글 ↓93%(8/13)은 8/10~12 광고중단의 뒤늦은 반영이라 이미 알던 일
//   ★이 파일에 이미 같은 교훈이 있었다(7/29 "하루 단위는 신호가 아니라 잡음") — 오가닉에만 적용돼 있던 걸 전체로 넓힌다.
//   mode='daily'  : 데이터 신뢰성 경보(📛)와 끊김(0에 가까움)만. 사람이 매일 볼 값어치가 있는 것.
//   mode='weekly' : 흔들림(±% 급변)까지.
//   ⚠️지금 weekly 로 부르는 곳은 없다 — 일부러 그렇게 뒀다.
//     이 함수의 비교는 "어제 vs 직전7일"로 박혀 있어서, 그대로 주간에 붙이면 같은 깨진 비교를 옮기는 것뿐이다.
//     주간 보고엔 이미 채널별 매출·채널 퍼널이 있으니 추세는 거기서 본다(있는 걸 또 만들지 말 것).
//     정말 주간 흔들림이 필요해지면 날짜를 인자로 빼서 "이번주 vs 지난주"로 바꾼 뒤에 켤 것.
//   ⚠️매출·재고·결제는 여기서 다루지 않는다 — 각각 09:01 매출봇 · 18:01 재고봇 · 08:40 payment_watch 가 이미 본다.
async function getDailySignals(mode) {
  const SWING = (mode === 'weekly');   // 흔들림 알림을 낼 것인가
  const out = [];
  try {
    const token = await getGA4Token();
    const y = dateStr(1), p0 = dateStr(8), p1 = dateStr(2); // 어제 / 직전7일(어제 제외)
    // ★2026-07-29 개편 (은우 실측으로 기존 로직 폐기)
    //   폐기 이유 ①오가닉 일별 조회가 170~500뿐이라 담기율이 4.0%~31.9%로 널뜀 = 하루 단위는 신호가 아니라 잡음.
    //            ②GA4 소스분류가 흔들리면(광고 랜딩 /surl/P/88이 (not set)으로 하루 133건 샘) 광고 트래픽이
    //              오가닉 통에 섞여 담기율을 끌어내림 → "오가닉도 하락 = 사이트 점검(은우)" 오진이 남았음.
    //   개편 = 광고는 하루(표본 1,400대라 신뢰) / 오가닉은 3일 묶음(표본 500+ 확보)으로 분리 판정.
    const splitRates = async (s, e) => {
      const r = await ga4FetchIt(token, { dateRanges: [{ startDate: s, endDate: e }], metrics: [{ name: 'eventCount' }], dimensions: [{ name: 'eventName' }, { name: 'sessionDefaultChannelGroup' }], dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: ['view_item', 'add_to_cart'] } } } });
      const ad = { v: 0, a: 0 }, og = { v: 0, a: 0 }, un = { v: 0, a: 0 };
      (r.rows || []).forEach(x => {
        const ev = x.dimensionValues[0].value, ch = x.dimensionValues[1].value, n = +x.metricValues[0].value;
        // ★Unassigned = GA4가 출처를 못 잡은 것. 오가닉에 넣으면 광고 유실분이 섞여 오가닉 담기율을 깎아먹음
        //   (7/29 실측: Unassigned 32→177/일로 5.5배, 같은 기간 Cross-network 1429→817/일. 광고가 미분류로 샌 것)
        const t = /Paid|Cross-network|Display/i.test(ch) ? ad : (/Unassigned/i.test(ch) ? un : og);
        if (ev === 'view_item') t.v += n; else t.a += n;
      });
      ad.rate = ad.v ? ad.a / ad.v * 100 : 0; og.rate = og.v ? og.a / og.v * 100 : 0;
      return { ad, og, un };
    };
    // ★"뭐가 통했나"를 은우한테 묻지 말고 봇이 찾는다 (2026-08-20 은우 지적).
    //   담기율이 뛰면 **착지페이지별로 두 구간을 비교**해 어디가 올렸는지 찍고, 못 찾으면 그렇다고 말한다.
    //   실측(8/20): 오가닉 담기율 12.1%의 정체는 홈(10.7%→35.3%)이었고, 같은 기간 레시피는 154세션인데 3.9%였다.
    const whatWorked = async (curS, curE, preS, preE, organicOnly) => {
      try {
        const flt = organicOnly ? { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { matchType: 'CONTAINS', value: 'Organic' } } }
          : { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { matchType: 'PARTIAL_REGEXP', value: 'Paid|Cross-network|Display' } } };
        const grab = async (a, b) => {
          const r = await ga4FetchIt(token, {
            dateRanges: [{ startDate: a, endDate: b }], dimensions: [{ name: 'landingPagePlusQueryString' }],
            metrics: [{ name: 'sessions' }, { name: 'addToCarts' }], dimensionFilter: flt, limit: 60,
          });
          const m = {};
          (r.rows || []).forEach(x => {
            const k = decodeURIComponent(x.dimensionValues[0].value).slice(0, 40);
            const v = x.metricValues.map(z => +z.value);
            m[k] = [(m[k] ? m[k][0] : 0) + v[0], (m[k] ? m[k][1] : 0) + v[1]];
          });
          return m;
        };
        const A = await grab(preS, preE), B = await grab(curS, curE);
        const rows = Object.keys(B).filter(k => B[k][0] >= 15 && k && k.charAt(0) === '/').map(k => {   // ★(not set)·빈 키 제외 — 페이지가 아니라 측정 공백이다(2026-08-25)
          const a = A[k] || [0, 0], b = B[k];
          const ra = a[0] ? a[1] / a[0] * 100 : 0, rb = b[1] / b[0] * 100;
          return { k, ra, rb, gain: b[1] - Math.round(a[1] / Math.max(a[0], 1) * b[0]) };  // 옛 비율이었다면 나왔을 담기 대비 증가분
        }).sort((x, y) => y.gain - x.gain);
        const top = rows[0];
        if (!top || top.gain <= 0) return '';
        // 같은 기간에 세션은 많은데 담기율이 낮은 페이지도 같이 짚는다 — 진짜 기회는 대개 거기다
        const weak = rows.filter(r => r.rb < 5).sort((x, y) => y.rb === x.rb ? 0 : (B[y.k][0] - B[x.k][0]))[0];
        let msg = `\n   ↳ 올린 건 ${top.k} (담기율 ${top.ra.toFixed(1)}%→${top.rb.toFixed(1)}%, 담기 +${top.gain}건)`;
        if (weak && weak.k !== top.k) msg += `\n   ↳ 반대로 ${weak.k}는 ${B[weak.k][0]}세션인데 담기율 ${weak.rb.toFixed(1)}% — 여기 손보는 게 더 큼`;
        return msg;
      } catch (e) { return '\n   ↳ (착지페이지 분해 실패 — 수동 확인 필요)'; }
    };
    // ★2026-08-21 — 내부(작업) 트래픽이 비율 지표를 통째로 망가뜨린다.
    //   8/20 실측: 전체 3,522세션 중 안산(회사 경기테크노파크·은우 집) 1,233 = 35%,
    //   그중 /skin-skin* 작업용 미리보기 착지가 1,038. 바텀시트 발행하며 우리가 낸 트래픽이다.
    //   → 분모가 부풀어 담기율이 9.0%→5.1%로 "무너진 것처럼" 보였지만 담기는 191건으로 정상이었다.
    //   평소 내부 비중은 1~9%. 15%를 넘는 날은 비율 지표를 아예 쓰지 않는다(건수만 본다).
    const internalShare = async (a, b) => {
      const one = async (flt) => {
        const body = { dateRanges: [{ startDate: a, endDate: b }], metrics: [{ name: 'sessions' }] };
        if (flt) body.dimensionFilter = flt;
        const r = await ga4FetchIt(token, body);
        return +((((r.rows || [])[0] || {}).metricValues || [{ value: 0 }])[0].value) || 0;
      };
      const skinFlt = { filter: { fieldName: 'landingPagePlusQueryString', stringFilter: { matchType: 'CONTAINS', value: '/skin-skin' } } };
      const tot = await one(null);
      const inner = await one({ orGroup: { expressions: [{ filter: { fieldName: 'city', stringFilter: { value: 'Ansan-si' } } }, skinFlt] } });
      const skin = await one(skinFlt);
      return { tot, inner, skin, pct: tot ? inner / tot * 100 : 0 };
    };
    let dirty = { pct: 0, tot: 0, inner: 0, skin: 0 };
    try { dirty = await internalShare(y, y); } catch (e) { console.error('[내부트래픽]', e.message); }
    const RATIO_OK = dirty.pct < 15;
    if (!RATIO_OK) {
      out.push(`📛 어제는 내부 트래픽 ${Math.round(dirty.pct)}% (${dirty.inner}/${dirty.tot}세션${dirty.skin ? ` · 작업용 스킨 미리보기 ${dirty.skin}` : ''})`
        + `\n   ↳ 담기율·전환율 같은 **비율 지표는 오늘 근거로 쓰지 말 것** — 분모만 부풀어 하락처럼 보인다. 담기·구매 "건수"로 볼 것`);
    }
    // ① 광고 담기율 — 어제 vs 직전7일. 어제 조회 300건 미만이면 표본 부족으로 스킵.
    const yS = await splitRates(y, y), pS = await splitRates(p0, p1);
    if (SWING && RATIO_OK && yS.ad.v >= 300 && pS.ad.rate > 0 && yS.ad.rate > 0) {
      const rel = (yS.ad.rate - pS.ad.rate) / pS.ad.rate * 100;
      if (rel <= -15) out.push(`📉 광고 담기율 어제 ${yS.ad.rate.toFixed(1)}% (7일평균 ${pS.ad.rate.toFixed(1)}%) ↓${Math.abs(Math.round(rel))}% — 소재·랜딩 점검(대표·미주 영역)`);
      else if (rel >= 25) out.push(`📈 광고 담기율 어제 ${yS.ad.rate.toFixed(1)}% (7일평균 ${pS.ad.rate.toFixed(1)}%) ↑${Math.round(rel)}%` + await whatWorked(y, y, p0, p1, false));
    }
    // ② 소스분류 이상 먼저 — 미분류(Unassigned)가 2배 넘게 튀면 채널별 지표 자체를 못 믿음.
    //    이때 오가닉 알림은 띄우지 않는다(오진의 원인이었음).
    const o3 = await splitRates(dateStr(3), dateStr(1)), oP = await splitRates(dateStr(10), dateStr(4));
    // ★2026-09-18 수정 — 미분류는 어제·그제가 「집계중」이라 항상 튄다. 그 구간으로 판정하면 매번 오탐이다.
    //   실측(9/18 09:04 발송본 vs 같은 날 재측정): 기준 9/8~14 는 25/일로 정확히 같았는데
    //   문제 구간 9/15~17 만 1,094/일 → 20/일(59건)로 떨어졌다 = GA4 가 그 사이 출처를 다시 붙인 것.
    //   같은 함정이 이 파일 3368행에도 적혀 있다(6/18 42%→0%). 그래서 **이미 집계가 끝난 구간으로만** 판정한다.
    //   조회량이 늘어난 진짜 이유는 미분류가 아니라 크리테오(Display) 유입이었다 — [[tool_ad_spend_sources]]
    const uN = await splitRates(dateStr(6), dateStr(4));    // 최근이면서 집계 끝난 3일 (4~6일 전)
    const uP = await splitRates(dateStr(13), dateStr(7));   // 그 직전 7일
    const un3 = uN.un.v / 3, unP = uP.un.v / 7;
    const unBroken = unP >= 10 && un3 / unP >= 2 && un3 >= 80;
    if (unBroken) out.push(`📛 GA4 소스분류 이상 — 출처 미분류 조회 ${Math.round(unP)}→${Math.round(un3)}/일 (${(un3 / unP).toFixed(1)}배, 4~6일 전 기준). 광고 유입이 미분류로 새는 중이라 채널별 담기율은 이 기간 판단 근거로 쓰지 말 것`);
    // ③ 오가닉 담기율 — 최근3일 vs 직전7일. 3일 조회 500건 미만이면 스킵(하루치는 아예 안 봄).
    //    ★담기율만 보면 오진한다(7/29 실측): 조회량이 같이 늘었으면 담기율 하락은 사이트 회귀가 아니라
    //      담기율 낮은 새 유입(인플루언서 링크·direct)이 섞여 평균이 희석된 것. 조회량 증감을 반드시 같이 본다.
    else if (SWING && RATIO_OK && o3.og.v >= 500 && oP.og.rate > 0 && o3.og.rate > 0) {
      const rel = (o3.og.rate - oP.og.rate) / oP.og.rate * 100;
      const vRel = ((o3.og.v / 3) - (oP.og.v / 7)) / (oP.og.v / 7) * 100; // 조회량 일평균 증감
      if (rel <= -20) {
        const diluted = vRel >= 30;
        out.push(`📉 오가닉 담기율 최근3일 ${o3.og.rate.toFixed(1)}% (직전7일 ${oP.og.rate.toFixed(1)}%) ↓${Math.abs(Math.round(rel))}%\n   ↳ 오가닉 조회 ${Math.round(oP.og.v / 7)}→${Math.round(o3.og.v / 3)}/일 ${vRel >= 0 ? '↑' : '↓'}${Math.abs(Math.round(vRel))}% → ${diluted ? '유입 늘고 담기율만 하락 = 새 유입 희석(사이트 무죄). 어느 소스가 늘었나 확인' : '유입 그대로인데 담기율 하락 = 사이트 쪽 점검(은우)'}`);
      }
      else if (rel >= 30) out.push(`📈 오가닉 담기율 최근3일 ${o3.og.rate.toFixed(1)}% (직전7일 ${oP.og.rate.toFixed(1)}%) ↑${Math.round(rel)}%` + await whatWorked(dateStr(3), dateStr(1), dateStr(10), dateStr(4), true));
    }
    const chMap2 = async (s, e) => {
      const r = await ga4FetchIt(token, { dateRanges: [{ startDate: s, endDate: e }], metrics: [{ name: 'sessions' }], dimensions: [{ name: 'sessionDefaultChannelGroup' }] });
      const m = {}; (r.rows || []).forEach(x => m[x.dimensionValues[0].value] = +x.metricValues[0].value); return m;
    };
    const yCh = await chMap2(y, y), pCh = await chMap2(p0, p1);
    // ★2026-08-21 은우 "2번은 뭐 어쩌라는거야? 미주 보고로도 보이는데" —
    //   유입 증감 자체는 광고비를 쓴 결과라 미주 영역이다. **우리가 볼 것은 "그 유입이 담기로 이어졌나"**다.
    //   그래서 유입 알림에 담기 건수를 동반한다(비율이 아니라 건수 — 분모 오염에 안 흔들린다).
    const cartMap = async (s, e) => {
      const r = await ga4FetchIt(token, {
        dateRanges: [{ startDate: s, endDate: e }], metrics: [{ name: 'eventCount' }],
        dimensions: [{ name: 'sessionDefaultChannelGroup' }],
        dimensionFilter: { filter: { fieldName: 'eventName', stringFilter: { value: 'add_to_cart' } } },
      });
      const m = {}; (r.rows || []).forEach(x => m[x.dimensionValues[0].value] = +x.metricValues[0].value); return m;
    };
    let yCart = {}, pCart = {};
    try { yCart = await cartMap(y, y); pCart = await cartMap(p0, p1); } catch (e) { console.error('[채널담기]', e.message); }
    const grp = (m, ks) => ks.reduce((a, k) => a + (m[k] || 0), 0);
    // ★for...of 로 도는 이유: 안에서 GA4를 한 번 더 조회(await)해 "어느 소스가 늘었나"를 붙인다.
    //   forEach 콜백에서는 await을 못 쓴다.
    // ★2026-08-21 — 직접유입(Direct)을 빼놓고 있었다. 8/20에 153→1,175세션(+669%)이 튀었는데 알림이 없었다.
    //   그날 정체는 우리가 낸 작업용 스킨 미리보기였다. Direct는 광고가 아니라서 원인 갈래가 다르다.
    for (const [nm, ks] of [['메타', ['Paid Social']], ['구글', ['Paid Search', 'Cross-network']], ['직접유입', ['Direct']]]) {
      const yv = grp(yCh, ks), pAvg = grp(pCh, ks) / 7;
      if (pAvg < 20) continue;
      const rel = (yv - pAvg) / pAvg * 100;
      // ★매일 볼 값어치가 있는 건 흔들림이 아니라 끊김이다(2026-08-27 은우).
      //   광고가 꺼지거나 링크가 깨지면 유입이 0에 가깝게 떨어진다 — 그건 크기가 아니라 "죽었나"로 잡는다.
      //   평균의 15%는 사실상 정지로 본다. 여기엔 요일·이상치 논쟁이 끼어들 여지가 없다.
      if (!SWING) {
        if (nm !== '직접유입' && (yv === 0 || yv < pAvg * 0.15)) {
          out.push(`📛 ${nm} 유입이 끊겼다 — 어제 ${yv} (평소 ${Math.round(pAvg)}/일)`
            + `\n   ↳ GA4를 의심하기 전에 광고 계정부터: 켜져 있나·소재 심사반려·예산 소진·랜딩 URL 깨짐 순으로`);
        }
        continue;   // 흔들림(±%)은 주간에서만 낸다
      }
      if (Math.abs(rel) >= 35) {
        // ★"뭐가 통했나"로 끝내지 않는다 — 유입 변동의 최대 원인은 광고 on/off다(8/13 실사고).
        //   급감이면 확인 순서를 박아주고, 급증이면 어느 소스가 늘었는지 봇이 찾아 붙인다.
        let why = '';
        // ★직접유입은 광고가 아니다 — 원인 갈래를 박아준다(8/20에 광고부터 의심하다 헤맸다).
        //   알림톡·친구톡은 UTM이 없어 전부 여기로 잡힌다(KTN CRM 시각표: 재입고 19:00 · 등급쿠폰 매월 1일 19:00
        //   · 레시피 격주 14:55 · 재구매 리마인더 D+21 20:00). 작업용 스킨 미리보기도 여기로 온다.
        if (nm === '직접유입') {
          out.push(`${rel > 0 ? '📈' : '📉'} 직접유입 어제 ${yv} (7일평균 ${Math.round(pAvg)}/일) ${rel > 0 ? '↑' : '↓'}${Math.abs(Math.round(rel))}%`
            + (rel > 0
              ? '\n   ↳ 광고가 아니다. 확인 순서: ①우리가 만든 트래픽인가(그날 발행·검수했으면 미리보기가 섞인다) ②CRM 발송인가(알림톡·친구톡은 UTM이 없어 전부 여기로 — 재입고 19:00·등급쿠폰 매월1일·레시피 격주 14:55) ③단톡방·인플루언서 링크'
              : '\n   ↳ 직접유입 감소는 대개 CRM 발송이 없던 날이다. 광고와 무관하니 광고 대시보드 보지 말 것'));
          continue;
        }
        if (rel > 0) {
          try {
            const srcQ = async (a, b) => {
              const r = await ga4FetchIt(token, {
                dateRanges: [{ startDate: a, endDate: b }], dimensions: [{ name: 'sessionSourceMedium' }],
                metrics: [{ name: 'sessions' }],
                dimensionFilter: { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { value: nm } } }, limit: 25,
              });
              const m = {}; (r.rows || []).forEach(x => m[x.dimensionValues[0].value] = +x.metricValues[0].value); return m;
            };
            const A = await srcQ(p0, p1), B = await srcQ(y, y);
            const top = Object.keys(B).map(k => ({ k, up: B[k] - Math.round((A[k] || 0) / 7) })).sort((x, z) => z.up - x.up)[0];
            if (top && top.up > 0) why = `\n   ↳ 늘어난 소스: ${top.k} (+${top.up}세션/일)`;
          } catch (e) { }
          // 유입만 늘고 담기가 안 따라오면 그게 우리 몫이다. 따라 늘었으면 미주 보고로 충분하니 짧게 끝낸다.
          const yc = grp(yCart, ks), pc = grp(pCart, ks) / 7;
          let cartTxt = '';
          if (pc >= 1) {
            const cRel = (yc - pc) / pc * 100;
            cartTxt = `\n   ↳ 담기 ${yc}건 (평균 ${pc.toFixed(1)}건) — `
              + (cRel >= rel * 0.6
                ? '유입만큼 담기도 늘었다 (광고 쪽 성과, 우리가 볼 것 없음)'
                : `유입은 ↑${Math.round(rel)}%인데 담기는 ${cRel >= 0 ? '↑' : '↓'}${Math.abs(Math.round(cRel))}% — **유입 질이 떨어졌다**. 어느 소재·랜딩인지 확인 필요`);
          }
          out.push(`📈 ${nm} 유입 어제 ${yv} (7일평균 ${Math.round(pAvg)}/일) ↑${Math.abs(Math.round(rel))}%` + why + cartTxt);
        } else {
          out.push(`📉 ${nm} 유입 어제 ${yv} (7일평균 ${Math.round(pAvg)}/일) ↓${Math.abs(Math.round(rel))}%`
            + '\n   ↳ 확인 순서: ①광고가 꺼졌나(메타·구글 대시보드) ②소재 심사 반려 ③그다음이 GA4 지연 — 8/13에 ↓90%가 광고 중단이었다');
        }
      }
    }
  } catch (e) { console.error('[데일리 신호]', e.message); }
  return out;
}

// ── 송마망 회의록 (RAW + 액션 + Telegram 단톡방 — Claude 프롬프트 주입용) ──
const SONGMAMANS_SHEET_ID = '1pBqKnyOQHwepzo65B_TCJ0dU-yjRL1aLs-TfEfBjXJI';
const { fetchSongmamansChat } = require('./lib/telegram_user');

async function fetchSongmamansContext() {
  try {
    const token = await getGA4Token();
    const today = dateStr(0);
    const yesterday = dateStr(1);
    // batch: RAW 최근 + 액션 + 의견_결정 + 단톡방 직접 fetch
    const ranges = [
      encodeURIComponent('📥 RAW!A2:E300'),
      encodeURIComponent('✅ 액션!A2:I100'),
      encodeURIComponent('💡 의견_결정!A2:I100'),
    ];
    const urls = ranges.map(r => `https://sheets.googleapis.com/v4/spreadsheets/${SONGMAMANS_SHEET_ID}/values/${r}`);
    const [[rawData, actData, decData], tgChat] = await Promise.all([
      Promise.all(urls.map(u => fetchJson(u, { 'Authorization': `Bearer ${token}` }))),
      fetchSongmamansChat(1).catch(e => { console.error('[단톡방 fetch 오류]', e.message); return null; }),
    ]);

    const rawRows = rawData.values || [];
    const recentRaw = rawRows.filter(r => {
      const t = String(r[0] || '');
      return t.startsWith(today) || t.startsWith(yesterday);
    }).slice(-20);

    const actions = (actData.values || []).filter(r => r[6] !== '완료' && r[2]);
    const openActions = actions.map(r => ({
      id: r[0], date: r[1], owner: r[2], content: String(r[3] || '').slice(0, 100),
      due: r[4], priority: r[5], status: r[6], by: r[7],
    }));

    const recentDecisions = (decData.values || []).filter(r => r[1]).slice(-10).map(r => ({
      id: r[0], date: r[1], topic: r[2], status: r[4], decision: String(r[5] || '').slice(0, 80), decidedAt: r[7],
    }));

    // 단톡방: 사람 메시지만 추출 (봇 출력은 분량 절약 — 봇 발화수만 카운트)
    let tgMessages = null;
    let tgBotSummary = null;
    if (tgChat) {
      tgMessages = tgChat.messages
        .filter(m => !m.isBot && m.text)
        .slice(-30)
        .map(m => `[${m.date.slice(11, 16)} ${m.senderName}] ${m.text.slice(0, 120)}`);
      tgBotSummary = Object.entries(tgChat.bySender)
        .filter(([k]) => k.includes('(bot)'))
        .map(([k, v]) => `${k}: ${v}건`)
        .join(', ');
    }

    return { recentRaw, openActions, recentDecisions, tgMessages, tgBotSummary, tgTotal: tgChat?.total };
  } catch (e) { console.error('회의록 컨텍스트 오류:', e.message); return null; }
}

// ── Meta 광고 ──────────────────────────────────────────
async function getMetaStats(since, until) {
  try {
    const fields = 'spend,impressions,reach,frequency,clicks,ctr,cpm,actions,action_values';
    const url = `https://graph.facebook.com/v19.0/${META_AD_ACCOUNT}/insights?fields=${fields}&time_range={"since":"${since}","until":"${until}"}&access_token=${META_TOKEN}`;
    const data = await fetchJson(url);
    if (!data.data?.length) return { spend:0, impressions:0, reach:0, frequency:0, clicks:0, ctr:0, cpm:0, purchases:0, revenue:0, roas:0, landing:0, viewContent:0, addToCart:0, checkout:0 };
    const d = data.data[0];
    const spend = parseFloat(d.spend||0);
    const findA = (type) => parseInt((d.actions||[]).find(a=>a.action_type===type)?.value||0);
    const purchases = findA('purchase');
    const revenue = parseFloat((d.action_values||[]).find(a=>a.action_type==='purchase')?.value||0);
    return {
      spend,
      impressions: parseInt(d.impressions||0),
      reach: parseInt(d.reach||0),
      frequency: parseFloat(d.frequency||0),
      clicks: parseInt(d.clicks||0),
      ctr: parseFloat(d.ctr||0),
      cpm: parseFloat(d.cpm||0),
      purchases,
      revenue,
      roas: spend>0 ? ((revenue/spend)*100).toFixed(0) : 0,
      landing: findA('landing_page_view'),
      viewContent: findA('view_content'),
      addToCart: findA('add_to_cart'),
      checkout: findA('initiate_checkout'),
    };
  } catch(e) { return { spend:0, impressions:0, reach:0, frequency:0, clicks:0, ctr:0, cpm:0, purchases:0, revenue:0, roas:0, landing:0, viewContent:0, addToCart:0, checkout:0 }; }
}

// 📣 메타 광고 신호 (일간 · 2026-10-20 은우 T133 「평균 CTR · 유입이 떨어진 이유 · 광고 탓인지」)
//   유입이 줄었을 때 ① 노출이 줄었나(광고비·학습) ② 클릭률이 줄었나(소재 피로) ③ 둘 다 그대로인데 유입만 줄었나(광고 탓 아님)를 한 줄로 가른다.
//   ★GA4 「Paid Social」로 판정하지 않는다 — 메타 링크 클릭과 안 맞고(35일 1.44배 · 10/17 클릭 284인데 1,359) 어제분은 덜 쌓인다.
//     메타가 직접 센 노출·링크 클릭(inline_link_clicks)만 쓴다. 클릭률 = 링크 클릭 ÷ 노출(합으로 나눔, 날마다 % 평균 X).
//   구글·카카오·네이버는 노출·클릭을 받을 길이 없다(미주 「어제 광고」는 광고비·매출만, 구글 API 는 막힘 [[tool_ad_spend_sources]]).
async function getMetaAdSignal(dataDate) {
  try {
    if (!META_TOKEN || !META_AD_ACCOUNT) return '';
    const day = (n) => { const t = new Date(dataDate + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() - n); return t.toISOString().slice(0, 10); };
    const url = `https://graph.facebook.com/v19.0/${META_AD_ACCOUNT}/insights?fields=impressions,inline_link_clicks&time_increment=1&time_range={"since":"${day(34)}","until":"${dataDate}"}&limit=100&access_token=${META_TOKEN}`;
    const data = await fetchJson(url);
    const byDay = {}; (data.data || []).forEach(x => byDay[x.date_start] = { imp: +x.impressions || 0, clk: +x.inline_link_clicks || 0 });
    const range = (a, b) => { let imp = 0, clk = 0; for (let n = a; n <= b; n++) { const v = byDay[day(n)] || { imp: 0, clk: 0 }; imp += v.imp; clk += v.clk; } return { imp, clk, ctr: imp ? clk / imp * 100 : 0 }; };
    const y = range(0, 0), p7 = range(1, 7), r7 = range(0, 6), old7 = range(28, 34), m30 = range(0, 29);
    if (!y.imp || !p7.imp) return '';
    const pImp = p7.imp / 7, pClk = p7.clk / 7;
    const dImp = (y.imp - pImp) / pImp * 100, dClk = pClk ? (y.clk - pClk) / pClk * 100 : 0, dCtr = p7.ctr ? (y.ctr - p7.ctr) / p7.ctr * 100 : 0;
    const sg = (v) => `${v >= 0 ? '+' : '-'}${Math.abs(Math.round(v))}%`;
    const man = (v) => v >= 10000 ? `${(v / 10000).toFixed(1)}만` : v.toLocaleString();
    let verdict;
    if (dImp <= -20) verdict = '→ 노출이 줄었다 = 광고비·예산·학습 확인 (미주)';
    else if (dCtr <= -15) verdict = '→ 클릭률이 떨어졌다 = 소재 쪽 (지친 소재·새 소재 확인 · 아래 소재별)';
    else verdict = '→ 노출·클릭률 평소대로 = 광고 쪽 이상 없음 · 유입이 줄었다면 광고 탓 아님 (GA4·랜딩 확인)';
    let s = `\n\n📣 <b>메타 광고</b> (어제)`
      + `\n노출 ${man(y.imp)} (${sg(dImp)}) · 링크 클릭 ${y.clk} (${sg(dClk)})`
      + `\n클릭률 <b>${y.ctr.toFixed(2)}%</b> (7일 ${p7.ctr.toFixed(2)}% · 30일 ${m30.ctr.toFixed(2)}%)`
      + `\n${verdict}`;
    // 4주 추세 — 하루 흔들림이 아니라 소재 쪽 변화는 몇 주에 걸쳐 온다(10/20 실측: 3.85% → 2.45%, 노출 +19% 인데 클릭 383 → 290/일)
    //   ★「소재 피로」로 단정하지 않는다 — 10/20 소재별로 까 보니 ①9월 주력 2개(0626 B 3.67% · 부활 0312합본 4.37%, 노출 80%)가 꺼졌고
    //     ②계속 돈 소재도 닳았고(0324 C 3.87→2.66%) ③10월 새 소재는 2.36% 였다. 셋이 섞인 결과라 「소재 문제」로 쓰고 소재별 줄로 가린다.
    if (old7.imp && r7.ctr <= old7.ctr * 0.8) {
      s += `\n⚠️ 클릭률 4주 새 ${old7.ctr.toFixed(2)}% → ${r7.ctr.toFixed(2)}% (${sg((r7.ctr - old7.ctr) / old7.ctr * 100)})`
        + ` · 광고로 오는 사람 하루 ${Math.round(old7.clk / 7)} → ${Math.round(r7.clk / 7)} = 소재 문제 (잘 되던 소재가 빠졌거나 지쳤음)`;
    }
    // 🎯 소재별 (7일 · 광고비 5만↑) — 은우 10/20 고름. 돈을 쓰는 소재 중 계정 30일 클릭률보다 확실히 높은/낮은 것만 이름으로.
    //   새 소재는 「그 전」 숫자가 없어서 「얼마나 떨어졌나」 대신 「지금 얼마나 받나」로 본다.
    try {
      let aurl = `https://graph.facebook.com/v19.0/${META_AD_ACCOUNT}/insights?level=ad&fields=ad_name,spend,impressions,inline_link_clicks&time_range={"since":"${day(6)}","until":"${dataDate}"}&limit=500&access_token=${META_TOKEN}`;
      const ads = [];
      while (aurl) { const j = await fetchJson(aurl); (j.data || []).forEach(x => ads.push({ n: String(x.ad_name || '').replace(/\s*\(본진\)\s*$/, ''), sp: +x.spend || 0, imp: +x.impressions || 0, clk: +x.inline_link_clicks || 0 })); aurl = j.paging && j.paging.next; }
      const base = m30.ctr, big = ads.filter(a => a.sp >= 50000 && a.imp >= 1000).map(a => ({ ...a, ctr: a.clk / a.imp * 100 }));
      const good = big.filter(a => a.ctr >= base * 1.1).sort((a, b) => b.ctr - a.ctr).slice(0, 2);
      const weak = big.filter(a => a.ctr <= base * 0.8).sort((a, b) => b.sp - a.sp).slice(0, 3);
      const fmt = (a) => `${a.n} ${a.ctr.toFixed(2)}% (${Math.round(a.sp / 10000)}만)`;
      if (good.length || weak.length) {
        s += `\n🎯 소재별 (7일 · 광고비 5만↑ · 기준 ${base.toFixed(2)}%)`;
        if (good.length) s += `\n· 잘 됨: ${good.map(fmt).join(' · ')}`;
        if (weak.length) s += `\n· 약함: ${weak.map(fmt).join(' · ')}`;
      }
    } catch (e) { console.error('[메타 소재별]', e.message); }
    s += `\n<i>구글·카카오·네이버는 노출·클릭 숫자 없음 (미주 「어제 광고」엔 광고비·매출만)</i>`;
    return s;
  } catch (e) { console.error('[메타 광고 신호]', e.message); return ''; }
}

// 캠페인별 메타 성과 (주간 스냅샷용) — 메타 자체 추적이라 UTM 불필요·정확
async function getMetaByCampaign(since, until) {
  try {
    const fields = 'campaign_name,spend,ctr,actions,action_values';
    const url = `https://graph.facebook.com/v19.0/${META_AD_ACCOUNT}/insights?level=campaign&fields=${fields}&time_range={"since":"${since}","until":"${until}"}&limit=200&access_token=${META_TOKEN}`;
    const data = await fetchJson(url);
    if (!data.data?.length) return [];
    return data.data.map(d => {
      const spend = parseFloat(d.spend || 0);
      const purchases = parseInt((d.actions || []).find(a => a.action_type === 'purchase')?.value || 0);
      const revenue = parseFloat((d.action_values || []).find(a => a.action_type === 'purchase')?.value || 0);
      return {
        campaign: (d.campaign_name || '(이름없음)').slice(0, 60),
        spend: Math.round(spend),
        revenue: Math.round(revenue),
        roas: spend > 0 ? Math.round((revenue / spend) * 100) : 0,
        ctr: parseFloat((d.ctr || 0)).toFixed(2),
        purchases,
      };
    }).sort((a, b) => b.spend - a.spend);
  } catch (e) { console.error('[캠페인별 메타 오류]', e.message); return []; }
}

// GA4 채널·신규재방문 슬라이스 (임의 주간 범위, 백필 가능)
async function getGA4Slices(since, until) {
  try {
    const token = await getGA4Token();
    const dr = { startDate: since, endDate: until };
    const [chRes, utRes] = await Promise.all([
      ga4Fetch(token, { dateRanges:[dr], metrics:[{name:'sessions'},{name:'ecommercePurchases'}], dimensions:[{name:'sessionDefaultChannelGroup'}] }),
      ga4Fetch(token, { dateRanges:[dr], metrics:[{name:'sessions'},{name:'ecommercePurchases'}], dimensions:[{name:'newVsReturning'}] }),
    ]);
    const channels = (chRes.rows || []).map(r => ({
      channel: r.dimensionValues[0].value || '(미지정)',
      sessions: parseInt(r.metricValues[0].value),
      conv: parseInt(r.metricValues[1].value),
    })).sort((a, b) => b.sessions - a.sessions);
    const userType = (utRes.rows || []).map(r => ({
      type: r.dimensionValues[0].value,
      sessions: parseInt(r.metricValues[0].value),
      conv: parseInt(r.metricValues[1].value),
    }));
    return { channels, userType };
  } catch (e) { console.error('[GA4 슬라이스 오류]', e.message); return { channels: [], userType: [] }; }
}

async function getMetaLandingPage() {
  try {
    const url = `https://graph.facebook.com/v19.0/${META_AD_ACCOUNT}/ads?fields=creative&filtering=[{"field":"effective_status","operator":"IN","value":["ACTIVE"]}]&limit=1&access_token=${META_TOKEN}`;
    const ads = await fetchJson(url);
    const creativeId = ads.data?.[0]?.creative?.id;
    if (!creativeId) return null;
    const c = await fetchJson(`https://graph.facebook.com/v19.0/${creativeId}?fields=object_story_spec&access_token=${META_TOKEN}`);
    const rawLink = c.object_story_spec?.video_data?.call_to_action?.value?.link
                 || c.object_story_spec?.link_data?.link
                 || '';
    const productNos = [...rawLink.matchAll(/surl\/p\/(\d+)/g)].map(m => parseInt(m[1]));
    const displayUrl = productNos.length ? productNos.map(n => `#${n}`).join(', ') : (rawLink.split('%20')[0] || null);
    return { url: displayUrl || null, productNos };
  } catch(e) { return { url: null, productNos: [] }; }
}

// ── P0: ACTIVE 광고 23개 URL 형식 검증 (2026-05-21 incident 재발 방지) ──
// 정상: https://italy-jungmiso.com/surl/p/{숫자}  (옵션 ?utm_*)
// 깨짐: 공백 합침, 두 URL, surl/p/숫자 외 path
async function auditMetaAdUrls() {
  try {
    const fields = 'name,effective_status,creative{object_story_spec}';
    const filter = encodeURIComponent('[{"field":"effective_status","operator":"IN","value":["ACTIVE"]}]');
    const url = `https://graph.facebook.com/v19.0/${META_AD_ACCOUNT}/ads?fields=${fields}&filtering=${filter}&limit=100&access_token=${META_TOKEN}`;
    const data = await fetchJson(url);
    if (!data.data?.length) return { total: 0, broken: [], healthy: 0 };

    // 정상으로 인정하는 단일 클린 URL: surl 단축링크 또는 카페24 표준 상품페이지(자사몰 전체가 쓰는 형식)
    // 대소문자 무관(/surl/P/83도 서버가 정상 처리 — 2026-06-26 실측 확인, 대문자 P 헛경보 fix)
    const SURL_RE   = /^https:\/\/italy-jungmiso\.com\/surl\/p\/\d+(?:\?[^\s%]*)?$/i;
    const DETAIL_RE = /^https:\/\/italy-jungmiso\.com\/product\/detail\.html\?product_no=\d+(?:&[^\s%]*)?$/i;
    const broken = [];        // 진짜 깨짐(JS 에러 유발): %20·공백·여러 URL 합침
    const nonStandard = [];   // 작동은 하나 UTM 단축링크 표준(/surl/p) 아님 — 추적 누락 가능
    let healthy = 0;

    for (const ad of data.data) {
      const spec = ad.creative?.object_story_spec || {};
      const link = spec.video_data?.call_to_action?.value?.link
                || spec.link_data?.link
                || '';
      if (!link) continue;
      const malformed = link.includes('%20') || / /.test(link) || (link.match(/https?:\/\//g) || []).length > 1;
      if (malformed) {
        const reason = (link.includes('%20') || / /.test(link)) ? '공백/%20 포함' : '여러 URL 합침';
        broken.push({ id: ad.id, name: ad.name, link: link.slice(0, 120), reason });
      } else if (SURL_RE.test(link)) {
        healthy++;
      } else if (DETAIL_RE.test(link)) {
        nonStandard.push({ id: ad.id, name: ad.name, link: link.slice(0, 120), reason: '표준 상품URL(작동 OK·UTM 없음)' });
      } else {
        broken.push({ id: ad.id, name: ad.name, link: link.slice(0, 120), reason: '알 수 없는 형식' });
      }
    }
    return { total: data.data.length, broken, nonStandard, healthy };
  } catch (e) { console.error('[광고 URL 검증 오류]', e.message); return null; }
}

// ── GA4 액세스 토큰 ────────────────────────────────────
async function getGA4Token() {
  const body = Buffer.from(`client_id=${ga4Config.client_id}&client_secret=${ga4Config.client_secret}&refresh_token=${ga4Config.refresh_token}&grant_type=refresh_token`);
  const res = await new Promise((resolve, reject) => {
    const req = https.request({ hostname:'oauth2.googleapis.com', path:'/token', method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded','Content-Length':body.length} }, (r)=>{ let d=''; r.on('data',c=>d+=c); r.on('end',()=>resolve(JSON.parse(d))); });
    req.on('error', reject); req.write(body); req.end();
  });
  return res.access_token;
}

function ga4Fetch(token, body) {
  return new Promise((resolve, reject) => {
    const s = JSON.stringify(body);
    const req = https.request({ hostname:'analyticsdata.googleapis.com', path:`/v1beta/properties/${ga4Config.property_id}:runReport`, method:'POST', headers:{'Authorization':`Bearer ${token}`,'Content-Type':'application/json','Content-Length':Buffer.byteLength(s)} }, (res)=>{ res.setEncoding('utf8'); let d=''; res.on('data',c=>d+=c); res.on('end',()=>{ const j = JSON.parse(d); warnIfTruncated(body, j); resolve(j); }); });
    req.on('error', reject); req.write(s); req.end();
  });
}
// ★GA4 결과가 줄 제한에서 조용히 잘리면 알린다 (2026-09-28, 재발 방지 P2)
//   9/24 실측: 주간 담기율이 3,000줄 제한에 걸려 41~84% 를 버리고 있었다. 에러가 안 나서 몇 주를 몰랐다.
//   「상위 N개」 조회(orderBys 있음)는 일부러 자르는 것이라 뺀다 — 전부 받아야 하는 조회만 본다.
//   로그에만 남긴다(보고 본문엔 안 섞음). 한 번 돌 때 같은 모양은 한 번만.
const _ga4TruncSeen = new Set();
function warnIfTruncated(body, j) {
  try {
    if (!j || !j.rowCount || !Array.isArray(j.rows) || j.rows.length >= j.rowCount) return;
    if (body && Array.isArray(body.orderBys) && body.orderBys.length) return;
    const dims = ((body && body.dimensions) || []).map(x => x.name).join(',');
    const key = dims + '|' + (body && body.limit);
    if (_ga4TruncSeen.has(key)) return;
    _ga4TruncSeen.add(key);
    console.warn(`[GA4] ⚠️결과가 잘림 — ${j.rowCount}줄 중 ${j.rows.length}줄만 받음 (차원 ${dims || '없음'} · limit ${body && body.limit}). 이 숫자로 만든 값은 틀릴 수 있다`);
  } catch (e) { }
}

// ★2026-12-07 T540 (은우 「주간보고 데이터부터 보자 · 카마솥 거 넣어 · 일간도」 → 표 보고 「오케이」)
//   GA4 속성 하나에 두 몰(italy-jungmiso.com · ka-masot.com)이 같이 쌓인다 — 그동안 이태리 보고가 카마솥 방문까지 셌다
//   (12/1~12/7 실측: 세션 9,351 중 카마솥 1,220 · SNS 유입 급증의 61%가 카마솥 공구 링크).
//   이태리 = 카마솥 주소만 뺀 것(주소 없는 외부결제 MP 구매 = 이태리 주문이라 남김 · pushExternalOrdersToGA4 는 이태리 몰만 보냄)
//   카마솥 = ka-masot 주소만 → 보고에 칸을 따로 둔다.
const GA4_HOST_KM = { filter: { fieldName: 'hostName', stringFilter: { matchType: 'CONTAINS', value: 'ka-masot' } } };
const GA4_HOST_NOT_KM = { notExpression: GA4_HOST_KM };
function ga4Host(body, f) {
  if (!body.dimensionFilter) return { ...body, dimensionFilter: f };
  return { ...body, dimensionFilter: { andGroup: { expressions: [body.dimensionFilter, f] } } };
}
// 카마솥 GA4 채널별 세션·구매 (주간·일간 같이 씀) → { sessions, purchases, channels:[{name,sessions,purchases}] }
// 이태리만 세는 조회 (12/7 T540) — 카마솥 주소를 빼고 GA4 에 묻는다. 주소 없는 외부 결제 구매(MP)는 남는다(이태리 것)
function ga4FetchIt(token, body) { return ga4Fetch(token, ga4Host(body, GA4_HOST_NOT_KM)); }
async function getGA4KamasotRange(token, startDate, endDate) {
  const r = await ga4Fetch(token, ga4Host({ dateRanges:[{ startDate, endDate }], metrics:[{name:'sessions'},{name:'ecommercePurchases'}], dimensions:[{name:'sessionDefaultChannelGroup'}] }, GA4_HOST_KM));
  const channels = (r.rows || []).map(x => ({ name: x.dimensionValues[0].value, sessions: parseInt(x.metricValues[0].value), purchases: parseInt(x.metricValues[1].value) }))
    .sort((a, b) => b.sessions - a.sessions);
  return { sessions: channels.reduce((s, c) => s + c.sessions, 0), purchases: channels.reduce((s, c) => s + c.purchases, 0), channels };
}

// GA4 주간 비교 데이터 (이태리만 · 카마솥은 km 칸으로 따로)
async function getGA4Weekly() {
  try {
    const token = await getGA4Token();
    const tw = { startDate: dateStr(7), endDate: dateStr(1) };
    const lw = { startDate: dateStr(14), endDate: dateStr(8) };
    const base = (dr) => ({ dateRanges:[dr] });
    const it = (body) => ga4Host(body, GA4_HOST_NOT_KM);

    const [chThis, chLast, utThis, utLast, landingRes, productsRes, kmThis, kmLast] = await Promise.all([
      ga4Fetch(token, it({ ...base(tw), metrics:[{name:'sessions'},{name:'averageSessionDuration'}], dimensions:[{name:'sessionDefaultChannelGroup'}] })),
      ga4Fetch(token, it({ ...base(lw), metrics:[{name:'sessions'}], dimensions:[{name:'sessionDefaultChannelGroup'}] })),
      ga4Fetch(token, it({ ...base(tw), metrics:[{name:'sessions'},{name:'ecommercePurchases'}], dimensions:[{name:'newVsReturning'}] })),
      ga4Fetch(token, it({ ...base(lw), metrics:[{name:'sessions'},{name:'ecommercePurchases'}], dimensions:[{name:'newVsReturning'}] })),
      ga4Fetch(token, it({ ...base(tw), metrics:[{name:'sessions'},{name:'ecommercePurchases'}], dimensions:[{name:'landingPagePlusQueryString'}], limit:5, orderBys:[{metric:{metricName:'sessions'},desc:true}] })),
      ga4Fetch(token, it({ ...base(tw), metrics:[{name:'screenPageViews'},{name:'sessions'},{name:'ecommercePurchases'}], dimensions:[{name:'pagePathPlusQueryString'}], limit:50, orderBys:[{metric:{metricName:'sessions'},desc:true}] })),
      getGA4KamasotRange(token, tw.startDate, tw.endDate).catch(() => null),
      getGA4KamasotRange(token, lw.startDate, lw.endDate).catch(() => null),
    ]);

    const channels = {};
    (chThis.rows||[]).forEach(r => {
      const ch = r.dimensionValues[0].value;
      channels[ch] = { cur: { sessions: parseInt(r.metricValues[0].value), avgDuration: Math.round(parseFloat(r.metricValues[1].value)) }, prev: { sessions: 0 } };
    });
    (chLast.rows||[]).forEach(r => {
      const ch = r.dimensionValues[0].value;
      if (!channels[ch]) channels[ch] = { cur: { sessions:0 }, prev: { sessions:0 } };
      channels[ch].prev.sessions = parseInt(r.metricValues[0].value);
    });

    // ★fix: 'returning'만 재방문. '(not set)'(외부결제 미귀속 버킷)은 제외 — 안 그러면 재방문 CVR이 외부결제로 뻥튀기됨.
    //   기존 버그: key 삼항이 returning·(not set) 둘 다 ret로 보내고 '='로 덮어써서 (not set)가 returning을 덮음.
    const parseUT = (rows) => {
      const res = { new:{sessions:0,conv:0}, ret:{sessions:0,conv:0} };
      (rows||[]).forEach(r => {
        const v = r.dimensionValues[0].value;
        const key = v === 'new' ? 'new' : v === 'returning' ? 'ret' : null;
        if (!key) return; // (not set) 제외
        res[key].sessions += parseInt(r.metricValues[0].value);
        res[key].conv += parseInt(r.metricValues[1].value);
      });
      return res;
    };
    const userType = { cur: parseUT(utThis.rows), prev: parseUT(utLast.rows) };

    const landings = (landingRes.rows||[]).slice(0,5).map(r => ({
      page: r.dimensionValues[0].value,
      sessions: parseInt(r.metricValues[0].value),
      conversions: parseInt(r.metricValues[1].value),
      cvr: pct(parseInt(r.metricValues[1].value), parseInt(r.metricValues[0].value)),
    }));

    // 상품별 페이지 성과 (product_no 기준 그루핑)
    const products = {};
    (productsRes.rows||[]).forEach(r => {
      const path = r.dimensionValues[0].value;
      const m = path.match(/product_no=(\d+)/);
      if (!m) return;
      const id = m[1];
      if (!products[id]) products[id] = { id, pv:0, sessions:0, purchases:0 };
      products[id].pv += parseInt(r.metricValues[0].value);
      products[id].sessions += parseInt(r.metricValues[1].value);
      products[id].purchases += parseInt(r.metricValues[2].value);
    });
    const topProducts = Object.values(products).sort((a,b)=>b.sessions-a.sessions).slice(0,5);

    return { channels, userType, landings, topProducts, km: kmThis ? { cur: kmThis, prev: kmLast } : null };
  } catch(e) { console.error('GA4 오류:', e.message); return null; }
}

// ── 카페24 리뷰 ────────────────────────────────────────
async function getCafe24Reviews(startDate, endDate) {
  endDate = endDate || startDate;
  try {
    let articles = [], offset = 0;
    while (true) {
      const url = `${CAFE24_BASE}boards/4/articles?created_start_date=${startDate}&created_end_date=${endDate}&limit=100&offset=${offset}`;
      const data = await fetchJson(url, { 'Authorization': `Bearer ${CAFE24_ACCESS_TOKEN}`, 'X-Cafe24-Api-Version': CAFE24_API_VERSION });
      if (!data.articles || data.articles.length === 0) break;
      articles = articles.concat(data.articles);
      if (data.articles.length < 100) break;
      offset += 100;
    }
    // ★cafe24 게시판 API의 created_start/end_date가 실제로 안 먹음(7일조회=하루조회 동일 결과, 2026-07-20 검증)
    //   → 누적 전체가 넘어와 "리뷰 1500건"처럼 주간과 무관한 숫자가 찍혔음. 여기서 클라이언트측으로 기간 필터.
    const inRange = (a) => {
      const d = String(a.created_date || a.created_datetime || '').slice(0, 10);
      return d && d >= String(startDate) && d <= String(endDate);
    };
    const scoped = articles.filter(inRange);
    const use = scoped.length ? scoped : [];   // 기간 내 0건이면 0건으로(누적으로 대체 금지)
    const ratings = use.map(a => parseInt(a.rating || 0)).filter(r => r > 0);
    const avg = ratings.length ? (ratings.reduce((s, r) => s + r, 0) / ratings.length).toFixed(1) : 0;
    const dist = { 5: 0, 4: 0, low: 0 };
    ratings.forEach(r => { if (r === 5) dist[5]++; else if (r === 4) dist[4]++; else dist.low++; });
    const texts = use.slice(0, 30).map(a => `[${a.rating}점] ${a.title}`).join('\n');
    return { count: use.length, avg, dist, texts, totalAll: articles.length };
  } catch(e) { console.error('리뷰 오류:', e.message); return null; }
}

// ── GA4 일간 (어제 채널·상품 페이지·짧은URL 손실 감지) ─
// 유입 출처(채널) 기준 라벨 — 사용자 확정 매핑 (2026-05-26)
// 같은 SKU도 어떤 채널로 들어왔는지로 분류해야 의미있음. cafe24 진열명이 아니라 트래픽 출처로.
// ★라벨=유입 출처 기준(은우 확정 매핑). #27=오가닉(직접) / #83·88=광고 전용 / #96~=인플루언서 전용.
const PRODUCT_NAME = {
  '27': '오가닉',
  '38': '생활작가 콜라보 (판매중지)',
  '40': '요진편 공구',
  '41': '쿠코 공구 (판매중지)',
  '42': '비밀링크',
  '50': '예닮 공구 (판매중지)',
  '51': '찬밥 공구',
  '52': '메가쇼 특가 (판매중지)',
  // ★광고 랜딩 상품번호 정본 (2026-08-27 버팀=미주 클로드 확인, 2026-08-20 확정 지도)
  //   전에는 88을 "구글광고(유튜브)"로 뭉뚱그렸는데 실제로는 캠페인마다 상품이 다르다.
  //   틱톡(124)·메타 테스트(127)·DG 신규(128)·DG 리타게팅(129)은 이름표가 아예 없어
  //   보고에 "클래식 바질페스토 150g #127" 처럼 떠서 어느 광고 건지 알 수 없었다.
  //   ⚠️구글 검색은 전용번호가 없다 — 본상품 27 랜딩 + UTM pesto_search 로만 갈린다.
  '83': '메타 광고 (본진)',
  '84': '메타 광고 (본진)',
  '136': '광고 랜딩 136 · 어느 광고인지 확인 중',   // 2026-10-19 3창: 10/12~18 22개·90만 팔렸는데 이름표가 없어 「비밀링크 #136」으로만 떴음 → 미주·버팀에 캠페인 확인 뒤 이름 바꿀 것
  '137': '광고 랜딩 137 · 어느 광고인지 확인 중',   // 2026-10-19 3창: 10/12~18 10개·41만, 위와 같음 (괄호는 쓰지 말 것 — 표시 축약이 끝 괄호를 지움)
  '85': 'LG 임직원 특가',
  '87': '꿀동이 공구',
  '88': '구글 광고 (DG 0723)',
  '124': '틱톡 광고',
  '127': '메타 광고 (테스트)',
  '128': '구글 광고 (DG 신규 35-54)',
  '129': '구글 광고 (DG 리타게팅)',
  '89': '키토바삭 광고',
  '90': '레이지홈 광고',
  '96': '김두부 광고',
  '97': '식탁위 희연 광고',
  '99': '최지원 야미홈 광고',
  '100': '김하정 광고',
  '101': '슬기언니 광고',
  '102': '유나레시피 공구',
  '103': '다노픽 공구',
  '104': '차차식탁 공구',
  '105': '나브런치 공구',
  '106': '구글 광고 (피맥스)',
  '111': '최만복 공구',
  '112': '콩이네 공구',
  '113': '마마브런치 공구',
};
// 맵에 없는 상품의 긴 관리용 이름 정리 — "[사포리 델 그라나이오] 파네 톤도" → "파네 톤도" (2026-08-14 가독)
function shortName(name) {
  return String(name || '제품').replace(/\[[^\]]*\]/g, '').replace(/X?이태리정미소/g, '').replace(/\s+/g, ' ').trim().slice(0, 16).trim() || '제품';
}
// 꿀동이 = #87 only (확정). 다른 채널별 공구 SKU는 별도 카운트.
const KKUL_PRODUCT_NO = '87';
const CHANNEL_KR = { 'Paid Social':'유료SNS', 'Organic Social':'자연SNS', 'Direct':'직접유입', 'Organic Search':'검색', 'Paid Other':'기타광고', 'Referral':'추천', 'Organic Shopping':'쇼핑', 'Unassigned':'미분류' };

async function getGA4Daily(dateStrYmd) {
  try {
    const token = await getGA4Token();
    const range = { startDate: dateStrYmd, endDate: dateStrYmd };
    // 전일(D-1) 채널 — 유입 섹션 전일대비용
    const _pv = new Date(dateStrYmd + 'T00:00:00Z'); _pv.setUTCDate(_pv.getUTCDate() - 1);
    const prevYmd = _pv.toISOString().slice(0, 10);
    // ★12/7 T540: 이태리 조회는 모두 카마솥 주소를 뺀다(위 GA4_HOST_NOT_KM 설명) · 카마솥은 km 칸으로 따로
    const it = (body) => ga4Host(body, GA4_HOST_NOT_KM);
    const [chRes, utRes, pageRes, funnelRes, chPrevRes, devRes, engRes, kmRes] = await Promise.all([
      ga4Fetch(token, it({ dateRanges:[range], metrics:[{name:'sessions'},{name:'ecommercePurchases'}], dimensions:[{name:'sessionDefaultChannelGroup'}], limit: 8, orderBys:[{metric:{metricName:'sessions'},desc:true}] })),
      ga4Fetch(token, it({ dateRanges:[range], metrics:[{name:'sessions'},{name:'ecommercePurchases'}], dimensions:[{name:'newVsReturning'}] })),
      ga4Fetch(token, it({ dateRanges:[range], metrics:[{name:'screenPageViews'},{name:'sessions'}], dimensions:[{name:'pagePathPlusQueryString'}], limit: 40, orderBys:[{metric:{metricName:'screenPageViews'},desc:true}] })),
      // 결제 단계별 이탈 — 이벤트 횟수 X, "이벤트가 발생한 세션 수"(사람 기준)로 집계.
      // eventCount는 한 사람이 결제창 들락날락하면 중복 카운트(예: 5/21 begin_checkout 37건=실제 24세션).
      ga4Fetch(token, it({ dateRanges:[range], metrics:[{name:'sessions'}], dimensions:[{name:'eventName'}], dimensionFilter:{ filter:{ fieldName:'eventName', inListFilter:{ values:['add_to_cart','begin_checkout','purchase'] } } } })),
      ga4Fetch(token, it({ dateRanges:[{startDate:prevYmd,endDate:prevYmd}], metrics:[{name:'sessions'}], dimensions:[{name:'sessionDefaultChannelGroup'}], limit: 12 })),
      // 디바이스(모바일/PC) — Clarity 한도 시 방문환경 백업용 (Clarity와 독립적으로 GA4가 항상 채움)
      ga4Fetch(token, it({ dateRanges:[range], metrics:[{name:'sessions'}], dimensions:[{name:'deviceCategory'}] })),
      // 체류시간·페이지뎁스 — 오늘+전일 두 구간 한 쿼리(dateRange 차원 자동 추가). 나중 추세비교용으로 스냅샷에도 적재
      ga4Fetch(token, it({ dateRanges:[range, {startDate:prevYmd, endDate:prevYmd}], metrics:[{name:'averageSessionDuration'},{name:'screenPageViewsPerSession'}] })),
      getGA4KamasotRange(token, dateStrYmd, dateStrYmd).catch(() => null),
    ]);
    // 디바이스 집계
    const devMap = {};
    (devRes.rows||[]).forEach(r => { devMap[r.dimensionValues[0].value] = parseInt(r.metricValues[0].value); });
    const ga4Sessions = Object.values(devMap).reduce((a,b)=>a+b,0);
    const ga4MobilePct = ga4Sessions ? Math.round(((devMap.mobile||0)/ga4Sessions)*100) : 0;
    const ga4PcPct = ga4Sessions ? Math.round(((devMap.desktop||0)/ga4Sessions)*100) : 0;
    const channels = (chRes.rows||[]).map(r => ({
      name: r.dimensionValues[0].value,
      sessions: parseInt(r.metricValues[0].value),
      purchases: parseInt(r.metricValues[1].value),
    }));
    const channelsPrev = (chPrevRes.rows||[]).map(r => ({
      name: r.dimensionValues[0].value,
      sessions: parseInt(r.metricValues[0].value),
    }));
    const userType = { new:{sessions:0,purchases:0}, ret:{sessions:0,purchases:0} };
    (utRes.rows||[]).forEach(r => {
      const v = r.dimensionValues[0].value;
      const k = v === 'new' ? 'new' : v === 'returning' ? 'ret' : null;
      if (!k) return; // (not set) 제외 (외부결제 미귀속)
      userType[k].sessions += parseInt(r.metricValues[0].value);
      userType[k].purchases += parseInt(r.metricValues[1].value);
    });
    let surlSessions = 0;
    (pageRes.rows||[]).forEach(r => {
      const path = r.dimensionValues[0].value;
      if (/^\/surl\/p\//i.test(path)) surlSessions += parseInt(r.metricValues[1].value);
    });
    // 결제 퍼널: add_to_cart → begin_checkout → purchase (세션 수 기준)
    const funnelMap = {};
    (funnelRes.rows||[]).forEach(r => { funnelMap[r.dimensionValues[0].value] = parseInt(r.metricValues[0].value); });
    const checkoutFunnel = {
      addToCart: funnelMap['add_to_cart'] || 0,
      beginCheckout: funnelMap['begin_checkout'] || 0,
      purchase: funnelMap['purchase'] || 0,
    };
    // 이탈률 계산
    checkoutFunnel.cartToCheckoutPct = checkoutFunnel.addToCart > 0
      ? Math.round(checkoutFunnel.beginCheckout / checkoutFunnel.addToCart * 100) : null;
    checkoutFunnel.checkoutToPurchasePct = checkoutFunnel.beginCheckout > 0
      ? Math.round(checkoutFunnel.purchase / checkoutFunnel.beginCheckout * 100) : null;

    // 체류·뎁스 (dateRanges 2개면 rows에 date_range_0/1 차원이 붙음)
    const eng = { durSec: 0, pages: 0, durSecPrev: 0, pagesPrev: 0 };
    (engRes.rows || []).forEach(r => {
      const which = (r.dimensionValues && r.dimensionValues[0]) ? r.dimensionValues[0].value : 'date_range_0';
      const dur = parseFloat(r.metricValues[0].value || 0);
      const pg = parseFloat(r.metricValues[1].value || 0);
      if (which === 'date_range_0') { eng.durSec = dur; eng.pages = pg; }
      else { eng.durSecPrev = dur; eng.pagesPrev = pg; }
    });
    return { channels, channelsPrev, userType, surlSessions, checkoutFunnel, totalSessions: ga4Sessions, mobilePct: ga4MobilePct, pcPct: ga4PcPct, engagement: eng, km: kmRes };
  } catch(e) { console.error('GA4 일간 오류:', e.message); return null; }
}

// ── Clarity ────────────────────────────────────────────
async function getClarityData() {
  try {
    // 재시도(2026-06-22): 순간 네트워크/rate 오류엔 짧은 backoff로 회복. ⚠️하드 일일한도(10콜/일)면 같은 날 회복 안 됨(일 단위 리셋) → 그땐 null로 GA4 백업.
    let data = null;
    for (let a = 0; a < 3; a++) {
      const d = await fetchJson(`https://www.clarity.ms/export-data/api/v1/project-live-insights?projectId=${CLARITY_PROJECT_ID}`, { 'Authorization': `Bearer ${clarityToken}` }).catch(() => null);
      if (Array.isArray(d) && d.length) { data = d; break; }
      if (a < 2) await new Promise(r => setTimeout(r, 4000 * (a + 1)));   // 4s, 8s
    }
    if (!data) return null;
    const get = (name) => data.find(d => d.metricName === name);
    const traffic = get('Traffic')?.information[0];
    const totalSessions = parseInt(traffic?.totalSessionCount || 1);
    const browsers = get('Browser')?.information || [];
    const instagramPct = ((parseInt(browsers.find(b=>b.name==='InstagramApp')?.sessionsCount||0) / totalSessions) * 100).toFixed(1);
    // 방문환경 그룹: 메타 인앱(인스타+페북)=열악 vs 정상 모바일 브라우저(삼성·크롬·사파리) + 기기(모바일/PC)
    const bN = (name) => parseInt(browsers.find(b=>b.name===name)?.sessionsCount||0);
    const devices = get('Device')?.information || [];
    const dN = (name) => parseInt(devices.find(d=>d.name===name)?.sessionsCount||0);
    const P = (n) => Math.round((n / totalSessions) * 100);
    const env = {
      inAppMetaPct: P(bN('InstagramApp') + bN('FacebookApp')),
      samsungPct: P(bN('SamsungInternet')), chromeMPct: P(bN('ChromeMobile')), safariMPct: P(bN('MobileSafari')),
      normalPct: P(bN('SamsungInternet') + bN('ChromeMobile') + bN('MobileSafari')),
      mobilePct: P(dN('Mobile')), pcPct: P(dN('PC')),
    };
    // 인앱(InstagramApp) 막힘신호 — 8시 루틴이 적재한 📹클러리티_일별 최신행 읽기 (Clarity API 재호출 대신 → 한도 절약, #4)
    try {
      const cl = await postToAppsScript({ action: 'get_clarity_latest' }, APPS_SCRIPT_URL);
      const r = cl && cl.ok && cl.row;
      if (r) {
        const num = (v) => (v !== '' && v != null) ? parseFloat(v) : null;
        env.inapp = { sessions: parseInt(r.inappSessions) || null, deadPct: num(r.inappDeadPct), quickbackPct: num(r.inappQuickbackPct) };
      }
    } catch (e) { /* 시트 못 읽어도 리포트는 진행 */ }
    const popularPages = get('PopularPages')?.information || [];
    const topPages = get('PageTitle')?.information || [];
    // ★2026-06-22 fix: 대소문자 무시 + 매칭 URL 전부 합산. 기존 .includes(소문자)+.find(첫1개)라
    //   Clarity가 'surl/P'(대문자)로 줘서 landing=0 나왔고, 여러 URL(surl/P/88+83)도 첫것만 셌음.
    const getVisits = (kw) => { const k = String(kw).toLowerCase(); return popularPages.filter(p => String(p.url || '').toLowerCase().includes(k)).reduce((s, p) => s + (parseInt(p.visitsCount) || 0), 0); };
    const purchasePages = topPages.filter(p=>p.name?.includes('구매하기'));

    return {
      totalSessions,
      quickbackPct: get('QuickbackClick')?.information[0]?.sessionsWithMetricPercentage || 0,
      scriptErrorPct: get('ScriptErrorCount')?.information[0]?.sessionsWithMetricPercentage || 0,
      deadClickPct: get('DeadClickCount')?.information[0]?.sessionsWithMetricPercentage || 0,
      rageClickPct: get('RageClickCount')?.information[0]?.sessionsWithMetricPercentage || 0,
      scrollDepth: get('ScrollDepth')?.information[0]?.averageScrollDepth || 0,
      activeTimeSec: parseInt(get('EngagementTime')?.information[0]?.activeTime || 0),
      instagramPct: parseFloat(instagramPct),
      env,
      funnel: {
        landing: getVisits('surl/p'),
        product: getVisits('product/detail'),
        login: getVisits('member/login'),
        cart: getVisits('order/basket'),
        checkout: purchasePages.reduce((s,p)=>s+parseInt(p.sessionsCount||0),0),
      },
    };
  } catch(e) { console.error('Clarity 오류:', e.message); return null; }
}

// Cafe24 외부결제(네이버페이·톡 등) → GA4 MP push (gtag로 추적 불가한 결제 attribution 회복)
async function pushExternalOrdersToGA4(date) {
  try {
    const all = await fetchCafe24OrdersRange(date, date);
    const paid = all.filter(o => o.paid === 'T' && o.canceled === 'F');
    // 외부결제 필터: order_place_name이 모바일웹/PC쇼핑몰이 아닌 것 (gtag 추적 못 함)
    const external = paid.filter(o => {
      const ch = String(o.order_place_name || '');
      return ch && !/^모바일웹$|^PC쇼핑몰$|^PC.?웹$/i.test(ch);
    });
    if (!external.length) return { ok: true, sent: 0, total: paid.length, note: '외부결제 없음' };
    const orders = external.map(o => ({ id: String(o.order_id), value: cafe24OrderRevenue(o), channel: o.order_place_name || '' }));
    const res = await postToAppsScript({ action: 'push_ga4_orders', date, orders }, APPS_SCRIPT_URL);
    return res;
  } catch (e) { console.error('[GA4 외부결제 push 실패]', e.message); return null; }
}

// 일별 스냅샷 — Before/After 측정 + 7일 이동평균 폭증 감지용
function buildDailySnapshot(date, { clarity, dailyOrders, segments, meta, adAudit, pageStats, ltv, ga4Daily }) {
  const findP = (pno) => pickClarityPage(pageStats?.byUrl, v => v.url.includes(`product_no=${pno}`) || v.url.includes(`/surl/p/${pno}`));
  const findCO = (prefix) => pickClarityPage(pageStats?.byUrl, v => v.url.startsWith(prefix));
  const basket = findCO('/order/basket'), orderform = findCO('/order/orderform'), login = findCO('/member/login');
  const p87 = findP('87'), p83 = findP('83'), p84 = findP('84'), p27 = findP('27');
  const blended = meta?.spend > 0 ? Math.round((dailyOrders?.revenue || 0) / meta.spend * 100) : 0;
  const metaShare = dailyOrders?.revenue > 0 ? Math.round((meta?.revenue || 0) / dailyOrders.revenue * 100) : 0;
  return {
    date,
    카페24매출: dailyOrders?.revenue || 0,
    카페24주문: dailyOrders?.totalCount || 0,
    광고비: Math.round(meta?.spend || 0),
    메타픽셀매출: Math.round(meta?.revenue || 0),
    메타ROAS: parseInt(meta?.roas) || 0,
    실제ROAS: blended,
    메타주장비중: metaShare,
    사이트_스크립트에러: clarity?.scriptErrorPct || 0,
    사이트_뒤로: clarity?.quickbackPct || 0,
    사이트_데드: clarity?.deadClickPct || 0,
    사이트_레이지: clarity?.rageClickPct || 0,
    사이트_인스타인앱: clarity?.instagramPct || 0,
    사이트_메타인앱: clarity?.env?.inAppMetaPct || 0,
    사이트_정상브라우저: clarity?.env?.normalPct || 0,
    사이트_삼성인터넷: clarity?.env?.samsungPct || 0,
    사이트_크롬: clarity?.env?.chromeMPct || 0,
    사이트_사파리: clarity?.env?.safariMPct || 0,
    사이트_모바일: clarity?.env?.mobilePct || 0,
    사이트_PC: clarity?.env?.pcPct || 0,
    사이트_스크롤깊이: clarity?.scrollDepth ? Math.round(clarity.scrollDepth) : 0,
    사이트_체류초: clarity?.activeTimeSec || 0,
    결제_장바구니_데드: basket?.dead || 0,
    결제_장바구니_뒤로: basket?.quick || 0,
    결제_결제폼_데드: orderform?.dead || 0,
    결제_결제폼_뒤로: orderform?.quick || 0,
    결제_로그인_데드: login?.dead || 0,
    결제_로그인_뒤로: login?.quick || 0,
    제품87_스크롤: p87?.scroll || 0,
    제품87_뒤로: p87?.quick || 0,
    제품83_스크롤: p83?.scroll || 0,
    제품83_뒤로: p83?.quick || 0,
    제품84_스크롤: p84?.scroll || 0,
    제품84_뒤로: p84?.quick || 0,
    제품27_스크롤: p27?.scroll || 0,
    제품27_뒤로: p27?.quick || 0,
    회원_신규: segments?.member?.newCount || 0,
    회원_재방문: segments?.member?.retCount || 0,
    게스트_신규: segments?.guest?.newCount || 0,
    게스트_반복: segments?.guest?.repeatCount || 0,
    광고URL_정상: adAudit?.healthy || 0,
    광고URL_깨짐: adAudit?.broken?.length || 0,
    LTV_회원수_365d: ltv?.회원_총수_365d || 0,
    LTV_재구매율: ltv?.회원_재구매율 || 0,
    LTV_상위10_점유: ltv?.상위10_매출점유 || 0,
    LTV_휴면_91_180d: ltv?.휴면_91_180d || 0,
    LTV_신규_D30_retention: ltv?.신규_D30_retention || 0,
    // 체류·뎁스 (2026-08-04 추가) — 시트 헤더명과 동일해야 적재됨(GAS가 헤더 키로 매핑)
    GA4_체류초: Math.round(ga4Daily?.engagement?.durSec || 0),
    GA4_페이지뎁스: +(ga4Daily?.engagement?.pages || 0).toFixed(2),
  };
}

async function saveDailySnapshot(snapshot) {
  try { return await postToAppsScript({ action: 'save_daily_snapshot', ...snapshot }, APPS_SCRIPT_URL); }
  catch (e) { console.error('[일별 스냅샷 저장 실패]', e.message); return null; }
}

async function getDailyBaseline(daysBack = 7) {
  try {
    const res = await postToAppsScript({ action: 'get_daily_baseline', daysBack }, APPS_SCRIPT_URL);
    return res && res.ok ? { baseline: res.baseline || {}, count: res.count || 0 } : { baseline: {}, count: 0 };
  } catch (e) { return { baseline: {}, count: 0 }; }
}

// LTV 메트릭 — 365일 lookback 회원 단위 (cafe24 phone 마스킹으로 게스트 미측정, [[ltv-measurement-limits]])
// 매일 적재. 신규 D+30 retention은 30일 전 신규의 30일 안 재구매율.
async function calculateLTVMetrics(asOfDate) {
  const end = asOfDate;
  const start = new Date(new Date(end + 'T00:00:00Z').getTime() - 365 * 86400000).toISOString().slice(0, 10);
  const orders = await fetchCafe24OrdersRange(start, end);
  if (!orders.length) return null;

  // fetch 건강성용 — 실제 들어온 주문일의 최신/최古 (페이지네이션·토큰 누락 감지)
  const allOrderDates = orders.map(o => String(o.order_date || '').slice(0, 10)).filter(d => d).sort();
  const newestOrderDate = allOrderDates[allOrderDates.length - 1] || '';
  const oldestOrderDate = allOrderDates[0] || '';

  const byMember = {};
  for (const o of orders) {
    const mid = (o.member_id || '').trim();
    if (!mid) continue;
    if (!byMember[mid]) byMember[mid] = { orders: [], revenue: 0 };
    byMember[mid].orders.push(o);
    byMember[mid].revenue += Number(o.payment_amount || 0);
  }
  const list = Object.entries(byMember).map(([id, c]) => {
    const dates = c.orders.map(o => String(o.order_date || '').slice(0,10)).filter(d => d).sort();
    return { id, count: c.orders.length, revenue: c.revenue, first: dates[0] || '', last: dates[dates.length - 1] || '', dates };
  });

  const total = list.length;
  if (!total) return null;
  const sortedByRev = [...list].sort((a, b) => b.revenue - a.revenue);
  const totalRev = list.reduce((a, c) => a + c.revenue, 0);
  const top10Count = Math.ceil(total * 0.1);
  const top10Rev = sortedByRev.slice(0, top10Count).reduce((a, c) => a + c.revenue, 0);

  const repurchasers = list.filter(c => c.count >= 2).length;
  const nowMs = new Date(end + 'T00:00:00Z').getTime();
  const dormant91_180 = list.filter(c => {
    if (!c.last) return false;
    const ds = Math.floor((nowMs - new Date(c.last + 'T00:00:00Z').getTime()) / 86400000);
    return ds >= 91 && ds <= 180;
  }).length;

  // 신규 D+30 retention — 30~60일 전 첫구매자 중 첫구매 후 30일 안 재구매한 비율
  const thirty = new Date(nowMs - 30 * 86400000).toISOString().slice(0, 10);
  const sixty = new Date(nowMs - 60 * 86400000).toISOString().slice(0, 10);
  const d30Cohort = list.filter(c => c.first >= sixty && c.first < thirty);
  const d30Retained = d30Cohort.filter(c => {
    if (c.count < 2) return false;
    const firstMs = new Date(c.first + 'T00:00:00Z').getTime();
    const secondDate = c.dates[1];
    if (!secondDate) return false;
    const secondMs = new Date(secondDate + 'T00:00:00Z').getTime();
    return (secondMs - firstMs) <= 30 * 86400000;
  }).length;

  // lookback stale 감지용 — first 분포 폭
  const firsts = list.map(c => c.first).filter(d => d).sort();
  const firstSpanDays = firsts.length > 1
    ? Math.round((new Date(firsts[firsts.length-1] + 'T00:00:00Z') - new Date(firsts[0] + 'T00:00:00Z')) / 86400000)
    : 0;

  return {
    회원_총수_365d: total,
    회원_재구매율: Number((repurchasers / total * 100).toFixed(2)),
    상위10_매출점유: Number((top10Rev / totalRev * 100).toFixed(2)),
    휴면_91_180d: dormant91_180,
    신규_D30_retention: d30Cohort.length > 0 ? Number((d30Retained / d30Cohort.length * 100).toFixed(2)) : 0,
    신규_D30_cohort_size: d30Cohort.length,
    실제_lookback_일수: firstSpanDays,
    최신_주문일: newestOrderDate,
    최古_주문일: oldestOrderDate,
  };
}

// ── UX 사례 보고서 (월·목 단톡방) ─────────────────────────
// [[insights-not-reports]] 룰 적용: 검증→자가검토→인사이트. 송마망봇 화요일 보고와 같은 형식이되 카테고리는 UI/UX.
const UX_CATEGORIES = [
  '결제·체크아웃 (Shop Pay·Stripe·1탭 결제·passwordless)',
  '상품 페이지 (사회적 증거·image gallery·video-first PDP·micro-interaction)',
  '모바일 UX (sticky CTA·bottom sheet·인앱 브라우저 fallback·thumb zone)',
  '온보딩·회원전환 (post-purchase account·magic link·OAuth 1탭)',
  '장바구니 (persistent cart·optimistic UI·1-page checkout·empty state)',
  '신뢰 신호 (trust badges·review summary·shipping policy·return policy)',
  '리텐션 UX (윈백·D+N 후크·empty state engagement·notification design)',
  '검색·발견성 (search-as-you-type·filter UX·zero result design)',
];

// UX 권위 source RSS fetch — 학습 데이터 cutoff 우회용 fresh signal
// 실패해도 graceful — 빈 array 반환하고 Claude 학습 데이터만으로 fallback
async function fetchRecentUXArticles() {
  const sources = [
    { name: 'NN/g',          url: 'https://www.nngroup.com/feed/rss/' },
    { name: 'Baymard',       url: 'https://baymard.com/blog.atom' },
    { name: 'Built for Mars', url: 'https://builtformars.com/feed/' },
    { name: 'CXL',           url: 'https://cxl.com/blog/feed/' },
  ];
  const results = [];
  for (const src of sources) {
    try {
      const xml = await new Promise((resolve, reject) => {
        const u = new URL(src.url);
        const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'GET', headers: { 'User-Agent': 'cx-report-bot/1.0' }, timeout: 10000 }, (res) => {
          let data = '';
          res.on('data', (c) => data += c);
          res.on('end', () => resolve(data));
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
        req.end();
      });
      // RSS·Atom 둘 다 — 최근 3개 item·entry 추출
      const itemRe = /<(?:item|entry)>([\s\S]*?)<\/(?:item|entry)>/g;
      const titleRe = /<title[^>]*>(?:<!\[CDATA\[)?([^<\]]+)/;
      const linkRe = /<link[^>]*(?:href="([^"]+)"|>([^<]+)<\/link>)/;
      const descRe = /<(?:description|summary|content[^>]*)>(?:<!\[CDATA\[)?([\s\S]{0,400})/;
      const dateRe = /<(?:pubDate|published|updated)>([^<]+)/;
      let m, count = 0;
      while ((m = itemRe.exec(xml)) && count < 3) {
        const body = m[1];
        const t = (body.match(titleRe) || [])[1] || '';
        const l = (body.match(linkRe) || [])[1] || (body.match(linkRe) || [])[2] || '';
        const d = (body.match(descRe) || [])[1] || '';
        const date = (body.match(dateRe) || [])[1] || '';
        if (t.trim()) {
          results.push({
            source: src.name,
            title: t.trim().slice(0, 160),
            url: l.trim(),
            date: date.trim().slice(0, 24),
            summary: d.replace(/<[^>]+>/g, '').replace(/\]\]>/g, '').trim().slice(0, 280),
          });
          count++;
        }
      }
    } catch (e) {
      console.error(`[UX RSS ${src.name}] 실패:`, e.message);
    }
  }
  return results;
}

async function generateUXInsight(usedTechniques, feedback, metrics) {
  if (!CLAUDE_API_KEY) return null;
  const usedList = (usedTechniques || []).slice(-20).map(t => `- ${t.기법명} (${t.카테고리})`).join('\n');
  const feedbackBlock = feedback ? `\n\n[사용자 수정 요청 — 이번 회차 반드시 반영]\n${feedback}\n` : '';
  const metricsBlock = metrics ? `\n[이태리정미소 최신 실측 데이터 — 이번 보고서에 반드시 인용]\n${metrics}\n` : '';

  // 최근 권위 source 글 fetch — 학습 데이터 cutoff 우회
  const articles = await fetchRecentUXArticles();
  const articleBlock = articles.length > 0
    ? `\n[최근 권위 UX source 새 글 — 가능하면 인용 또는 영감으로 활용]\n${articles.map((a, i) => `${i+1}. "${a.title}" (${a.source}, ${a.date})\n   URL: ${a.url}\n   요약: ${a.summary}`).join('\n\n')}\n`
    : '';

  const prompt = `너는 이태리정미소(한국 프리미엄 식료품 D2C) CX 매니저야. UI/UX 개선 사례를 매주 월·목 2회 단톡방에 공유한다.${feedbackBlock}${metricsBlock}${articleBlock}

이번 보고서 1편을 작성해. 송마망봇 화요일 마케팅/심리학 기법 보고와 같은 형식 — 단 카테고리는 UI/UX 인터페이스 패턴 한정 (가격심리학·앵커링 X).

이미 다룬 기법 (중복 회피 필수):
${usedList || '(아직 없음)'}

[이태리정미소 자사몰 이미 반영/계획된 UX — 사례 선택 시 제외 필수]
- 카카오 채널 친구추가 + 자동 웰컴메시지 (배포 완료)
- GA4 모바일 버튼 클릭 트래킹 (상단 vs 하단 CTA 분석 인프라)
- 구매하기 옵션 바텀시트 (모바일 결제 마찰 감소, skin8 배포)
- Sticky CTA 3개 (바로구매·장바구니·선물하기, 모바일 thumb zone)
- 자사몰 폰트 통일 (디자인 토큰 시스템, 진행 중)
- 게스트 체크아웃 (카페24 기본 활성)
이미 로드맵 박힌 9개 액션 — 사례로 다시 surface 금지:
- 게스트→회원 후크 · 장바구니 데드 진단 · 인스타 인앱 fallback · 꿀동이 종료 시퀀스
- 상품 페이지 사회적 증거 · 신규 D+14 후크 · 휴면 윈백 · VIP 차별화 · 첫 주문 AOV 끌어올리기

위 패턴이 사례 후보로 등장하면 다른 카테고리/기법으로 자체적으로 교체. 면밀히 검토.

카테고리 풀:
${UX_CATEGORIES.map((c, i) => `${i+1}. ${c}`).join('\n')}

위 풀에서 카테고리 1개 골라 그 안의 구체적 기법 1개 선택.

[사례 선정 엄격 룰 — 위반 시 다시 작성]
1. 뻔한 클래식 회사 풀에서 자제 (이미 자주 인용됨): ASOS · Shop Pay · Amazon One-Click · Stripe Checkout · Booking.com · Glossier · Allbirds · Stitch Fix · Williams-Sonoma. 위 회사를 쓸 경우 *덜 알려진 실험·구체적 페이지·정량 데이터* 위주로 새 각도여야 함.
2. 한국 D2C/커머스 사례 적극 surface: 마뗑킴 · 생활공작소 · 해녀가깨 · 앤캐럿 · 이파리 · 논픽션 · 무신사 · 29CM · 마켓컬리 · 오늘의집 · 와디즈 · 윙잇 · 매스프레소 · 핏앤펑크 · 도서출판 사이드웨이 등. 한국 시장 행동 패턴(인앱 브라우저 · 카카오톡 · 토스/네이버페이) 구체 사례 우선.
3. 다른 vertical에서 *식료품에 변환* 강조: B2B SaaS(Linear·Notion·Figma) · 핀테크(토스·뱅크샐러드·Stripe Atlas) · 여행(Klook·트리플·마이리얼트립) · 교육(클래스101·코드잇·매스프레소) · 콘텐츠(왓챠·티빙·라프텔)의 UX 패턴이 식료품 D2C에 어떻게 작동하는지.
4. 학술·권위 source 인용 우선: Baymard Institute · Nielsen Norman Group · Built for Mars · Growth.Design · CXL ConversionXL · UX Research conference (CHI·UIST). 위 [최근 권위 source 새 글] 블록이 있으면 그 글 1개를 명시적으로 인용·참조.
5. ★정량 데이터는 **확실한 실존 출처가 있을 때만** 숫자 인용(출처명 필수). 출처가 확실치 않으면 **숫자를 지어내지 말고 "정량 검증 없음"이라고 쓰거나 정성 서술로**. 단톡방에 팀 전체가 보는 보고라 틀린 숫자 1개가 신뢰 전체를 깨뜨림. 이태리정미소 실측 데이터([최신 실측 데이터] 블록)는 자유롭게 인용.
6. ★이미 다룬 기법 (위 history) 반복 절대 X — 제목·표현만 바꾼 같은 개념도 금지. 특히 **최근 3~4회와 같은 계열(예: 같은 UI 패턴의 변형·리네이밍)이면 완전히 다른 카테고리**를 골라라. history에 "낙관적 UI/Optimistic" 있으면 그 계열 전면 금지.

분량 가이드 (엄수): 전체 본문 약 1,500자(공백 포함, 구분선 제외). 단톡방용이라 짧고 정확하게. 각 섹션 압축.

형식 엄수 (5섹션):

[제목] 기법명 (영어 병기)

[정의] 2줄. 정확히 무엇을 의미하는지.

━━━━━━━━━━━━

[숨은 메커니즘] 작동 원리·인지부하·행동경제학 등. 4~5줄, 약 280자.

━━━━━━━━━━━━

[사례 1개 deep dive]
회사 1개 선택 (기성 클래식 또는 최신 실리콘밸리 — 어느 한 쪽). 두 사례 X.
- 회사명·국가·업종·연도 (1줄)
- 문제 상황 (1~2줄)
- 실행 (구체·UI 패턴 명시) (2~3줄)
- 결과 (정량·출처 명시) (1~2줄)
- 왜 작동했나 (1~2줄, 메커니즘 연결)
약 500자.

━━━━━━━━━━━━

[이태리정미소 변형 적용]
위 [최신 실측 데이터] 블록의 숫자를 1~2개 명시적으로 인용. 실행안 2~3개 + 각 임팩트 추정.
약 500자.

━━━━━━━━━━━━

[예상 누적 임팩트] 1~2줄. 정량.

규칙:
- 마크다운 기호(#, *, **) 사용 금지. 일반 텍스트.
- 이모지 사용 X (token 경계에서 잘리면 깨진 글자 ��로 표시됨). 텍스트로만.
- 사례 1개만. 두 회사·두 시대 비교 X (메시지 분산 방지).
- 숫자 출처 명시 (Baymard·NN Group·Shopify 공식·a16z report·논문 등)
- 가정·한계 솔직히 명시 (예: "한국 시장 검증 안 됨")
- 보고/체크리스트 형식 X — 패턴·메커니즘·사례·액션·임팩트 흐름
- 총 약 1,500자 한정. 한 섹션이라도 넘으면 다른 섹션 줄여서 균형 맞춤.`;

  try {
    const res = await postJson('api.anthropic.com', '/v1/messages',
      { 'x-api-key': CLAUDE_API_KEY, 'anthropic-version': '2023-06-01' },
      { model: CLAUDE_MODEL, max_tokens: 2500, messages: [{ role: 'user', content: prompt }] });
    return res.content?.[0]?.text || null;
  } catch (e) { console.error('UX Claude 오류:', e.message); return null; }
}

async function uxDraftFlow() {
  const date = dateStr(0);
  const today = new Date();
  const dow = today.getDay(); // 0=Sun, 1=Mon, 4=Thu
  const dowKR = ['일', '월', '화', '수', '목', '금', '토'][dow];

  // 사용된 기법 목록 fetch (중복 회피)
  let history = [];
  try {
    const r = await postToAppsScript({ action: 'get_ux_history' }, APPS_SCRIPT_URL);
    if (r && r.ok) history = r.history || [];
  } catch (e) { console.error('[UX history] 실패:', e.message); }

  // 사용자 /UX 수정 feedback fetch + 자동 clear
  let feedback = '';
  try {
    const r = await postToAppsScript({ action: 'get_ux_feedback' }, APPS_SCRIPT_URL);
    if (r && r.ok && r.feedback) feedback = r.feedback;
  } catch (e) { console.error('[UX feedback] 실패:', e.message); }

  // 자사몰 최신 실측 데이터 fetch — Claude prompt에 inject. 일반 hardcode 대체.
  let metricsBlock = '';
  try {
    const yesterday = dateStr(1);
    const [dailyOrders, segments, ltv, clarity, ga4Daily, baselineRes] = await Promise.all([
      getCafe24DailyOrders(yesterday).catch(() => null),
      getCafe24CustomerSegments(yesterday, 365).catch(() => null),
      calculateLTVMetrics(yesterday).catch(() => null),
      getClarityData(1).catch(() => null),
      getGA4Daily(yesterday).catch(() => null),
      getDailyBaseline(7).catch(() => ({ baseline: {}, count: 0 })),
    ]);

    const lines = [];
    if (dailyOrders) lines.push(`어제 매출 ${formatMoney(dailyOrders.revenue)}·${dailyOrders.totalCount}건·AOV ${formatMoney(Math.round(dailyOrders.revenue/dailyOrders.totalCount))}`);
    if (segments) {
      const m = segments.member, g = segments.guest;
      const totalRev = (m?.newAmt||0)+(m?.retAmt||0)+(g?.newAmt||0)+(g?.repeatAmt||0);
      if (totalRev > 0) {
        const pct = v => (v/totalRev*100).toFixed(0);
        lines.push(`세그먼트 매출: 신규회원 ${pct(m.newAmt)}%·재방문 ${pct(m.retAmt)}%·게스트신규 ${pct(g.newAmt)}%·게스트반복 ${pct(g.repeatAmt)}%`);
      }
    }
    if (ltv) lines.push(`회원 LTV(365d): 총 ${ltv.회원_총수_365d}명·재구매율 ${ltv.회원_재구매율}%·신규 D+30 ${ltv.신규_D30_retention}%·휴면 91-180d ${ltv.휴면_91_180d}명·VIP top10% 매출 ${ltv.상위10_매출점유}%`);
    if (clarity) lines.push(`사이트: 인스타인앱 ${clarity.instagramPct}%·체류 ${clarity.activeTimeSec}초·스크롤 ${clarity.scrollDepth?.toFixed(0)}%`);
    if (ga4Daily?.checkoutFunnel) {
      const cf = ga4Daily.checkoutFunnel;
      const drop = cf.addToCart > 0 ? ((cf.addToCart - cf.beginCheckout)/cf.addToCart*100).toFixed(0) : 0;
      lines.push(`결제 funnel: 장바구니 ${cf.addToCart} → 결제진입 ${cf.beginCheckout} (이탈 ${drop}%)`);
    }
    if (baselineRes.count >= 3 && baselineRes.baseline?.카페24매출?.avg) {
      lines.push(`7일 평균 매출 baseline: ${formatMoney(Math.round(baselineRes.baseline.카페24매출.avg))} (n=${baselineRes.count})`);
    }
    // SKU top 3
    if (dailyOrders?.byProduct) {
      const top = Object.values(dailyOrders.byProduct).filter(p=>p.count>0).sort((a,b)=>b.amount-a.amount).slice(0,3);
      if (top.length) {
        const lines2 = top.map(p => `${PRODUCT_NAME[String(p.productNo)]||'SKU'}#${p.productNo} ${formatMoney(p.amount)}·${p.count}건`).join(' · ');
        lines.push(`상품 매출 top3: ${lines2}`);
      }
    }
    metricsBlock = lines.join('\n');
    console.log('[UX metrics inject]\n' + metricsBlock);
  } catch (e) { console.error('[UX metrics fetch] 실패:', e.message); }

  const insight = await generateUXInsight(history, feedback, metricsBlock);
  // (2026-10-30 3창 T216) 월·목 GAS 가 「대기 초안 없음」일 때 이 흐름을 자동으로 부름 → 실패하면 조용히 끝나지 않게 은우 DM 한 줄(8/5: 8일간 조용히 멈췄던 것 재발 방지)
  if (!insight) { console.error('UX 초안 생성 실패 — 종료'); await sendTelegram(`📚 <b>UX 사례 자동 생성 실패</b> — ${CLAUDE_API_KEY ? 'AI 응답이 비었어요(모델·크레딧 확인)' : 'AI 꺼짐(AI_ANALYSIS_ON·키 없음)'}.\n→ 3창에 「UX 사례 채워줘」`).catch(() => {}); return; }

  // 제목 추출 (robust — [제목] 패턴 우선, 못 찾으면 첫 줄)
  const titleMatch = insight.match(/\[제목\]\s*(.+)/);
  const technique = (titleMatch
    ? titleMatch[1]
    : (insight.split('\n').find(l => l.trim()) || '제목 추출 실패')
  ).trim().slice(0, 120);

  // 시트 저장 (상태: sent — 컨펌 단계 없는 자동 발송. 케이스북에 바로 등재)
  await postToAppsScript({
    action: 'save_ux_draft',
    date, dow: dowKR, technique,
    body: insight,
    status: 'sent',
  }, APPS_SCRIPT_URL);

  // 개인 DM 자동 발송 (컨펌 없이 바로). 2026-09-09 은우 요청으로 단톡방 → 개인 DM 변경.
  const dmMsg = `📚 <b>UX 사례 — ${escapeHtml(technique)}</b>\n\n${escapeHtml(insight)}`;
  await sendTelegramChunked(dmMsg, false);
  // 12/21 1창 T606 은우 「ux 사례는 그냥 내가 읽어보게 채택 버튼 없애고 1개씩 보내는 걸로 하자」
  //   → 「👆 이 UX 사례 큐레이션」 단추 글(✓ 케이스북에 추가 · ✕ 패스) 안 보냄 · 사례 글은 그대로 1개씩 · 시트 sent 라 케이스북엔 이미 들어감
  console.log(`[UX auto-send] ${date} ${dowKR} ${technique} → 개인 DM 직접 발송(단추 없음) + 시트 sent`);
}

async function uxSendFlow() {
  // 대기 중 초안 fetch + 단톡방 발송 + mark sent
  let draft = null;
  try {
    const r = await postToAppsScript({ action: 'get_ux_pending' }, APPS_SCRIPT_URL);
    if (r && r.ok && r.draft) draft = r.draft;
  } catch (e) { console.error('[UX pending] 실패:', e.message); return; }

  if (!draft) { console.log('대기 중 UX 초안 없음'); return; }

  const dmMsg = `📚 <b>UX 사례 — ${escapeHtml(draft.technique)}</b>\n\n${escapeHtml(draft.body)}`;
  const r = await sendTelegramChunked(dmMsg, false);   // 2026-09-09 은우 요청: 단톡방 → 개인 DM
  if (r && r.ok) {
    await postToAppsScript({ action: 'mark_ux_sent', date: draft.date }, APPS_SCRIPT_URL);
    console.log(`[UX send] ${draft.date} ${draft.technique} → 개인 DM 발송 완료`);
    // ★큐 소진 경고 (2026-09-09) — 8월 3주 공백 재발 방지. 방금 발송 후 다음 초안이 없으면 은우 DM에 알림.
    try {
      const nx = await postToAppsScript({ action: 'get_ux_pending' }, APPS_SCRIPT_URL);
      if (!(nx && nx.ok && nx.draft)) {
        await sendTelegram('⚠️ <b>UX 사례 큐 소진</b> — 방금 나간 게 마지막이라 다음 발송분이 없어요.\n3창 클로드한테 "UX 사례 채워줘" 하면 요즘 우리가 보는 데이터·고치는 것에 맞춰 보충합니다.');
      }
    } catch (e) { console.error('[UX 큐 경고] 실패:', e.message); }
  } else {
    console.error('UX 개인 DM 발송 실패:', JSON.stringify(r));
  }
}

// 공구·콜라보 일정 — 메모리 [[gongu-schedule]] 단일 진실 소스. 새 공구 들어오면 여기 갱신.
const PROMO_SCHEDULE = [
  { title: '꿀동이 공구 (바질 #87)',      productNo: '87', start: '2026-05-25', end: '2026-05-31' },
  { title: '찬밥 공구 (바질 #51)',         productNo: '51', start: '2026-06-04', end: '2026-06-10' },
  { title: '유나레시피 공구 (엘가팬 #60)', productNo: '60', start: '2026-06-11', end: '2026-06-14' },
  { title: '유나레시피 공구 (클래식 바질 #88)', productNo: '88', start: '2026-07-08', end: '2026-07-11' },
];

// 공구+광고 일정 = 실무대시보드 "📢 공구&광고" 탭 (SSOT, 사용자가 직접 유지). 실패 시 PROMO_SCHEDULE 폴백.
// 공구(🟠)=공동구매 할인·기간·큰 spike / 광고(🔵)=인플루언서 PPL·시딩(단발, 게시일 효과 ~2일).
const PRACTICAL_SHEET_ID = '1r_mmqF46EcOvZDMdqRsmngL26zFZBYJ_vm92ZGiLtLE';
// 상품 풀네임 → 짧은 이름 (바질페스토·양면팬 등)
function shortProduct(name) {
  const s = String(name || '');
  if (/바질|페스토/.test(s)) return '바질페스토';
  if (/양면|팬|그릴/.test(s)) return '양면팬';
  if (/파스타/.test(s)) return '파스타';
  if (/룽고|파네/.test(s)) return '파네룽고';
  if (/올리브|EVOO|오일|롤리오/i.test(s)) return '올리브유';
  return s.replace(/이태리정미소\s*/g, '').split(/\s+/).slice(0, 2).join(' ').trim();
}
async function fetchPromoSchedule() {
  try {
    const token = await getGA4Token();
    if (!token) return null;
    const j = await fetchJson(`https://sheets.googleapis.com/v4/spreadsheets/${PRACTICAL_SHEET_ID}/values/${encodeURIComponent('📢 공구&광고')}?majorDimension=ROWS`, { 'Authorization': 'Bearer ' + token });
    const norm = d => String(d || '').trim().replace(/\./g, '-').replace(/-+$/, '');
    const out = [];
    (j.values || []).forEach(row => {
      const type = String(row[1] || '');
      const isGongu = type.includes('공구'), isAd = type.includes('광고');
      if (!isGongu && !isAd) return;
      // 취소 제외 — 종료일(3) or 상태(14) 칸에 "취소" 적히면 일정에서 뺌 (어디 적든 작동)
      if (String(row[3] || '').includes('취소') || String(row[14] || '').includes('취소')) return;
      const start = norm(row[2]); if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) return;
      let end = norm(row[3]); if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) end = start;
      const who = String(row[4] || '').replace(/\s*공구\s*$/, '').trim();
      const prod = shortProduct(row[5]);
      const productNo = String(row[18] || '').trim(); // 🔢 상품번호 열
      const fee = parseFloat(String(row[8] || '').replace('%', '')) || 0; // 수수료% 열 (2026-08-13 — DM 순매출 표기용)
      out.push({ type: isGongu ? '공구' : '광고', start, end, who, prod, productNo, fee, title: `${who}${prod ? ' ' + prod : ''}`.trim() || (isGongu ? '공구' : '광고') });
    });
    return out.length ? out : null;
  } catch (e) { console.error('[공구광고 시트] 읽기 실패:', e.message); return null; }
}

// 활성·예정 공구/광고 목록 (오늘 기준 진행 중 또는 30일 이내 시작 예정). schedule 없으면 PROMO_SCHEDULE 폴백.
function getActivePromos(schedule) {
  const list = (schedule && schedule.length) ? schedule : PROMO_SCHEDULE.map(p => ({ ...p, type: '공구' }));
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  const out = [];
  list.forEach(p => {
    const startD = new Date(p.start + 'T00:00:00');
    if (isNaN(startD)) return;
    let effEnd = new Date((p.end || p.start) + 'T00:00:00');
    // 종료일 없는 단발 PPL만 게시일+2일 효과창. 시트에 실제 기간(end≠start) 있으면 그대로 사용(2026-06-24 김두부 기간 누락 fix).
    if (p.type === '광고' && (!p.end || p.end === p.start)) { effEnd = new Date(startD); effEnd.setDate(effEnd.getDate() + 2); }
    const dToStart = Math.ceil((startD - t0) / 86400000);
    const dToEnd = Math.ceil((effEnd - t0) / 86400000);
    if (dToEnd < 0) return; // 끝남
    if (dToStart > 30) return; // 30일 이상 미래 제외
    const active = dToStart <= 0 && dToEnd >= 0;
    let dDay;
    if (dToStart > 0) dDay = `시작 D-${dToStart} (${p.start})`;
    else if (p.type === '광고') dDay = active ? `게시 (${p.start})` : `~${p.start}`;
    else if (dToEnd > 0) dDay = `종료 D-${dToEnd} (~${p.end})`;
    else dDay = `오늘 종료 (${p.end})`;
    out.push({ ...p, dToStart, dToEnd, dDay, active });
  });
  // 활성 먼저, 그 다음 가까운 순
  return out.sort((a, b) => (b.active - a.active) || (a.dToStart - b.dToStart));
}

// 이전 GCal 호출 함수는 안 쓰지만 외부 export 호환 위해 빈 함수로 유지
async function getKkulDongYiSchedule() { return null; }

// Clarity URL별 페이지 데이터 (DeadClick + Quickback + ScrollDepth) — 1회 호출로 다 받음
// 결제 흐름·상품 페이지·자동 마찰 진단 모두 이 한 번의 응답에서 분기
async function getClarityPageStats(daysBack = 1) {
  try {
    const url = `https://www.clarity.ms/export-data/api/v1/project-live-insights?projectId=${CLARITY_PROJECT_ID}&numOfDays=${daysBack}&dimension1=URL`;
    const data = await fetchJson(url, { 'Authorization': `Bearer ${clarityToken}` });
    if (!Array.isArray(data)) return null;
    const pick = (n) => (data.find(m => m.metricName === n) || {}).information || [];
    const dead = pick('DeadClickCount'), quick = pick('QuickbackClick'), scroll = pick('ScrollDepth');
    // ★2026-10-08: 클래리티는 주소를 `Url` 키로 준다 — 예전 코드는 URL/url/name 만 읽어 6월부터 페이지별 14칸(결제 6 · 상품 8)이 전부 0 이었다.
    //   주소마다 꼬리표(크리테오 cto_pld·utm 등)가 달라 같은 페이지가 수백 줄로 쪼개져 온다 → 경로(+상품번호)로 묶고 세션 가중 평균.
    //   크리테오 무료 배너 손님(cafe_mkt=criteo · 평균 4~5초 · 구매 0.01%)과 카마솥(ka-masot.com)은 뺀다.
    //   ⚠️응답은 지표마다 1,000줄까지라(크리테오 한 줄짜리 주소가 절반 넘게 차지) 결제 페이지는 표본이 작거나 빠질 수 있다.
    const rawUrl = (x) => x.Url || x.URL || x.url || x.name;
    const keyOf = (raw) => {
      const s = String(raw || ''); if (!s || /ka-masot\.com/i.test(s) || /criteo/i.test(s)) return null;
      const path = s.replace(/^https?:\/\/[^/]+/i, '').split('#')[0];
      const i = path.indexOf('?'); const p = i < 0 ? path : path.slice(0, i); const qs = i < 0 ? '' : path.slice(i + 1);
      const pno = qs.match(/(?:^|&)product_no=(\d+)/);
      return (p.toLowerCase() + (pno ? '?product_no=' + pno[1] : '')).slice(0, 80);
    };
    const rawSess = {}; dead.forEach(x => { rawSess[rawUrl(x)] = parseInt(x.sessionsCount || 0) || 0; });
    const byUrl = {};
    const add = (arr, field) => arr.forEach(x => {
      const raw = rawUrl(x), k = keyOf(raw); if (!k) return;
      const o = byUrl[k] = byUrl[k] || { url: k, sessions: 0, _w: {} };
      const w = o._w[field] = o._w[field] || { n: 0, s: 0 };
      if (field === 'scroll') { const n = rawSess[raw] || 1; w.n += n; w.s += n * (x.averageScrollDepth || 0); }
      else { const n = parseInt(x.sessionsCount || 0) || 0; w.n += n; w.s += n * (x.sessionsWithMetricPercentage || 0); if (field === 'dead') o.sessions += n; }
    });
    add(dead, 'dead'); add(quick, 'quick'); add(scroll, 'scroll');
    Object.values(byUrl).forEach(o => { Object.entries(o._w).forEach(([fl, w]) => { o[fl] = w.n ? Math.round(w.s / w.n * 100) / 100 : 0; }); delete o._w; });
    const all = Object.values(byUrl);
    // 자동 마찰(결제·상품 페이지 제외 = 그 외 페이지에서 폭증한 것): 데드 ≥10%, 세션 10+ (10/8 뒤로 ≥50% 조건 뺌)
    const isCheckout = (u) => /\/(order\/basket|order\/orderform|member\/login)/.test(u);
    const isProduct = (u) => /(product_no=|surl\/p\/)/.test(u);
    const friction = all.filter(x => x.sessions >= 10 && !isCheckout(x.url) && !isProduct(x.url) && (x.dead || 0) >= 10)   /* 10/8: 뒤로가기 단독(≥50%)은 인앱 노이즈라 뺌 */
      .sort((a, b) => ((b.dead || 0) + (b.quick || 0) * 0.3) - ((a.dead || 0) + (a.quick || 0) * 0.3))
      .slice(0, 1);
    return { byUrl, friction };
  } catch (e) { console.error('[Clarity 페이지 데이터 오류]', e.message); return null; }
}

// 결제 흐름 3페이지 + 상품 페이지(매출 top SKU) Clarity 데이터 조회 헬퍼
function pickClarityPage(byUrl, predicate) {
  if (!byUrl) return null;
  const matches = Object.values(byUrl).filter(predicate);
  if (!matches.length) return null;
  return matches.sort((a, b) => b.sessions - a.sessions)[0];
}

// ── Claude 분석 ────────────────────────────────────────
async function getClaudeAnalysis(mode, data) {
  if (!CLAUDE_API_KEY) return null;   // AI OFF(크레딧 소진) — 조용히 건너뜀, 숫자 리포트는 그대로
  const { meta, cafe24, cafe24Products, clarity, ga4, ga4Daily, dailyOrders, reviews, repurchase, segments, restock, voc, songmamans, adAudit, baseline, baselineN, pageStats, memos, promos, salesContext, crm } = data;
  // 운영 중 CRM — Claude가 "이미 하는 것"을 또 추천 못 하게 (2026-06-29)
  const crmCtx = crm && crm.running && crm.running.length
    ? `[★이미 운영 중인 CRM — 아래를 "하라"고 추천 금지, 이미 함]\n${crm.running.join(' · ')}\n(등급쿠폰 운영중·효과 낮으면 "타이밍 바꿔라" 금지 → 다른 수단 제안. 재구매 리마인더 운영중이면 "리마인드 보내라" 금지 → 도달·전환 점검)`
    : '[운영 중 CRM 정보 없음]';
  const f = clarity?.funnel;

  let prompt;
  if (mode === 'daily') {
    const cafeMain = cafe24?.byProduct?.['83'] || {amount:0,count:0};
    const cafeOthers = cafe24 ? Object.entries(cafe24.byProduct||{}).filter(([k])=>k!=='83').reduce((s,[,v])=>({amount:s.amount+v.amount, count:s.count+v.count}), {amount:0,count:0}) : {amount:0,count:0};
    const seg = segments || {};
    const m = seg.member || {newCount:0,retCount:0,newAmt:0,retAmt:0};
    const g = seg.guest || {newCount:0,repeatCount:0,newAmt:0,repeatAmt:0};
    const trafficLine = ga4Daily?.channels?.length
      ? ga4Daily.channels.slice(0,5).map(c=>`${c.name} ${c.sessions}세션`).join(' / ')
      : '-';

    const songCtx = (() => {
      if (!songmamans) return '(미수집)';
      const acts = (songmamans.openActions || []).slice(0, 5).map(a => `- ${a.id} [${a.owner}] ${a.content} (마감 ${a.due || '-'}, ${a.status})`).join('\n') || '없음';
      const decs = (songmamans.recentDecisions || []).slice(-3).map(d => `- ${d.date} ${d.topic} → ${d.decision} [${d.status}]`).join('\n') || '없음';
      const raw = (songmamans.recentRaw || []).slice(-5).map(r => `- ${r[0]} ${r[1]}: ${String(r[2]||'').slice(0,60)}`).join('\n') || '없음';
      const tg = songmamans.tgMessages && songmamans.tgMessages.length
        ? songmamans.tgMessages.join('\n')
        : '(미수집)';
      const botSummary = songmamans.tgBotSummary ? `봇 발화: ${songmamans.tgBotSummary}` : '';
      return `[열린 액션]\n${acts}\n[최근 결정]\n${decs}\n[RAW 시트 최근]\n${raw}\n[단톡방 직접 (사람 메시지 최근 30건)]\n${tg}\n${botSummary}`;
    })();

    prompt = `너는 이태리정미소 CX 관리자야. 송마망봇이 매일 통합 발송하는 영역(매출·메타광고·VOC수집·재입고알림·재고경보)은 분석·🚨 X. 너는 (1) 사이트 행동·결제퍼널 (Clarity·GA4) (2) 리텐션 (Cafe24 raw 세그먼트) (3) 상품별 매출 분포 — **이 세 축만** 1차 분석 대상.

재입고·VOC·광고URL 데이터는 컨텍스트로 인식하되 그것만으로 🚨 띄우지 마. CX·리텐션·상품믹스 통찰과 결합될 때(예: 게스트 비중↑ + 재입고 대기↑ → 회원전환 후크)만 결합해서 한 신호로 다뤄.

송마망 회의록 컨텍스트는 인식만 하고 메시지에 출력 X. 단, 신호 판단할 때 "오늘 회사 분위기·진행중인 일"을 알고 행동 제안에 반영해.

[사이트 — Microsoft Clarity]
- 세션 ${clarity?.totalSessions||'-'} / 스크립트에러 ${clarity?.scriptErrorPct?.toFixed(1)||'-'}% / 빠른뒤로 ${clarity?.quickbackPct?.toFixed(1)||'-'}%
- 데드클릭 ${clarity?.deadClickPct?.toFixed(1)||'-'}% (정상 10↓) / 레이지클릭 ${clarity?.rageClickPct?.toFixed(2)||'-'}% (정상 2↓)
- 인스타 인앱 ${clarity?.instagramPct||'-'}% (트래픽 비중. 50↑면 인앱 노이즈가 ScriptError 부풀림)
- 체류 ${clarity?.activeTimeSec||'-'}초 / 스크롤 ${clarity?.scrollDepth?.toFixed(0)||'-'}%
- 결제 페이지 ${clarity?.funnel?.checkout||0}세션 / 장바구니 ${clarity?.funnel?.cart||0}
- (Clarity 한도 시) GA4 트래픽: ${trafficLine}

[Clarity 해석 가이드 — 매우 중요. 노이즈는 🚨 X]
- ScriptError와 Quickback은 인스타 인앱브라우저·픽셀·서드파티가 늘 뱉는 비차단 노이즈가 큼. 단독 수치만 보고 🚨 띄우지 마.
- 진짜 사이트 막힘은 **데드클릭과 레이지클릭이 같이 임계 초과**할 때만. 둘 다 정상이면 ScriptError 50%·Quickback 15%여도 막힘 아님(노이즈).
- 인스타 인앱 50%↑이면 ScriptError가 자연히 30~50% 범위 나옴(못 고치는 환경). 임계치 10% 기계적 적용 금지.

[매출·주문 — Cafe24 실데이터 (네이버페이/톡 포함 100%)]
- 매출 ${formatMoney(dailyOrders?.revenue||0)} / 주문 ${dailyOrders?.totalCount||0}건 (결제 ${dailyOrders?.paidCount||0} · 취소 ${dailyOrders?.canceledCount||0})
- 유입경로: ${(dailyOrders?.channels||[]).map(c=>`${c.name} ${c.count}`).join(' · ')||'-'}
※ 유입경로는 "주문이 일어난 곳"(자사몰/네이버페이/카카오)이지 광고소재별 추적 아님.

[사이트 장바구니 이탈 — GA4 (참고용, 외부결제 미포함)]
- 장바구니 ${ga4Daily?.checkoutFunnel?.addToCart||0} → 결제진입 ${ga4Daily?.checkoutFunnel?.beginCheckout||0}(${ga4Daily?.checkoutFunnel?.cartToCheckoutPct??'-'}%)
※ ⚠️ GA4 결제진입 이탈은 네이버페이·톡 등 외부결제가 begin_checkout 이벤트 안 쏴서 항상 과소집계됨(어제 cafe24 실주문 85건 vs GA4 결제진입 27 같은 구조). **GA4 이탈% 단독으로는 🚨 절대 X.** 결제 마찰은 아래 Clarity 마찰 페이지로만 판단.

[메타 광고 URL 검증]
- ACTIVE ${adAudit?.total||'-'}개 중 정상 ${adAudit?.healthy||'-'}개 / 진짜 깨짐 ${adAudit?.broken?.length||0}개 / 비표준(작동 OK·UTM 없음) ${adAudit?.nonStandard?.length||0}개
${adAudit?.broken?.length ? adAudit.broken.slice(0,3).map(a=>`- ${a.name}: ${a.reason}`).join('\n') : '- 모두 정상'}
※ broken은 %20·공백·여러 URL 합침 같은 진짜 깨진 것만. broken이 3개 미만이거나 전체의 10% 미만이면 노이즈 수준이라 🚨 X (그냥 해당 광고만 미주에게 핸드오프 메모). nonStandard는 작동하는 표준 상품URL이라 🚨 절대 X(UTM 보강은 측정 갭, 별개 이슈).

[리텐션 — Cafe24 raw 기준, OKR "재구매자 300명"]
- 어제 주문 ${seg.totalOrders||0}건 / 매출 ${formatMoney(seg.totalAmt||0)}
- 회원 ${m.newCount+m.retCount}건 → 신규 ${m.newCount} / 재방문 ${m.retCount} (재방문률 ${(m.newCount+m.retCount)>0?((m.retCount/(m.newCount+m.retCount))*100).toFixed(1):0}%)
- 게스트 ${g.newCount+g.repeatCount}건 → 신규 ${g.newCount} / 반복 ${g.repeatCount}
- CRM 고객목록 매칭 게스트: ${seg.crmMatchedGuests ?? '-'}/${seg.guestPhones?.length || 0}
※ GA4 ecommercePurchases는 카페24 실주문의 15%만 잡혀 측정 신뢰 X — 무조건 위 Cafe24 raw 사용.

[상품별 매출 분포 — 카페24 자사몰, 매출순 top 6 (#83 포함)]
${(() => {
  if (!cafe24 || !cafe24.byProduct) return '- 데이터 없음';
  const all = Object.values(cafe24.byProduct).filter(v => v.count > 0).sort((a, b) => b.amount - a.amount).slice(0, 6);
  if (!all.length) return '- 데이터 없음';
  return all.map(p => {
    const nm = PRODUCT_NAME[String(p.productNo)] || p.name || `#${p.productNo}`;
    return `- ${nm}: ${formatMoney(p.amount)}·${p.count}건`;
  }).join('\n');
})()}
※ #83이 메인이나 다른 SKU 매출 비중·CVR이 의미있는 신호. 단순 합계가 아니라 분포 변화에 주목.

[바질페스토 재입고알림 — CRM 시트]
- 오늘 +${restock?.todayCount||0}건 / 누적 ${restock?.totalCount||0}건 / 대기 ${restock?.pendingCount||0}건
- 이번달 ${restock?.thisMonthCount||0} vs 지난달 ${restock?.lastMonthCount||0} (${restock?.paceVsLastMonth?.toFixed(2)||'-'}배 페이스)
※ 대기 누적이 높고 발송 갱신 안 되면 LTV 누수 신호. 솔라피 실제 발송 확인은 미주 영역.

[부정/중립 VOC — CRM 시트 (어제+오늘)]
${voc && voc.negCount > 0 ? voc.items.map(i=>`- ${i.cls} ${i.rating} ${i.product}: "${i.excerpt}"`).join('\n') : '- 없음 (긍정만 ' + (voc?.totalToday||0) + '건)'}

[직전 7일 평균 대비 어제 (자동 폭증 감지 — 진짜 신호용)]
${(() => {
  if (!baseline || !baselineN) return '- 데이터 부족 (스냅샷 누적 시작 단계, 7일 모이면 자동 비교)';
  const findP = (pno) => pickClarityPage(pageStats?.byUrl, v => v.url.includes(`product_no=${pno}`) || v.url.includes(`/surl/p/${pno}`));
  const findCO = (prefix) => pickClarityPage(pageStats?.byUrl, v => v.url.startsWith(prefix));
  const today = {
    '카페24매출': dailyOrders?.revenue || 0,
    '회원_재방문': segments?.member?.retCount || 0,
    '게스트_신규': segments?.guest?.newCount || 0,
    '사이트_스크립트에러': clarity?.scriptErrorPct || 0,
    '사이트_데드': clarity?.deadClickPct || 0,
    '사이트_레이지': clarity?.rageClickPct || 0,
    '결제_장바구니_데드': findCO('/order/basket')?.dead || 0,
    '결제_장바구니_뒤로': findCO('/order/basket')?.quick || 0,
    '결제_결제폼_데드': findCO('/order/orderform')?.dead || 0,
    '제품87_스크롤': findP('87')?.scroll || 0,
    '제품87_뒤로': findP('87')?.quick || 0,
  };
  const lines = [];
  Object.entries(today).forEach(([k, v]) => {
    const b = baseline[k];
    if (!b || b.n < 3) return; // 비교 표본 3일 미만이면 스킵
    const diff = v - b.avg;
    const pct = b.avg !== 0 ? Math.abs(diff / b.avg * 100) : 0;
    // 폭증/폭락 기준: 절대치 +5%p 이상이거나 +30% 상대변화
    if (Math.abs(diff) >= 5 || pct >= 30) {
      const arrow = diff > 0 ? '↑' : '↓';
      lines.push(`- ${k}: 어제 ${v.toFixed(1)} vs 7일평균 ${b.avg.toFixed(1)} ${arrow} (${diff > 0 ? '+' : ''}${diff.toFixed(1)})`);
    }
  });
  return lines.length ? lines.join('\n') + '\n※ 위 폭증·폭락이 진짜 신호. 일상 노이즈와 구분해서 다뤄.' : '- 7일 평균 대비 큰 변화 없음 (정상 범위)';
})()}

[★매출 해석 맥락 — 위 폭증감지의 매출 수치는 반드시 이걸로 해석할 것]
${salesContext || '- 없음'}

[활성·예정 공구 일정 — 종료 D-3 이내면 대기열 #4(꿀동이 종료 시퀀스) 트리거 강함]
${promos && promos.length ? promos.map(p => `- ${p.title}: ${p.dDay}${p.active ? ' [진행 중]' : ''}`).join('\n') : '- 진행/예정 공구 없음'}

[Jung 현재 진행 중 메모 — CX 대기열 surface 결정 시 참고. 메모에 항목 키워드 들어있으면 그 항목 surface X]
${memos && memos.length ? memos.map(m => `- ${m.text}`).join('\n') : '- 없음'}

[CX 개선 대기열 — Jung 영역, 진행 시 매출 직결. 어제 데이터와 맞물리는 1개만 surface. ★예상 임팩트 수치는 미검증 추정이라 출력에 쓰지 말 것]
1. **장바구니 페이지 데드클릭 진단·수정** — Clarity 세션 5개 보고 막힘 위치 찾기. 트리거: /order/basket 데드 10%↑ 또는 뒤로 50%↑ (현재 누수 미확인 상태라 트리거 실제 초과 시에만)
2. **인스타 인앱→사파리 fallback 배너** — 인앱 감지 시 상단 1줄 "더 빠른 결제: 사파리에서 열기". 트리거: 인스타 인앱 50%↑ AND 그날 인앱 데드클릭 5%↑ (둘 다)
3. **상품 페이지 사회적 증거+퍼스트뷰** — 위 fold에 "320명 구매·평균 4.6점" + 컨셉샷. 트리거: 상품페이지 스크롤 50%↓ 또는 뒤로 30%↑
※ ❌**게스트→회원 5천원 쿠폰 후크는 하지 않기로 결정됨(2026-06).** 마진+멤버십/재구매할인 이미 있고, 게스트 대부분이 외부결제(네이버페이/카카오)라 자사몰 주문완료·온사이트 후크가 안 닿음(구조적). 어떤 형태로도 추천 금지.

※ 위 대기열 중 어제 신호와 직결되는 것이 있으면(=해당 트리거 실제 초과) 액션을 **"[항목명] 빌드 시작 — [구체 위치/단계]"** 형태로 그날 1순위 신호의 액션으로 surface. 직결 안 되면 surface X.
※ 진행 중·완료 표시: 사용자가 '/메모 게스트 후크 진행 중' 같이 메모 등록하면 그 항목은 매일 다시 surface 안 됨 (메모 본문에 항목명 들어있는지로 판단).
※ 송마망봇 영역(공구 결정·SKU 운영·메타광고 직접수정·솔라피 발송·통합매출) 신호는 단독 🚨 X. 우리 봇은 Jung이 직접 자사몰에서 손댈 수 있는 액션만 줘.

[송마망 회의록 — 인식만, 출력 X]
${songCtx}

판단 기준:
- 즉시 행동 필요한가 (yes만 신호로 만듦)
- 5축 중 하나라도 임계 초과·역전·정체면 신호
- 회의록의 "오늘 진행중 액션·최근 결정"을 알고, 신호 발견 시 그 액션이 영향 주는지 명시
- "데이터 미수집"은 신호 X
- ❌ 게스트 비중·재방문률 낮은 건 🚨/액션으로 만들지 마: 게스트 대부분이 외부결제(네이버페이·카카오)라 자사몰 주문완료·온사이트 회원전환 후크가 안 닿음 = 자사몰서 못 고치는 구조(측정만). 회원 전환 후크류 액션 추천 금지.

신호 형식 (있는 만큼만, 최대 3개. 진짜 신호 없으면 1개 또는 ✅ 한 줄로 끝):
🚨 <한 줄 진단 — 항목·핵심수치만, 30자 이내>
근거: <수치 2~3개 콤마 구분, 50자 이내>
액션: <담당자(Jung/경태/소망 중 하나)> · <기한(오늘/이번주)> · <구체 행동 한 가지>

[담당자 배정 룰 — 매우 중요. 정확히 지킬 것]
- **Jung**: 자사몰 UI 수정(상세페이지·결제·주문완료·이메일/팝업 템플릿·테마 코드), CX 행동 분석, 디자인/마케팅 콘텐츠 제작. 자사몰 안에서 손대는 건 전부 Jung.
- **경태**: CRM 시트, CS 응대, 쿠팡/네이버 채널 운영, 재입고알림 시트 발송 추적.
- **소망**: 시딩 인플루언서 팔로우업, 쓰레드 발행.
- ❌ **미주에게 액션 절대 배정 X.** 미주 영역(메타광고 수정·솔라피 알림톡·사입품질·통합매출·VOC·재입고·OAuth)은 송마망봇이 매일 통합 발송하므로 우리 봇은 액션 X. 미주 이름 자체를 액션에 쓰지 마.
- 자사몰 UI 수정처럼 보이는 액션이면 무조건 Jung. "상세페이지 수정"·"장바구니 진단"·"상품페이지 사회적증거" 같은 건 전부 Jung.

모두 정상이면 한 줄: ✅ 특이사항 없음 — <오늘 본업 한 줄>

규칙:
- ★**절대규칙(추측 금지)**: 위 데이터에 실제로 찍힌 측정값만 근거로 써라. 측정 안 된 것을 사실처럼 단정하거나, 측정 없이 액션을 정하지 마(예: "취약 환경"·"누수 의심"·"~일 것"). 액션을 제시하려면 반드시 그 근거 숫자를 같이 대라. 근거 숫자 없으면 "측정 필요"로만. 인과 추측("~때문"·"~로 보임"·"실수로"·"~수 있다")도 금지 — 원인 모르면 "원인 미상, 측정 필요".
- **신호 갯수 채우려고 노이즈 만들지 마.** 진짜 행동이 필요한 것만. 0~3개 사이 자유.
- 신호당 최대 3줄. 장황한 맥락 설명 금지. 회의록 컨텍스트는 액션의 담당자·기한 결정에만 활용.
- 액션은 반드시 행동 가능한 한 가지로 압축. "검토 필요"·"확인 필요" 같은 모호한 말 X.
- **GA4 결제이탈%는 외부결제 미포함이라 단독 🚨 절대 X.** Clarity 마찰페이지(데드/뒤로)가 같이 높을 때만 결제 마찰 신호.
- ScriptError·Quickback 단독 🚨 X. DeadClick·RageClick 같이 임계 초과일 때만.
- **마크다운/구분선 절대 금지**: #, *, **, ---, ===, >, 어떤 구분선도 X. 신호 사이는 빈 줄 1개로만 구분. 일반 텍스트만.
- 도입부 멘트("확인했어요"·"분석합니다"·요약 줄) X. 바로 첫 신호 🚨로 시작.`;
  } else {
    prompt = `너는 이태리정미소(프리미엄 이탈리안 식품 쇼핑몰) CX 분석가야.
아래 데이터에서 **이번 주에 실제로 변한 것**만 골라 짧게 답해줘. 설명·서론 없이 결론만.

[이번 주 데이터]
- 메타 ROAS: ${meta.roas}% / 광고비: ${formatMoney(meta.spend)} / 구매: ${meta.purchases}건
- 스크립트 에러: ${clarity?.scriptErrorPct?.toFixed(1)||'-'}% (기준: 5% 이하)
- 빠른 뒤로가기: ${clarity?.quickbackPct?.toFixed(1)||'-'}% (기준: 8% 이하)
- 스크롤 깊이: ${clarity?.scrollDepth?.toFixed(0)||'-'}% (기준: 50% 이상)
- 활성 체류: ${clarity?.activeTimeSec||'-'}초
- 인스타 인앱: ${clarity?.instagramPct||'-'}%
- 페이지 방문수(Clarity, ★순차 퍼널 아님): 랜딩 ${f?.landing||0} · 상품상세 ${f?.product||0} · 장바구니 ${f?.cart||0} · 구매하기 ${f?.checkout||0}
※ ★이건 각 페이지를 몇 번 봤나이지 "단계별 통과"가 아님. 장바구니 수 < 구매하기 수여도 **역전·이상 아님**(비회원 즉시구매가 장바구니를 건너뜀). 이 숫자로 이탈률·역전 분석 금지.
- GA4 구매전환율(ecommercePurchases): 신규 ${pct(ga4?.userType?.cur?.new?.conv, ga4?.userType?.cur?.new?.sessions)} / 재방문 ${pct(ga4?.userType?.cur?.ret?.conv, ga4?.userType?.cur?.ret?.sessions)} (재방문이 신규보다 현저히 높으면 리텐션 전략 ROI 시그널)
- 재구매(회원·90일): 재구매율 ${repurchase?.repurchaseRate?.toFixed(1)||'-'}% (재구매 ${repurchase?.repeatMembers||0}/${repurchase?.distinctMembers||0}명), 평균 ${repurchase?.avgDaysToRepeat??'-'}일 만에 재구매 / 이번주 재구매 매출비중 ${repurchase?.week?.repShare?.toFixed(0)||'-'}% (회사 OKR: 바질 재구매자 300명)
- 상품별 실판매(cafe24=진실, top 5): ${(() => {
  const bp = (cafe24Products && cafe24Products.byProduct) || {};
  const top = Object.values(bp).filter(v => v.count > 0).sort((a, b) => b.amount - a.amount).slice(0, 5);
  if (!top.length) return '없음';
  const sess = {}; (ga4?.topProducts || []).forEach(p => { sess[String(p.id)] = p.sessions; });
  return top.map(p => {
    const nm = PRODUCT_NAME[String(p.productNo)] || p.name || `#${p.productNo}`;
    const s = sess[String(p.productNo)];
    return `${nm} 실판매 ${p.count}건·${formatMoney(p.amount)}${s ? `(GA4세션 ${s})` : ''}`;
  }).join(' / ');
})()}
※ ★상품 구매수는 반드시 위 cafe24 실판매를 쓸 것. GA4 ecommercePurchases는 네이버페이·톡 등 외부결제를 못 잡아 0으로 나옴 — "세션은 많은데 구매 0"이라는 결론은 측정오류지 사실이 아님(2026-07-27 실제 오진).

[★전주 대비 변화 — 액션 근거는 여기서만 찾을 것]
${(() => {
  const out = [];
  const ch = ga4?.channels || {};
  Object.entries(ch).forEach(([k, v]) => {
    const c = v?.cur?.sessions || 0, p = v?.prev?.sessions || 0;
    if (p >= 100 && c >= 0) { const d = Math.round((c - p) / p * 100); if (Math.abs(d) >= 15) out.push(`- 유입 ${k}: ${p}→${c} (${d > 0 ? '↑' : '↓'}${Math.abs(d)}%)`); }
  });
  const pv = data.pvWoW;
  if (pv && pv.cur && pv.prev) Object.keys(pv.cur).forEach(k => {
    const c = pv.cur[k], p = pv.prev[k];
    if (p >= 100) { const d = Math.round((c - p) / p * 100); if (Math.abs(d) >= 15) out.push(`- 페이지뷰 ${k}: ${p}→${c} (${d > 0 ? '↑' : '↓'}${Math.abs(d)}%)`); }
  });
  return out.length ? out.join('\n') : '- 전주 대비 15% 이상 움직인 지표 없음 (= 이번 주는 특이 변화 없음)';
})()}
${reviews ? `\n[이번 주 리뷰 ${reviews.count}건 / 평균 ${reviews.avg}점]\n${reviews.texts}` : ''}

${crmCtx}

== 출력 형식 (이 형식만. 파트 구분·제목·난이도·머리말 전부 금지) ==
아래 형식으로 **최대 4줄**. 각 줄 한 문장, 80자 이내.

· [변화] 무엇이 얼마나 변했나(A→B ↑↓%) → 그래서 뭘 할지 한 가지
· [변화] …  (최대 2줄까지)
· [리뷰] 이번 주 리뷰에서 나온 것 한 줄 (없으면 이 줄 생략)

★규칙 (어기면 그 줄을 버려라)
1. **"늘 있는 상태"는 쓰지 마.** 장바구니 이탈·전환율 낮음·스크롤 짧음·인앱 이탈은 매주 있는 상수다. 액션 근거로 금지.
2. 근거엔 반드시 **위 [전주 대비 변화] 블록에 있는 숫자**를 써라. 그 블록에 없는 숫자로 액션 만들지 마.
3. **일반 UX 조언 금지**: 버튼 위치·상단 리뷰 노출·배너 삽입·스크롤 유도 같은 건 데이터 없이도 나오는 소리라 금지.
4. **이미 운영 중인 CRM(위 목록)을 "하라"고 하지 마.**
5. 변화가 없으면 **"· 특이 변화 없음 — 유지"** 한 줄로 끝내라. 억지로 채우지 마.
6. 중장기·구조 제안·설명 문단 쓰지 마. 이번 주에 할 것만.

한국어. 번호 매김. ★마크다운 기호(#,*,**,---,>) 금지·일반 텍스트만. 전체 짧고 스캔 가능하게.`;
  }

  try {
    const res = await postJson('api.anthropic.com', '/v1/messages', { 'x-api-key': CLAUDE_API_KEY, 'anthropic-version': '2023-06-01' }, { model: CLAUDE_MODEL, max_tokens: 1000, messages: [{ role:'user', content: prompt }] });
    return res.content?.[0]?.text || null;
  } catch(e) { console.error('Claude 오류:', e.message); return null; }
}

// ── CX 관리자 분석 (개인 DM용) ─────────────────────────
async function getCXManagerAnalysis(data) {
  if (!CLAUDE_API_KEY) return null;
  const { activities, dailyMessages, clarity, ga4Daily, dailyOrders, segments, voc, restock, adAudit, cockpitText, crm } = data;

  const activitiesText = activities && activities.length
    ? activities.slice(-15).map(a => `[${a.id} ${a.status}] ${a.content}`).join('\n')
    : '(기록된 작업 없음)';

  const chatText = dailyMessages && dailyMessages.length
    ? dailyMessages.filter(m => !m.isBot).slice(-30).map(m => `${m.time} ${m.sender}: ${m.text}`).join('\n').slice(0, 3000)
    : '(단톡방 메시지 없음)';

  const cf = ga4Daily?.checkoutFunnel;
  const signals = [
    `매출(Cafe24): ${formatMoney(dailyOrders?.revenue||0)} / 주문 ${dailyOrders?.totalCount||0}건 (결제 ${dailyOrders?.paidCount||0}·취소 ${dailyOrders?.canceledCount||0})`,
    `유입경로(Cafe24): ${(dailyOrders?.channels||[]).map(c=>`${c.name} ${c.count}`).join(' · ') || '-'}`,
    `Clarity: ${clarity ? '정상' : '한도초과'}`,
    `GA4 트래픽: ${ga4Daily?.channels?.slice(0,3).map(c=>`${c.name} ${c.sessions}`).join(' / ') || '-'}`,
    cf ? `사이트 이탈(GA4 참고): 장바구니 ${cf.addToCart} → 결제진입 ${cf.beginCheckout}(${cf.cartToCheckoutPct||'-'}%) ※GA4 구매는 외부결제 미포함이라 매출은 위 Cafe24만 신뢰` : '',
    segments?.totalOrders ? `리텐션: 회원 ${segments.member.newCount+segments.member.retCount}건 (재방문 ${segments.member.retCount}) / 게스트 ${segments.guest.newCount+segments.guest.repeatCount}건` : '리텐션: 미수집',
    `부정 VOC: ${voc?.negCount || 0}건`,
    `재입고: 누적 ${restock?.totalCount||'-'}건 / 대기 ${restock?.pendingCount||'-'}건`,
    `광고 URL 깨짐: ${adAudit?.broken?.length||0}/${adAudit?.total||0}`,
    `운영 중 CRM(이미 함): ${crm?.running?.length ? crm.running.join(' · ') : '미수집'}`,
  ].join('\n');

  const facts = `[OKR] 바질 재구매자 Q2 100명/Q4 300명(현 40) · 자사몰 비중 목표 40%(현 29.6%) · ROAS Guardrail 350%+(현 375%)
[CX 6축] 사이트 막힘·결제 누수·재방문·게스트→회원 전환·SKU ROI·수요/VOC
[은우] CX 책임자. 보고보다 판단 선호, 간결한 답 원함.`;

  const prompt = `너는 은우(이태리정미소 CX 책임자)의 CX 어시스턴트야.
어제~24h의 데이터·은우 작업·단톡방을 보고, 오늘 은우가 알면 좋을 핵심만 추려.

${facts}

[데이터 신호 (어제)]
${signals}

[콕핏 — 은우 현황 (진행중 개입·나중에)]
${cockpitText || '(없음)'}

[은우 작업 (24h)]
${activitiesText}

[단톡방 (24h)]
${chatText}

요청 — ⚠️중복 절대 금지. 아래 "매일 나오는 주제"는 단톡방 리포트가 이미 다루니 **여기 쓰지 마**:
매출 증감·게스트 비중·게스트→회원 후크·휴면 리마인드·공구 점검·재구매율·인앱 결제·결제수단 분포.
여긴 은우 전용 — 이것만:
- ① 콕핏 '진행중' 개입의 Before/After 변화 (개입이 숫자를 움직였나/아직인가). 이게 제일 중요.
- ② 단톡방에 쓰기 애매한 내부 판단 (팀·채널·측정 공백·미주 영역 관찰)
- ③ 어제 없던 진짜 새 신호 (위 매일 주제 제외)
★ 위 3개 중 진짜 쓸 게 없으면 **정확히 "오늘 은우 전용 특이사항 없음" 한 줄만** 출력. 억지로 채우거나 매일 주제 반복하면 안 됨.
★절대규칙(추측 금지): 위 데이터에 찍힌 측정값만 근거로. 측정 안 된 걸 단정하거나 측정 없이 액션 정하지 마. 액션엔 근거 숫자 동반, 없으면 "측정 필요"로만.
★❌게스트→회원 5천원 쿠폰/회원전환 후크는 폐기 결정(2026-06: 마진+멤버십/재구매할인 이미 있음, 게스트 대부분 외부결제라 자사몰서 못 닿음). 어떤 각도로도 추천 금지. 게스트 비중·재방문률 낮은 것도 자사몰서 못 고치는 구조라 액션화 X(측정만).
★❌"운영 중 CRM(이미 함)" 신호에 있는 것(등급쿠폰·재구매 리마인더·재입고·레시피 카카오·VOC 등)을 "하라/보내라/도입하라"고 추천 금지 — 이미 돌고 있음. 언급하려면 "도달·전환 점검" 같은 개선 각도로만.
★인과 추측 금지: "~때문"·"~로 보임"·"실수로"·"~수 있다"·"~인 듯" 같은 원인 추정 쓰지 마. 일어난 사실(측정·관찰된 것)만 적고, 원인 모르면 "원인 미상 — 측정 필요"로 끝내라.

최대 3줄, 마크다운 X.`;

  try {
    const res = await postJson('api.anthropic.com', '/v1/messages',
      { 'x-api-key': CLAUDE_API_KEY, 'anthropic-version': '2023-06-01' },
      { model: CLAUDE_MODEL, max_tokens: 500, messages: [{ role: 'user', content: prompt }] });
    return res.content?.[0]?.text || null;
  } catch(e) { console.error('CX 분석 오류:', e.message); return null; }
}

// ── 결제 전환 액션 (데이터 → 오늘 할 일 1개) ──────────────
// 신뢰 가능한 신호로 우선순위 액션 1개를 정함. 정밀 결제단계는 결제슉 대시보드 보완.
function buildPaymentAction({ dailyOrders, ga4Daily, adAudit, segments }) {
  const cf = ga4Daily && ga4Daily.checkoutFunnel;
  // 1순위: 광고 URL 깨짐 = 유입 오염 → 전환 논하기 전에 광고부터
  if (adAudit && adAudit.total > 0 && adAudit.broken && adAudit.broken.length / adAudit.total > 0.3) {
    return `👉 <b>액션:</b> 광고 URL ${adAudit.broken.length}/${adAudit.total}개 깨짐 먼저 정상화 — 유입이 오염되면 전환은 못 믿어요. 광고관리자에서 깨진 URL 교체/일시중지.`;
  }
  // 2순위: 결제진입 이탈 큼 → 결제슉에서 정밀 확인 후 디자인 1개
  if (cf && cf.addToCart > 0 && cf.beginCheckout / cf.addToCart < 0.6) {
    const dropPct = Math.round((1 - cf.beginCheckout / cf.addToCart) * 100);
    return `👉 <b>액션:</b> 장바구니→결제진입 ${dropPct}% 이탈. 결제슉 대시보드에서 방문→클릭→완료 중 가장 큰 이탈 단계 1개 골라 디자인 수정.`;
  }
  // 3순위: 게스트 비중 높음 → 회원전환 누수
  if (segments && segments.totalOrders > 0) {
    const g = segments.guest, total = segments.totalOrders;
    const guestShare = (g.newCount + g.repeatCount) / total;
    if (guestShare > 0.4) {
      return `👉 <b>액션:</b> 게스트 비중 ${Math.round(guestShare * 100)}%. 결제완료 화면에 회원가입 유도(쿠폰) 노출돼 있는지 점검 — 재구매 LTV 누수.`;
    }
  }
  return `👉 <b>액션:</b> 전환 신호 안정. 결제슉 대시보드로 결제페이지 이탈(방문→클릭→완료)을 주 1회 점검하며 큰 이탈 단계 1개씩 개선.`;
}

// ── 데이터 자가점검 (발송 전 검증, 이상 시 리포트에 표시) ──────
// 목적: 데이터 소스가 조용히 실패(null·0)하거나 숫자가 안 맞을 때 사람이 아니라 봇이 먼저 잡는다.
function buildDataHealthWarnings(d) {
  const w = [];
  const { dailyOrders, cafe24, segments, ga4Daily, clarity, analysis, cxManagerAnalysis, restock, voc, adAudit, ltv, songmamansSales, meta, promos, reportDate } = d;
  const asOf = reportDate || dateStr(1);

  // ① 송마망봇 ↔ 은우봇 매출 교차 (메시지 잡혔을 때만)
  if (songmamansSales && dailyOrders && dailyOrders.revenue > 0) {
    const diff = Math.abs(dailyOrders.revenue - songmamansSales);
    const diffPct = diff / songmamansSales * 100;
    if (diffPct > 5) w.push(`🚨 매출 교차 ${diffPct.toFixed(1)}% 차이 (은우 ${formatMoney(dailyOrders.revenue)} vs 송마망 ${formatMoney(songmamansSales)})`);
    else if (diffPct > 1) w.push(`매출 교차 ${diffPct.toFixed(1)}% 차이 — cutoff·취소 처리 의심`);
  }
  // ② AOV 자체 검증
  if (dailyOrders && dailyOrders.totalCount > 0 && dailyOrders.revenue > 0) {
    const expected = Math.round(dailyOrders.revenue / dailyOrders.totalCount);
    if (dailyOrders.aov && Math.abs(expected - dailyOrders.aov) > 100) {
      w.push(`AOV 계산 불일치: 매출/주문=${expected.toLocaleString()} vs 보고 AOV ${dailyOrders.aov.toLocaleString()}`);
    }
  }
  // ③ 세그먼트 합계 = 전체 매출
  if (segments && dailyOrders && dailyOrders.revenue > 0) {
    const segSum = (segments.member?.newAmt || 0) + (segments.member?.retAmt || 0) + (segments.guest?.newAmt || 0) + (segments.guest?.repeatAmt || 0);
    if (segSum > 0) {
      const paidRev = dailyOrders.revenue - (dailyOrders.unpaidRevenue || 0);   // 세그먼트와 같은 기준(결제 끝난 주문)으로 대조
      const diffPct = paidRev > 0 ? Math.abs(segSum - paidRev) / paidRev * 100 : 0;
      if (diffPct > 5) w.push(`세그먼트 합계 ${formatMoney(segSum)} ≠ 결제 끝난 매출 ${formatMoney(paidRev)} (${diffPct.toFixed(1)}%)`);
    }
  }
  // ④ Funnel 단조성 — 진짜 이상만 alert.
  //    begin_checkout > 구매 역전(결제완료>결제진입)은 측정구조상 정상: 외부결제(네이버·카카오)는
  //    begin_checkout 미발사(과소)인데 purchase는 GA4 MP push로 외부결제까지 보강(정확)됨 [[ga4-mp]].
  //    의미있는 이상은 "구매 > 장바구니"(상류보다 하류가 큼) 뿐.
  if (ga4Daily?.checkoutFunnel) {
    const f = ga4Daily.checkoutFunnel;
    if (f.beginCheckout > f.addToCart) w.push(`funnel 역전: 결제진입(${f.beginCheckout}) > 장바구니(${f.addToCart})`);
    if (f.purchase && f.addToCart && f.purchase > f.addToCart) w.push(`funnel 역전: 결제완료(${f.purchase}) > 장바구니(${f.addToCart})`);
  }
  // ⑤ LTV fetch 건강성 — 운영 시작(자사몰 2025-12 오픈)이라 lookback span 짧은 건 정상(오탐 제거).
  //    진짜 이상은 "최근 주문이 안 들어옴" = 토큰/페이지네이션으로 최신 데이터 누락.
  if (ltv && ltv.회원_총수_365d > 100 && ltv.최신_주문일) {
    const newestMs = new Date(ltv.최신_주문일 + 'T00:00:00Z').getTime();
    const cutoffMs = new Date(asOf + 'T00:00:00Z').getTime() - 2 * 86400000; // 기준일-2일 이내 주문 있어야 정상
    if (newestMs < cutoffMs) {
      w.push(`LTV fetch 누락 의심 — 최근 주문일 ${ltv.최신_주문일}, 기준일 ${asOf}보다 오래됨 (토큰·페이지네이션)`);
    }
  }
  // ⑥ 토큰 만료 감지 — 발송 중단 신호
  if (!dailyOrders || dailyOrders.totalCount === 0) {
    w.push('🚨 카페24 주문 0건 — fetch 실패 또는 진짜 0건. 토큰·VPS 확인');
  }
  // ⑦ 진짜 진행중 공구(productNo 있는 것)인데 그 상품 매출 0 — 광고·미래 예정은 제외
  if (promos && cafe24?.byProduct) {
    promos.forEach(p => {
      if (p.active && p.type === '공구' && p.productNo) {
        const sale = cafe24.byProduct[p.productNo];
        if (!sale || !sale.amount) w.push(`${p.title} 공구 진행중인데 매출 0 — 발행/링크/재고 확인`);
      }
    });
  }
  // ⑧ 메타 ROAS vs 실제(blended) ROAS
  if (meta && meta.spend > 0 && meta.roas > 0 && dailyOrders && dailyOrders.revenue > 0) {
    const blended = Math.round(dailyOrders.revenue / meta.spend * 100);
    const diffPct = ((meta.roas - blended) / blended) * 100;
    if (diffPct > 100) w.push(`🚨 메타 ROAS ${meta.roas}% vs 실제 ${blended}% (메타픽셀 ${diffPct.toFixed(0)}% 과대) — 광고 결정 위험`);
    else if (diffPct > 50) w.push(`메타 ROAS ${meta.roas}% vs 실제 ${blended}% (+${diffPct.toFixed(0)}%) — 자사몰 매출 기여 한계`);
  }

  // 기존 매출/주문/리텐션/트래픽 자체 점검 유지
  if (dailyOrders && dailyOrders.totalCount > 0) {
    if (dailyOrders.revenue === 0) w.push('매출 0원인데 주문 있음 → 금액 집계 오류 의심');
    if (dailyOrders.paidCount > dailyOrders.totalCount) w.push('결제건수 > 주문건수 (모순)');
    if (cafe24 && (cafe24.totalSales - dailyOrders.revenue) > dailyOrders.revenue * 0.03) w.push('상품별 합 > 총매출 3%↑ (집계 불일치 의심)'); // ★2026-08-24: 임계값 1원→3%. 상품별 합=정가×수량(할인 전), 총매출=실수령이라 외부채널 할인만큼 늘 차이가 난다(8/22 실측 1.4%: 네이버페이 1.6%·모바일웹 0.9%). 1원 기준이면 매일 떠서 경고가 신호를 잃었다.
  }
  if (!segments) w.push('리텐션(세그먼트) 미수집');
  else if (segments.guest && (segments.guest.newCount + segments.guest.repeatCount) > 0 && (!segments.guestPhones || segments.guestPhones.length === 0)) {
    w.push('게스트 주문 있는데 전화번호 0건 → 게스트→회원 매칭 불가 (embed=buyer 응답·privacy scope 점검)');
  }
  if (!ga4Daily || !ga4Daily.checkoutFunnel) w.push('GA4 미수집');
  else if (ga4Daily.checkoutFunnel.addToCart > 0 && ga4Daily.checkoutFunnel.beginCheckout === 0) {
    w.push('결제진입 0 (추적 누락 의심 — 장바구니는 잡히는데 결제진입 이벤트 미발화)');
  }
  if (!clarity) w.push('Clarity 한도/미수집(GA4 백업으로 대체됨)');
  // ★AI 분석은 의도적으로 OFF(2026-07-28 C안) → 비어있는 게 정상이라 경고 안 함.
  //   AI_ANALYSIS_ON=1로 되살렸을 때만 누락을 경고.
  if (AI_ANALYSIS_ON && !analysis) w.push('CX 판단(Claude) 비어있음');
  if (AI_ANALYSIS_ON && !cxManagerAnalysis) w.push('CX 관리자 분석(Claude) 비어있음');
  if (!restock) w.push('재입고알림(CRM) 미수집');
  if (adAudit && adAudit.total > 0 && adAudit.broken && adAudit.broken.length / adAudit.total > 0.5) {
    w.push(`광고 URL 절반 이상 깨짐 (${adAudit.broken.length}/${adAudit.total})`);
  }
  return w;
}

// 송마망봇 단톡방 매출 메시지 파싱 — 교차 검증용
function parseSongmamansSales(songmamans) {
  if (!songmamans?.tgMessages) return null;
  // tgMessages는 사람 메시지만. 봇 메시지는 따로 fetch 필요.
  // 일단 raw 시트 RAW 탭에서 매출 행 탐색
  if (songmamans.recentRaw && Array.isArray(songmamans.recentRaw)) {
    for (const row of songmamans.recentRaw) {
      const text = (row || []).join(' ');
      const m = text.match(/자사몰\s*매출[^\d]*([\d,]+)\s*원/) || text.match(/매출\s*([\d,]+)\s*원/);
      if (m) {
        const v = parseInt(m[1].replace(/,/g, ''));
        if (v > 100000) return v; // 노이즈 방지
      }
    }
  }
  return null;
}

// ── 텔레그램 발송 ──────────────────────────────────────
function escapeHtml(s) {
  let str = String(s || '');
  // 깨진 surrogate pair (불완전 이모지·잘린 emoji token) 제거 — Telegram에서 `��` 표시되는 원인
  str = str.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '');
  str = str.replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
  // Unicode replacement character·NULL 등 invisible 문자 strip
  str = str.replace(/[\uFFFD\u0000]/g, '');
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const DRY_RUN = process.env.DRY_RUN === '1';
// ★스냅샷 전용 모드 (2026-08-17): 월요일엔 주간 모드가 일간을 통째 대체해서 **일요일의 일별 스냅샷과
//   GA4 외부결제 push가 매주 빠졌다**(8/2·8/9·8/16 3주 실측 — 저매출일 누락으로 7일 기준선이 부풀려짐).
//   이 모드에선 dailyReport가 데이터 수집·적재(스냅샷·GA4 push)만 하고, 텔레그램 발송과
//   "하루 1회" 전제인 쓰기(경고 에이징·오늘 액션·디자인 사례집)는 전부 건너뛴다.
//   ⚠️7/13에 디자인 사례집만 같은 병으로 따로 고쳤었다 — 근본(일간 전체 스킵)을 이제 고치는 것.
let SNAPSHOT_ONLY = false;
let SHORT_ON_SNAPSHOT = false;   // 월요일 주간 모드에서도 줄인 판(T544)만은 보내기
function sendTelegram(text, replyMarkup) {
  if (SNAPSHOT_ONLY) { console.log('[snapshot-only] 개인 DM 발송 생략'); return Promise.resolve({ ok: true, skipped: true }); }
  if (DRY_RUN) { console.log('\n[DRY_RUN][개인 DM]\n' + text.replace(/<[^>]+>/g, '') + '\n'); return Promise.resolve({ ok: true, dry: true }); }
  const payload = { chat_id: TG_CHAT_ID, text, parse_mode: 'HTML' };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  const tok = (replyMarkup && !DM_BUTTONS_TO_JARVIS) ? TG_TOKEN : DM_TOKEN;
  const viaBot = (t) => postJson('api.telegram.org', `/bot${t}/sendMessage`, {}, payload);
  if (tok === TG_TOKEN) return viaBot(TG_TOKEN);
  // 자비스봇이 못 보내면(토큰 만료·차단 등) 은우봇으로 한 번 더 — DM 이 사라지지 않게
  return viaBot(tok).then(r => (r && r.ok) ? r : (console.log('[T282] 자비스봇 DM 실패 → 은우봇으로: ' + (r && r.description)), viaBot(TG_TOKEN)),
                        e => (console.log('[T282] 자비스봇 DM 오류 → 은우봇으로: ' + e.message), viaBot(TG_TOKEN)));
}
function sendTelegramGroup(text, replyMarkup) {
  if (SNAPSHOT_ONLY) { console.log('[snapshot-only] 단톡방 발송 생략'); return Promise.resolve({ ok: true, skipped: true }); }
  if (DRY_RUN) { console.log('\n[DRY_RUN][단톡방]\n' + text.replace(/<[^>]+>/g, '') + '\n'); return Promise.resolve({ ok: true, dry: true }); }
  const payload = { chat_id: GROUP_CHAT_ID, text, parse_mode: 'HTML' };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return postJson('api.telegram.org', `/bot${TG_TOKEN}/sendMessage`, {}, payload);
}
// 4096자 제한 — 줄 단위로 chunk 발송. 메시지 순서 보장 위해 await 직렬.
// replyMarkup(인라인 버튼)은 마지막 chunk에만 붙임.
async function sendTelegramChunked(text, group, replyMarkup) {
  const send = group ? sendTelegramGroup : sendTelegram;
  const MAX = 3800; // 안전 마진
  if (text.length <= MAX) return await send(text, replyMarkup);
  const lines = text.split('\n');
  const chunks = [];
  let buf = '';
  for (const line of lines) {
    if ((buf + '\n' + line).length > MAX && buf) { chunks.push(buf); buf = line; }
    else { buf = buf ? buf + '\n' + line : line; }
  }
  if (buf) chunks.push(buf);
  let last = null;
  for (let i = 0; i < chunks.length; i++) {
    last = await send(chunks[i], i === chunks.length - 1 ? replyMarkup : undefined);
  }
  return last;
}

// ── ✂️ CX 일간 줄인 판 (T544 · 2026-12-08 은우 「이 세 가지로 다시」 → 모양 OK) ─────────
//   자비스 DM 으로만(단톡 X · 단톡엔 은우가 보고 괜찮은 것만) · 모양 = italy-jungmiso/cx-data/t433/CX일간_줄인판_모양.txt
//   맨 위 두 몰 매출 → ① 이태리 방문 100번당 구매 vs 지난 7일 → ② 광고 도착 상품 페이지별 매출 → ③ 카마솥 공구 밖 매출
//   잰 숫자만 · 영어 지표 이름 없이. ① 은 어제와 지난 7일을 한 번에 같은 기준(GA4 카마솥 주소 뺌 · 카페24 취소 뺀 주문)으로 잰다
//   — 3창 예시(12/7 방문 1,651)는 카마솥 방문이 섞인 GA4 값이라 이 판 숫자와 다르다.
const AD_PLAIN = { '128': '구글 신규 35~54세 광고', '129': '구글 다시 보기 광고', '83': '메타 본진 광고', '84': '메타 본진 광고', '127': '메타 테스트 광고', '88': '구글 0723 광고', '106': '구글 피맥스 광고', '124': '틱톡 광고' };
function ymdAdd(ymd, n) { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
// 이태리 카페24 주문(취소 뺌) 날짜별 건수 · 실패 = null
async function getCafe24ValidCountByDay(startDate, endDate) {
  const by = {};
  for (let offset = 0; offset <= 5000; offset += 100) {
    const data = await fetchJson(`${CAFE24_BASE}orders?start_date=${startDate}&end_date=${endDate}&limit=100&offset=${offset}`,
      { 'Authorization': `Bearer ${CAFE24_ACCESS_TOKEN}`, 'X-Cafe24-Api-Version': CAFE24_API_VERSION });
    if (!data || !Array.isArray(data.orders)) { if (offset === 0) return null; break; }
    data.orders.filter(o => o.canceled === 'F').forEach(o => { const d = String(o.order_date || '').slice(0, 10); by[d] = (by[d] || 0) + 1; });
    if (data.orders.length < 100) break;
  }
  return by;
}
async function buildCxShortReport({ today, dailyOrders, cafe24 }) {
  if (!dailyOrders) return null;
  const man = a => a >= 10000 ? (Math.round(a / 1000) / 10).toFixed(1).replace(/\.0$/, '') + '만' : Math.round(a).toLocaleString('ko-KR') + '원';
  const won = a => man(a).replace(/만$/, '만원');   // 줄 맨 앞 큰 숫자용(「187.4만원」 · 「0원」)
  const md = ymd => `${+ymd.slice(5, 7)}/${+ymd.slice(8, 10)}`;
  const WD = ['일', '월', '화', '수', '목', '금', '토'];
  const runDay = ymdAdd(today, 1);
  const out = [];

  // ③ 재료를 먼저(맨 위 카마솥 매출도 같은 값으로) — 어제 포함 15일
  const km15s = ymdAdd(today, -14);
  const km = await getKamasotGonguSplit(km15s, today);
  const kmY = km ? (km[today] || { gongu: [0, 0], out: [0, 0], who: new Set() }) : null;
  const kmYAmt = kmY ? kmY.gongu[1] + kmY.out[1] : null;

  const itAmt = dailyOrders.revenue || 0;
  out.push(kmYAmt != null
    ? `📊 어제 ${md(today)}(${WD[new Date(today + 'T00:00:00Z').getUTCDay()]}) · 두 몰 ${won(itAmt + kmYAmt)} (이태리 ${man(itAmt)} · 카마솥 ${man(kmYAmt)})`
    : `📊 어제 ${md(today)}(${WD[new Date(today + 'T00:00:00Z').getUTCDay()]}) · 이태리 ${won(itAmt)} (카마솥 조회 실패)`);

  // ① 방문 100번당 구매
  try {
    const s7 = ymdAdd(today, -7), e7 = ymdAdd(today, -1);
    const token = await getGA4Token();
    const [g, ords] = await Promise.all([
      ga4Fetch(token, ga4Host({ dateRanges: [{ startDate: s7, endDate: today }], metrics: [{ name: 'sessions' }], dimensions: [{ name: 'date' }] }, GA4_HOST_NOT_KM)),
      getCafe24ValidCountByDay(s7, today),
    ]);
    const sess = {};
    ((g && g.rows) || []).forEach(r => { const v = r.dimensionValues[0].value; sess[`${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`] = parseInt(r.metricValues[0].value); });
    const yS = sess[today] || 0, yO = ords ? (ords[today] || 0) : null;
    let sS = 0, sO = 0, nDay = 0;
    for (let d = s7; d <= e7; d = ymdAdd(d, 1)) { if (sess[d] > 0 && ords) { sS += sess[d]; sO += ords[d] || 0; nDay++; } }
    if (yS > 0 && yO != null && sS > 0) {
      const yR = yO / yS * 100, aR = sO / sS * 100;
      const dp = aR > 0 ? (yR - aR) / aR * 100 : 0;
      const cmp = Math.abs(dp) < 5 ? `${aR.toFixed(1)}번과 비슷` : `${aR.toFixed(1)}번보다 약 ${Math.round(Math.abs(dp) / 5) * 5}% ${dp > 0 ? '많음' : '적음'}`;
      out.push('', `① 이태리 방문 100번당 구매 ${yR.toFixed(1)}번 · 지난 7일 평균 ${cmp}`,
        `   방문 ${yS.toLocaleString()}번 · 주문 ${yO}건 (지난 7일 = ${md(s7)}~${md(e7)}${nDay < 7 ? ` 중 기록 있는 ${nDay}일` : ''} · 방문 ${sS.toLocaleString()} · 주문 ${sO})`);
    } else out.push('', '① 이태리 방문 100번당 구매 — 오늘 조회 실패');
  } catch (e) { console.error('[줄인 판 ①]', e.message); out.push('', '① 이태리 방문 100번당 구매 — 오늘 조회 실패'); }

  // ② 광고 도착 상품 페이지별 매출 (상품값 · 배송비 뺌)
  if (cafe24 && cafe24.byProduct) {
    const all = Object.values(cafe24.byProduct).filter(v => v.count > 0);
    const tot = all.reduce((s, p) => s + p.amount, 0);
    const label = id => AD_PLAIN[id] || (/확인 중/.test(PRODUCT_NAME[id] || '') ? '어느 광고인지 모르는 광고 페이지' : (PRODUCT_NAME[id] || '').replace(/ 광고 \(/, ' ').replace(/\)$/, ''));
    const ads = all.filter(p => { const n = PRODUCT_NAME[String(p.productNo)] || ''; return /광고/.test(n) && !/공구/.test(n); })
      .sort((a, b) => b.amount - a.amount);
    const org = all.find(p => String(p.productNo) === '27');
    const lines = ads.map(p => `   ${label(String(p.productNo))}(${p.productNo}번) ${man(p.amount)} · ${tot > 0 ? Math.round(p.amount / tot * 100) : 0}%`);
    if (org) lines.push(`   광고 아닌 손님(27번) ${man(org.amount)}`);
    out.push('', '② 어디서 온 손님이 샀나 (이태리 · 광고가 보내는 상품 페이지 기준)', ...(lines.length ? lines : ['   광고 상품 페이지 매출 없음']));
  }

  // ③ 카마솥 공구 밖 매출
  if (km) {
    const d3 = ymdAdd(today, -2);
    let o3 = [0, 0], o15 = [0, 0];
    for (let d = km15s; d <= today; d = ymdAdd(d, 1)) { const c = km[d]; if (!c) continue; o15[0] += c.out[0]; o15[1] += c.out[1]; if (d >= d3) { o3[0] += c.out[0]; o3[1] += c.out[1]; } }
    out.push('', `③ 카마솥 공구 밖 매출 어제 ${won(kmY.out[1])} · 최근 3일(${md(d3)}~${md(today)}) ${o3[0]}건${o3[0] ? ' ' + man(o3[1]) : ''}`);
    const bits = [];
    if (kmY.gongu[1] > 0) {
      const who = [...kmY.who].join('·');
      const g = KM_GONGU_HOME.find(x => kmY.who.has(x.who));
      const per = g ? `(${md(g.start)}~${md(g.end)})` : '';
      bits.push(kmY.out[1] > 0 ? `어제 카마솥 ${man(kmYAmt)} 중 ${who} 공구 ${man(kmY.gongu[1])}${per}` : `어제 카마솥 ${man(kmYAmt)}은 전부 ${who} 공구${per}`);
    }
    bits.push(`공구 밖은 ${md(km15s)}~${md(today)} 15일 동안 ${o15[0]}건 ${man(o15[1])}`);
    const live = KM_GONGU_HOME.find(x => x.start <= runDay && runDay <= x.end) || KM_GONGU_HOME.find(x => x.end === today);
    if (live) bits.push(live.end === runDay ? `${live.who} 공구 오늘 끝` : live.end === today ? `${live.who} 공구 어제 끝` : `${live.who} 공구 ${md(live.end)}까지`);
    out.push('   ' + bits.join(' · '));
  } else out.push('', '③ 카마솥 공구 밖 매출 — 오늘 조회 실패');

  out.push('', '(기준) 매출 = 할인 뺀 실제 받은 돈 · 취소 뺌 · 입금 전 무통장 포함 → 버팀 9시 매출 글과 조금 다를 수 있음',
    '(기준) ① 방문 = GA4 하루 방문(카마솥 주소 뺌) · 주문 = 카페24 취소 뺀 주문 · 어제와 지난 7일을 오늘 아침 같은 때 같이 잼',
    '(기준) ② 상품 번호 = 광고가 보내는 상품 페이지 · 상품값 기준(배송비 뺌)');
  return out.join('\n');
}

// ── 일간 리포트 ────────────────────────────────────────
async function dailyReport() {
  const today = dateStr(1);
  const display = formatDate(today);
  console.log(`[일간] ${today}`);

  // 데이터 fetch — Cafe24 raw 중심 (GA4 newVsReturning은 측정 누락 신뢰 X)
  let [clarity, sheetsTasks, ga4Daily, cafe24, dailyOrders, segments, restock, voc, songmamans, pageStats, kkulSchedule] = await Promise.all([
    getClarityData(),
    getSheetsTasks(),
    getGA4Daily(today),
    getCafe24SalesByProduct(today),
    getCafe24DailyOrders(today),
    getCafe24CustomerSegments(today, 365),
    fetchRestockRequests(),
    fetchNegativeVOC(today),
    fetchSongmamansContext(),
    getClarityPageStats(1),
  ]);
  const promoSchedule = await fetchPromoSchedule();
  const promos = getActivePromos(promoSchedule); // 공구+광고 일정 (실무대시보드 시트 SSOT, 실패시 PROMO_SCHEDULE 폴백)
  // #2 매출 해석 맥락 — 공구/광고 종료 착시 방지 (7일평균이 공구기간 포함이면 종료일이 "폭락"으로 오판)
  const salesContext = (() => {
    const sched = (promoSchedule && promoSchedule.length) ? promoSchedule : PROMO_SCHEDULE.map(p => ({ ...p, type: '공구' }));
    const inR = (day, p) => day >= p.start && day <= (p.end || p.start);
    const act = sched.filter(p => inR(today, p));
    const gonguToday = act.find(p => p.type !== '광고');
    const adToday = act.find(p => p.type === '광고');
    let blGongu = 0;
    for (let d = 1; d <= 7; d++) {
      const day = new Date(new Date(today + 'T00:00:00Z').getTime() - d * 86400000).toISOString().slice(0, 10);
      if (sched.some(p => p.type !== '광고' && inR(day, p))) blGongu++;
    }
    let s = `데이터일(${today}): ` + (gonguToday ? `공구 진행중(${gonguToday.who || gonguToday.title})` : (adToday ? '광고(PPL) 진행중' : '공구·광고 없음(평상시)')) + ` / 직전 7일 중 공구 ${blGongu}일`;
    if (!gonguToday && blGongu >= 2) s += `\n★중요: 7일평균은 공구기간으로 부풀려진 값. 데이터일에 공구 없으면 매출이 평균보다 낮은 건 "공구 종료 효과"지 폭락 아님 → 🚨 매출폭락 escalate 금지. 공구 없는 날끼리 비교해야 진짜 추세.`;
    return s;
  })();
  // pageStats = { byUrl: { url: {dead, quick, scroll, sessions} }, friction: [...top1] }
  if (segments) segments = await enrichGuestSegmentsWithCRM(segments);

  // P0: 메타 광고 URL 검증 (Claude 분석이 adAudit을 입력으로 받으므로 순차 실행)
  const adAudit = await auditMetaAdUrls();
  // 메타 광고 일일 통계도 fetch (스냅샷·baseline 비교용)
  const metaToday = await getMetaStats(today, today);
  // 직전 7일 baseline 가져와서 Claude 프롬프트 컨텍스트로 주입 (자동 폭증 감지)
  const baselineRes = await getDailyBaseline(7);
  // Jung 진행 중 메모 fetch — Claude가 CX 개선 대기열 surface 결정 시 참고
  const memosForClaude = await getMemos();
  const analysis = await getClaudeAnalysis('daily', { clarity, ga4Daily, dailyOrders, cafe24, segments, restock, voc, songmamans, adAudit, baseline: baselineRes.baseline, baselineN: baselineRes.count, pageStats, memos: memosForClaude, promos, salesContext });

  // 🚦 사이트 (Clarity 우선, 한도 시 GA4 트래픽 채널 백업) + GA4 결제 퍼널 통합
  // 매출·유입경로는 송마망봇이 통합 발송하므로 여기선 행동·퍼널 신호만.
  // [[clarity-noise]] 룰: ScriptError·Quickback 단독은 인앱 노이즈. 진짜 막힘은 DeadClick+RageClick 동시 발생만 surface.
  // 인스타인앱 비중과 GA4 funnel만 핵심 신호로 노출.
  // 블록 독립화(2026-06-23): ①방문환경=Clarity 우선/GA4 백업 ②💳결제=cafe24(Clarity 무관·항상) ③막힘페이지=Clarity 고유.
  //   기존엔 ②③이 if(clarity) 안에 묶여 Clarity 한도 시 cafe24 결제데이터까지 통째로 사라졌음 → 출처별로 분리.
  let healthSection = '';
  // ① 방문환경 (디바이스) — Clarity 있으면 인앱 막힘신호(고유)까지, 없으면 GA4 세션/디바이스로 백업
  if (clarity) {
    const e = clarity.env || {};
    const inappPct = e.inAppMetaPct != null ? e.inAppMetaPct : parseFloat(clarity.instagramPct || 0);
    healthSection = `방문환경 ${clarity.totalSessions}세션 · 📱${e.mobilePct || 0}% · 💻${e.pcPct || 0}%`;
    healthSection += `\n· 인스타 인앱 ${inappPct}%${inappPct >= 50 ? ' ⚠️' : ''}${e.inapp ? ` · 인앱 데드클릭 ${e.inapp.deadPct}%·빠른뒤로 ${e.inapp.quickbackPct}%` : ''}`;
    healthSection += `\n· 정상 브라우저 ${e.normalPct || 0}%`;
  } else if (ga4Daily && ga4Daily.totalSessions) {
    healthSection = `방문환경 ${ga4Daily.totalSessions}세션 (GA4) · 📱${ga4Daily.mobilePct}% · 💻${ga4Daily.pcPct}%`;
    healthSection += `\n· 인앱 데드클릭·빠른뒤로(막힘신호)는 Clarity 고유 — 오늘 한도로 생략`;
  } else {
    healthSection = '⚠️ 방문 데이터 없음';
  }
  // ② 💳 결제수단 분포 (cafe24 raw — Clarity와 무관, 항상 노출. 실주문 기준)
  if (dailyOrders?.payMethods) {
    const pm = dailyOrders.payMethods;
    const tot = pm.자체결제 + pm.네이버페이 + pm.카카오페이 + pm.기타간편;
    if (tot > 0) {
      const pct = v => Math.round(v / tot * 100);
      const mix = [];
      if (pm.네이버페이) mix.push(`네이버페이 ${pct(pm.네이버페이)}%`);
      if (pm.카카오페이) mix.push(`카카오 ${pct(pm.카카오페이)}%`);
      if (pm.자체결제) mix.push(`자체결제 ${pct(pm.자체결제)}%`);
      if (pm.기타간편) mix.push(`기타 ${pct(pm.기타간편)}%`);
      healthSection += `\n\n💳 결제 <b>${tot}건</b> · 회원 ${pct(pm.회원)}% : 비회원 ${pct(pm.비회원)}%`;
      healthSection += `\n· ${mix.join(' · ')}`;
      const extGuest = pm.네이버_외부 + pm.카카오_외부;
      if (pm.비회원 > 0 && extGuest > 0) healthSection += `\n· 비회원 ${extGuest}건 = 외부결제(네이버페이 주문형 등, 알림톡만 가능)`;
    }
  }
  // ③ 🔥 막힘 페이지 (Clarity 고유 — DeadClick 기반)
  if (pageStats?.friction?.length) {
    const fpLines = pageStats.friction.map(p => `${p.url} — 데드 ${(p.dead || 0).toFixed(0)}%·뒤로 ${(p.quick || 0).toFixed(0)}% (${p.sessions}세션)`);
    healthSection += `\n🔥 막힘 페이지:\n  ${fpLines.join('\n  ')}`;
  }

  // 🔁 리텐션 (Cafe24 raw — 365일 lookback 윈도우 내 식별)
  // ⚠️ cafe24 customers API에 first_order_date 필드 없음(검증 5/26) → orders raw lookback이 유일 정확 경로.
  let retentionSection;
  if (segments && segments.totalOrders > 0) {
    const total = segments.totalOrders;
    const m = segments.member, g = segments.guest;
    const memberTotal = m.newCount + m.retCount;
    const guestTotal = g.newCount + g.repeatCount;
    const memberSharePct = total > 0 ? (memberTotal / total * 100) : 0;
    const memberRetPct = memberTotal > 0 ? (m.retCount / memberTotal * 100) : 0;
    const guestRepeatPct = guestTotal > 0 ? (g.repeatCount / guestTotal * 100) : 0;
    const crmMatch = segments.crmMatchedGuests != null
      ? ` · CRM매칭 ${segments.crmMatchedGuests}/${segments.guestPhones.length}`
      : '';
    const lb = segments.lookbackDays || 365;
    retentionSection = ''; // ★일별 재방문% 삭제 (2026-07-22 은우 "하루 표본 노이즈, 추세는 주간으로"). 30일 재구매·휴면·VIP(ltvSection)와 세그먼트 매출은 유지.
  } else {
    retentionSection = '⚠️ Cafe24 데이터 미수집';
  }

  // 🛍️ 상품별 매출 분포 (#83 포함 전체 SKU, 매출순 top 6) — 송마망봇이 안 다루는 차원
  // 꿀동이 공구(#83) vs 자체 SKU 의존도 라인 + 항상 (#N) 라벨 (이름 중복 SKU 구분)
  let productSalesSection = '데이터 없음';
  if (cafe24 && cafe24.byProduct) {
    const all = Object.values(cafe24.byProduct).filter(v => v.count > 0).sort((a, b) => b.amount - a.amount);
    if (all.length) {
      const topN = all.slice(0, 6);
      const topAmt = topN.reduce((s, p) => s + p.amount, 0);
      const lines = topN.map(p => {
        const id = String(p.productNo);
        const customNm = PRODUCT_NAME[id];
        const label = customNm ? `${customNm} (#${id})` : `${(p.name || '제품').replace(/^\[.*?\]\s*/, '')} (#${id})`;
        return `${label}: ${formatMoney(p.amount)}·${p.count}건`;
      });
      // 공구 일정 (PROMO_SCHEDULE 메모리 단일 소스) — 활성·예정 모두 표시
      let scheduleLine = '';
      if (promos && promos.length) {
        scheduleLine = promos.map(p => `📅 ${p.title} — ${p.dDay}`).join('\n') + '\n';
      }
      productSalesSection = `${scheduleLine}합계 ${formatMoney(topAmt)}\n${lines.join('\n')}`;
    }
  }

  // 🔗 광고 URL 검증 — broken ≥3 또는 전체의 10% 이상일 때만 🚨 노출 (1~2개 깨짐은 노이즈 수준이라 매일 헛경보 방지)
  let adAuditSection = '';
  if (adAudit) {
    const brokenN = adAudit.broken.length;
    const significant = adAudit.total > 0 && (brokenN >= 3 || brokenN / adAudit.total > 0.1);
    if (significant) {
      const names = adAudit.broken.slice(0, 3).map(a => a.name.slice(0, 20)).join(', ');
      adAuditSection = `\n\n🚨 <b>광고 URL 이상</b> ${brokenN}개/${adAudit.total}개\n${names}${brokenN > 3 ? ` 외 ${brokenN - 3}개` : ''}\n→ 메타 광고 매니저 URL 즉시 확인`;
    }
  }

  // 📦 재입고알림 (오늘 신규 신청 있거나 대기 누적이 클 때만)
  let restockSection = '';
  if (restock) {
    const pace = restock.paceVsLastMonth ? ` · ${restock.paceVsLastMonth.toFixed(1)}배 페이스` : '';
    if (restock.todayCount > 0) {
      restockSection = `\n\n📦 <b>바질페스토 재입고알림</b>\n오늘 +${restock.todayCount}건 · 누적 ${restock.totalCount}건 (대기 ${restock.pendingCount}건)${pace}`;
    } else if (restock.pendingCount >= 100) {
      restockSection = `\n\n📦 <b>바질페스토 재입고알림</b> · 대기 ${restock.pendingCount}건${pace}`;
    }
  }

  // 📢 부정/중립 VOC (있을 때만)
  let vocSection = '';
  if (voc && voc.negCount > 0) {
    const list = voc.items.map(i => `${i.cls || ''} ${i.rating || ''} ${i.product || ''} — "${i.excerpt}"`).join('\n');
    vocSection = `\n\n📢 <b>부정/중립 후기</b> ${voc.negCount}건\n${list}`;
  }

  // 💳 결제 흐름 3페이지 — 매일 같은 자리 추적해 추세 폭증 즉시 감지
  let checkoutSection = '';
  if (pageStats?.byUrl) {
    const m = pageStats.byUrl;
    const basket = pickClarityPage(m, v => v.url.startsWith('/order/basket'));
    const orderform = pickClarityPage(m, v => v.url.startsWith('/order/orderform'));
    const login = pickClarityPage(m, v => v.url.startsWith('/member/login'));
    const fmt = (p) => p ? `데드 ${(p.dead || 0).toFixed(0)}%·뒤로 ${(p.quick || 0).toFixed(0)}% (${p.sessions}세션)` : '데이터 없음';
    if (basket || orderform || login) {
      checkoutSection = `\n\n💳 <b>결제 흐름 마찰</b>
  장바구니: ${fmt(basket)}
  결제폼: ${fmt(orderform)}
  로그인: ${fmt(login)}`;
    }
  }

  // 📜 매출 SKU 페이지 행동 — top 매출 SKU 4개 페이지의 스크롤·뒤로 추적 (Jung 자사몰 수정 신호)
  let productPageSection = '';
  if (pageStats?.byUrl && cafe24 && cafe24.byProduct) {
    const topSkus = Object.values(cafe24.byProduct).filter(v => v.count > 0).sort((a, b) => b.amount - a.amount).slice(0, 4).map(p => String(p.productNo));
    const lines = [];
    topSkus.forEach(pno => {
      const p = pickClarityPage(pageStats.byUrl, v => v.url.includes(`product_no=${pno}`) || v.url.includes(`/surl/p/${pno}`));
      if (p && p.sessions >= 5) {
        const label = PRODUCT_NAME[pno] || `상품 #${pno}`;
        lines.push(`  ${label} (#${pno}): 스크롤 ${(p.scroll || 0).toFixed(0)}%·뒤로 ${(p.quick || 0).toFixed(0)}% (${p.sessions}세션)`);
      }
    });
    if (lines.length) productPageSection = `\n\n📜 <b>매출 SKU 페이지 행동</b>\n${lines.join('\n')}`;
  }

  // 🆕 LTV 3개 surface — 신규 D+30·휴면 91-180·상위10% 점유 (방금 박은 calculateLTVMetrics)
  let ltvForReport = null;
  try { ltvForReport = await calculateLTVMetrics(today); }
  catch (e) { console.error('[LTV daily fetch] 실패:', e.message); }
  const ltvSection = ltvForReport
    ? `· 신규 30일내 재구매 ${ltvForReport.신규_D30_retention}% (${ltvForReport.신규_D30_cohort_size}명 기준) · 휴면(3~6개월) ${ltvForReport.휴면_91_180d}명 · VIP 상위10% = 매출 ${ltvForReport.상위10_매출점유}%`
    : '';

  // 🆕 세그먼트 매출 분해 — 별도 섹션 (빈 줄 분리)
  let segmentSalesSection = '';
  let sumSeg = null, sumTop = null, sumFlow = null; // 🧭 "오늘의 결론" 요약용 캡처 (2026-07-03)
  if (segments && dailyOrders?.revenue > 0) {
    const m = segments.member, g = segments.guest;
    const totalRev = (m?.newAmt || 0) + (m?.retAmt || 0) + (g?.newAmt || 0) + (g?.repeatAmt || 0);
    if (totalRev > 0) {
      const pct = (v) => (v / totalRev * 100).toFixed(0);
      const firstPct = pct(m.newAmt + g.newAmt), repPct = pct(m.retAmt + g.repeatAmt);
      sumSeg = { first: firstPct, rep: repPct };
      segmentSalesSection = `\n\n📊 <b>세그먼트 매출</b> (실결제) — 첫구매 <b>${firstPct}%</b> : 재구매 <b>${repPct}%</b>`
        + `\n· 신규회원 ${pct(m.newAmt)}% · 게스트신규 ${pct(g.newAmt)}% / 재방문회원 ${pct(m.retAmt)}% · 게스트반복 ${pct(g.repeatAmt)}%`;
    }
  }

  // 🆕 인앱 비중 안내문 (50%+일 때만) — 사이트 섹션 안 한 단락 내부
  const inappPct = parseFloat(clarity?.instagramPct || 0);
  const inappNotice = inappPct >= 50
    ? `\n⚠️ 인스타인앱 ${inappPct}% — ScriptError·Quickback 단독은 노이즈 가능. 진짜 막힘은 DeadClick+RageClick 동시만 surface.`
    : '';

  // 🆕 상품 별 매출 (라벨 변경) + 공구 일정 별도 섹션 분리
  let promoScheduleSection = '';
  if (promos && promos.length) {
    const md = d => { const m = String(d || '').match(/\d{4}-(\d{2})-(\d{2})/); return m ? `${+m[1]}/${+m[2]}` : ''; };
    const fmtPromo = p => {
      const emoji = p.type === '광고' ? '🔵' : '🟠';
      const hasRange = p.end && p.end !== p.start;
      const when = (p.type === '공구' || hasRange) ? `${md(p.start)}~${md(p.end)}` : md(p.start);
      let tag;
      if (p.dToStart > 0) tag = `D-${p.dToStart}`;
      else if (p.active) tag = (hasRange && p.dToEnd > 0) ? `진행중 ~${md(p.end)}` : '진행중';
      else tag = '';
      return `${emoji} ${p.type} · ${p.title} — ${when}${tag ? ` (${tag})` : ''}`;
    };
    promoScheduleSection = `\n\n📅 <b>공구·광고 일정</b>\n${promos.map(fmtPromo).join('\n')}`;
  }
  // productSalesSection에서 공구 일정 prepend 제거 — 따로 분리됐으니
  let productSalesOnly = '데이터 없음';
  if (cafe24 && cafe24.byProduct) {
    const all = Object.values(cafe24.byProduct).filter(v => v.count > 0).sort((a, b) => b.amount - a.amount);
    if (all.length) {
      // ★2026-08-03 fix — "합계"가 상위 6종 합이었다(전체 아님). 8/1 실측: 표기 2,077,800 vs
      //   원장 2,394,950, 20종 중 14종(285,050원)이 통째로 빠져 "매출이 안 맞는다"는 지적이 나왔다.
      //   비중(%)도 6종 기준이라 실제보다 부풀려졌음(꿀동이 35% → 실제 31%).
      //   → 합계·비중 모두 전체 기준으로 바꾸고, 안 보여준 것은 "외 N종"으로 한 줄 남긴다.
      const totalAmt = all.reduce((s, p) => s + p.amount, 0);
      const topN = all.slice(0, 6);
      // ★가독 개편 (2026-08-14 은우 "가독 너무 안 좋아"):
      //   %를 맨 앞(집중도 스캔용, 한 자리면 공백 패딩) · 금액은 만 단위 · 이름은 맵→shortName ·
      //   "외 N종"은 구성(이름×개수)을 나열 — "외 6종이 뭐야?"가 다시 안 나오게.
      const fmtMan = a => a >= 10000 ? (Math.round(a / 1000) / 10).toFixed(1).replace(/\.0$/, '') + '만' : formatMoney(a);
      // ★가독(2026-08-28 은우): 광고 이름표가 길어 줄이 넘친다 — 표시만 축약("메타 광고 (본진)"→"메타 본진")
      const nameOf = p => (PRODUCT_NAME[String(p.productNo)] || shortName(p.name))
        .replace(/ 광고 \(/, ' ').replace(/\)$/, '');
      const lines = topN.map(p => {
        const share = totalAmt > 0 ? Math.round(p.amount / totalAmt * 100) : 0;
        return `· <b>${String(share).padStart(2, ' ')}%</b> ${nameOf(p)} #${p.productNo} — ${fmtMan(p.amount)} (${p.count}개)`;
      });
      const rest = all.slice(6);
      if (rest.length) {
        const restAmt = rest.reduce((s, p) => s + p.amount, 0);
        lines.push(`· ${String(Math.round(restAmt / totalAmt * 100)).padStart(2, ' ')}% 외 ${rest.length}종 — ${fmtMan(restAmt)}`);   // 꼬리 나열은 제품군 줄이 대신한다(2026-08-28)
      }
      // ★제품군 합계(2026-08-28 은우 "바질페스토 몇 개, 룽고 몇 개 이런 식으로도")
      //   분류는 표시 라벨이 아니라 원래 상품명으로 — 광고 전용상품(83·88·106·124…)도 실물은 클래식 바질페스토다
      const famOf = (nm) => {
        const s = String(nm || '');
        if (/바질\s*페스토|아보카도\s*페스토/.test(s)) return '바질페스토';
        if (/파네|룽고|톤도|치아바타/.test(s)) return '빵';
        if (/EVOO|올리브|코라티나|프루타토|롤리오/i.test(s)) return '올리브오일';
        if (/다니엘로|파스타|링귀네|스파게티|리가토네|오레키|탈리아|그라냐노/.test(s)) return '파스타';
        if (/드립백|파사라쿠아|커피/.test(s)) return '커피';
        return '기타';
      };
      const fam = {};
      all.forEach(p => { const k = famOf(p.name); fam[k] = fam[k] || { c: 0, a: 0 }; fam[k].c += p.count; fam[k].a += p.amount; });
      const famLine = Object.keys(fam).sort((a, b) => fam[b].a - fam[a].a)
        .map(k => `${k} <b>${fam[k].c}개</b>·${fmtMan(fam[k].a)}(${totalAmt > 0 ? Math.round(fam[k].a / totalAmt * 100) : 0}%)`)
        .join(' / ');
      lines.push(`🧺 제품으로 묶으면: ${famLine}`);
      const t0 = topN[0], t0id = String(t0.productNo);
      sumTop = { nm: PRODUCT_NAME[t0id] || `#${t0id}`, share: totalAmt > 0 ? Math.round(t0.amount / totalAmt * 100) : 0 };
      productSalesOnly = `합계 <b>${formatMoney(totalAmt)}</b> (배송비 제외 · 전체 ${all.length}종)\n${lines.join('\n')}`;
    }
  }

  // 🎯 오늘 할 것 — "오늘 데이터에서 변하는 신호"만. 구조 레버(게스트→회원·휴면윈백)는
  // 콕핏 진행중에 상주하므로 여기서 매일 반복하지 않음(같은 줄 ⏳N일째 나가는 노이즈 제거).
  const dailyActions = [];

  // (0) ★데이터 변화 신호 — 매일 다른 실데이터(담기율·채널 급변·VOC). 공구보다 앞에 = DM이 평이/공구만 X
  try {
    const sigs = await getDailySignals();
    sigs.forEach(s => dailyActions.push(s));
  } catch (e) { console.error('[데일리 신호 호출]', e.message); }
  if (voc && voc.negCount >= 2) {
    const prods = [...new Set((voc.items || []).map(i => i.product).filter(Boolean))].slice(0, 2).join('·');
    dailyActions.push(`🗣 어제 부정 VOC ${voc.negCount}건${prods ? ` (${prods})` : ''} — 반복 패턴인지 확인, 상페·CS 대응`);
  }

  // (1) ★공구·광고 캘린더 알림 전면 제거 (2026-07-27) → ★UTM 미발행 알림도 제거 (2026-08-06 은우
  //     "utm 만들라고 왜 자꾸 올라와. 미주 쪽에서 자동화 해놨잖아"). 8/3부터 공구·광고 UTM은
  //     미주 /공구일정 자동화가 시트·UTM·하트까지 만든다 — 은우가 만들 게 아니므로 알림 자체가 오탐.
  //     은우 담당 UTM(인쇄QR·쓰레드·CRM·메타)은 이 시트(📢공구&광고) 기반이 아니라 여기서 못 잡음.

  // (2) 상품 과의존 — 구조 리스크라 매일 같음 → 주1회(월요일)만, 단 60%↑ 극단이면 즉시
  if (cafe24 && cafe24.byProduct) {
    const all = Object.values(cafe24.byProduct).filter(v => v.count > 0).sort((a, b) => b.amount - a.amount);
    const tot = all.reduce((s, p) => s + p.amount, 0);
    if (all.length && tot > 0) {
      const top = all[0], share = Math.round(top.amount / tot * 100);
      const isMon = new Date().getDay() === 1;
      if (share >= 60 || (share >= 40 && isMon)) {
        const id = String(top.productNo), nm = PRODUCT_NAME[id] || `#${id}`;
        dailyActions.push(`🎯 매출 ${share}%가 ${nm} 하나 — 2위 상품 노출·번들로 분산 (단일 SKU 리스크${share >= 60 ? '·극단' : '·주간 리마인드'})`);
      }
    }
  }

  // (3) 인스타 인앱 — 추측 라벨/매일반복 액션 제거(2026-06-18). 그날 측정된 인앱 데드클릭%가
  //     실제 임계 초과일 때만 환기(측정값 surface, 액션 단정 X). 평상시 측정값은 healthSection에 매일 노출.
  const inDead = clarity?.env?.inapp?.deadPct;
  if (inappPct >= 25 && inDead != null && inDead >= 5) {
    dailyActions.push(`📱 인스타 인앱 ${inappPct}% · 데드클릭 ${inDead}%(임계 초과) — 그날 인앱 결제마찰 실측 신호, 녹화로 원인 확인`);
  }

  // (4) ~~공구 임박 점검~~ 제거 (2026-07-27) → ★공구 "현황 한 줄" 복원 (2026-08-12 은우 "공구 일정 나오던 것 어디 갔어").
  //     7/27에 지운 건 매주 반복되는 D-N "알림"(액션 요구)이고, 이건 잔소리 없는 정보 한 줄.
  //     UTM 미발행 줄이 사실상 공구 예고 역할을 겸했는데 8/12에 그것도 빠져(미주 이관) 가시성이 0이 됐던 것.
  let gonguLine = '';
  try {
    const sched = await fetchPromoSchedule();
    if (sched && sched.length) {
      const t0 = new Date(dateStr(0) + 'T00:00:00');
      const dd = (a, b) => Math.round((a - b) / 86400000);
      const liveRows = sched.filter(p => new Date(p.start + 'T00:00:00') <= t0 && t0 <= new Date(p.end + 'T23:59:59'));
      const live = [];
      for (const p of liveRows) {
        let s = `${p.type === '공구' ? '🟠' : '🔵'} ${p.who} ${dd(t0, new Date(p.start + 'T00:00:00')) + 1}일차(~${p.end.slice(5).replace('-', '/')})`;
        // ★"이때까지의 매출"도 같이 (2026-08-13 은우) — 단톡방 진행중 캠페인과 같은 소스(cafe24 = 진실), 크로스셀 포함 장바구니 전체
        if (p.productNo) {
          try {
            const sales = await getCafe24SalesByProduct(p.start, dateStr(0));
            const bk = sales.basketBy ? sales.basketBy(p.productNo) : null;
            const pd = sales.byProduct[String(p.productNo)] || { amount: 0 };
            const amt = bk && bk.amount ? bk.amount : pd.amount;
            const ord = bk && bk.orders ? `·${bk.orders}건` : '';
            if (amt > 0) {
              s += ` 누적 <b>${formatMoney(Math.round(amt))}</b>${ord}`;
              // 순매출 = 누적 − 전용매출×수수료% (시트 수수료% 열). 크로스셀은 셀러 수수료 대상 아님 전제 —
              // 정산 컨벤션이 다르면 여기 식만 고칠 것. 원가·배송비 반영한 "순이익"은 시트 수식(내순이익)이 정본.
              if (p.fee > 0 && pd.amount > 0) {
                const net = Math.round(amt - pd.amount * p.fee / 100);
                s += ` · 순 ≈${formatMoney(net)}(수수료 ${p.fee}%)`;
              }
            }
          } catch (e) { }
        }
        live.push(s);
      }
      // ★예정 전부 (2026-08-13 은우 "잡힌 것 다 보여줘 — 이 정도 예정돼 있다가 보여야 계획을 세우지")
      const upcoming = sched.filter(p => new Date(p.start + 'T00:00:00') > t0)
        .sort((a, b) => a.start.localeCompare(b.start))
        .map(p => `▫️ ${p.type === '광고' ? '🔵 ' : ''}${p.who} ${p.start.slice(5).replace('-', '/')}~${p.end.slice(5).replace('-', '/')} (D-${dd(new Date(p.start + 'T00:00:00'), t0)})`);
      const parts = [...live, ...upcoming];
      // 세로 목록 (2026-08-13 은우 "공구 세로로 되어 있지 않았나") — 단톡방 일정 섹션과 같은 결
      if (parts.length) gonguLine = `\n\n📅 <b>공구</b>\n${parts.join('\n')}`;
    }
  } catch (e) { console.error('[공구 현황 한 줄]', e.message); }

  // 오늘 액션 = 은우 개인 DM에만(단톡방 중복 제거). 번호 + 3버튼(오늘/나중에/패스)으로 콕핏 연결.
  const dmActions = dailyActions.slice(0, 4);
  const actionSection = dmActions.length
    ? `\n\n🎯 <b>오늘 확인거리</b> (클로드가 확인해 닫습니다)\n${dmActions.map((a, i) => `${i + 1}. ${a}`).join('\n')}\n· (게스트→회원·휴면윈백 등 구조 레버는 콕핏 진행중 참조)`
    : '';
  // ★2026-08-25 은우 "오늘 액션 버튼 빼 — 너한테 던져주고 확인해보기로 했잖아"
  //   액션은 클로드가 CX 데일리 원문을 읽고 숫자로 갈라 닫는다(cx_daily_check.js). 버튼은 이중 처리라 없앤다.
  const actionKeyboard = null;
  // 🤖 CX 판단 — Claude 인사이트 1개를 본문에 통합 (별도 발송하면 묻힘). 실발송엔 채워지고 DRY_RUN(로컬 키 X)만 빔.
  const analysisSection = analysis ? `\n\n🤖 <b>CX 판단</b>\n${analysis}` : '';

  // 🌐 유입 (GA4 채널 → 일상어). ★2026-06-22 정정: GA4 출처(sessionDefaultChannelGroup)는 최근 1~2일이 "집계중"이라
  //   (not set)/미분류가 높게 나왔다 며칠 뒤 채워짐(정상 지연, 추적 깨진 게 아님 — 6/18이 42%→0% 확인). 어제분 리포트는 늘 지연 영향.
  //   → 미분류는 알람 X "집계중"으로 표기. 채널 믹스는 "집계된 것(미분류 제외) 기준"으로 보여줘야 의미있음. 총세션 전일대비만 항상 신뢰(총량=출처무관).
  let inflowSection = '';
  if (ga4Daily && ga4Daily.channels && ga4Daily.channels.length) {
    const ch = ga4Daily.channels, prev = ga4Daily.channelsPrev || [];
    const G = ['Paid Search', 'Cross-network', 'Paid Other', 'Paid Video'], M = ['Paid Social'], U = ['Unassigned'];
    const sumBy = (arr, names) => arr.filter(c => names.includes(c.name)).reduce((s, c) => s + (+c.sessions || 0), 0);
    const tot = ch.reduce((s, c) => s + (+c.sessions || 0), 0);
    const totPrev = prev.reduce((s, c) => s + (+c.sessions || 0), 0);
    if (tot > 0) {
      const g = sumBy(ch, G), m = sumBy(ch, M), u = sumBy(ch, U), d = Math.max(0, tot - g - m - u);
      const attr = Math.max(1, tot - u);                 // 집계된(출처 확인된) 세션 = 미분류 제외
      const p = v => Math.round(v / attr * 100), uPct = Math.round(u / tot * 100);
      const totArrow = totPrev > 0 ? ` (전일 ${tot >= totPrev ? '↑' : '↓'}${Math.round(Math.abs(tot - totPrev) / totPrev * 100)}%)` : '';
      const lagNote = uPct >= 10 ? `\n· 어제 출처 ${uPct}% GA4 집계중 (며칠 뒤 확정·정상 지연)` : '';
      // 유입→전환 2단계 미니펀널 (2026-06-22): 유입=GA4세션·주문=cafe24 validCount(취소제외)=둘 다 정확.
      // 장바구니 중간단계는 GA4가 인앱/외부결제 못 잡아 제외(주간 UTM서도 뺀 이유).
      const ord = (dailyOrders && (dailyOrders.validCount != null ? dailyOrders.validCount : dailyOrders.totalCount));
      const cvrLine = (ord != null && tot > 0) ? ` → 주문 ${ord}건 · 전환율 <b>${(ord / tot * 100).toFixed(1)}%</b>` : '';
      sumFlow = { tot, arrow: totArrow, ord, cvr: ord != null ? (ord / tot * 100).toFixed(1) : null };
      inflowSection = `\n\n🔽 <b>유입→전환</b> (어제)`
        + `\n유입 <b>${tot}세션</b>${totArrow}${cvrLine}`
        + `\n· 구글 광고 ${p(g)}% · 메타·인스타 ${p(m)}% · 직접·자연 ${p(d)}% (집계분)`
        + lagNote;
    }
  }

  // 🧭 오늘의 결론 — 바쁠 땐 이 3~4줄만 (2026-07-03 은우 요청, 이모지 가독)
  const concl = [];
  if (dailyOrders?.revenue > 0) {
    const ordN = dailyOrders.validCount != null ? dailyOrders.validCount : dailyOrders.totalCount;
    concl.push(`💰 매출 <b>${formatMoney(dailyOrders.revenue)}</b> · 🛒 ${ordN}건${sumFlow?.cvr ? ` · ⚡ 전환 <b>${sumFlow.cvr}%</b>` : ''}`);
  }
  // 🍳 카마솥 — 같은 날 카페24 주문(취소 제외). 조회가 안 되면 줄을 안 넣는다(2026-09-28)
  const kmDaily = await getKamasotDaily(today);
  // ★12/7 T540: GA4 카마솥 방문·구매도 같은 줄에(위 💰·⚡ 는 이태리만)
  const kmG = ga4Daily?.km;
  const kmGa = kmG ? ` · 방문 ${kmG.sessions.toLocaleString()} · GA4 구매 ${kmG.purchases}` : '';
  if (kmDaily) concl.push(`🍳 카마솥 <b>${formatMoney(kmDaily.revenue)}</b> · ${kmDaily.count}건${kmDaily.canceled ? ` (취소 ${kmDaily.canceled})` : ''}${kmGa}`);
  else if (kmG) concl.push(`🍳 카마솥 방문 ${kmG.sessions.toLocaleString()} · GA4 구매 ${kmG.purchases} (카페24 조회 실패)`);
  if (sumFlow) concl.push(`🚪 유입 <b>${sumFlow.tot.toLocaleString()}세션</b>${sumFlow.arrow}`);
  // ⏱ 체류·페이지뎁스 — 사이트가 좋아지는지 나쁜지 추세 비교용 (2026-08-04 은우 요청)
  if (ga4Daily?.engagement?.durSec > 0) {
    const e = ga4Daily.engagement;
    const fmtDur = (s) => s >= 60 ? `${Math.floor(s / 60)}분 ${Math.round(s % 60)}초` : `${Math.round(s)}초`;
    const durArrow = e.durSecPrev > 0 ? ` (전일 ${fmtDur(e.durSecPrev)})` : '';
    const pgArrow = e.pagesPrev > 0 ? ` (전일 ${e.pagesPrev.toFixed(1)})` : '';
    concl.push(`⏱ 체류 <b>${fmtDur(e.durSec)}</b>${durArrow} · 📄 뎁스 <b>${e.pages.toFixed(1)}p</b>${pgArrow}`);
  }
  if (sumTop) concl.push(`${sumTop.share >= 60 ? '🚨' : '🎯'} 톱 SKU ${sumTop.nm} <b>${sumTop.share}%</b>${sumTop.share >= 60 ? ' ← 집중 극단' : ''}`);
  if (sumSeg) concl.push(`🔁 첫구매 <b>${sumSeg.first}%</b> : 재구매 <b>${sumSeg.rep}%</b>`);
  const conclusionBlock = concl.length ? `\n🧭 <b>오늘의 결론</b>\n${concl.join('\n')}\n━━━━━━━━━━━━━━━━━` : '';

  // 📣 메타 광고 신호 — 유입 아래에 붙여 「유입이 줄면 광고 탓인지」 같이 본다(2026-10-20 T133)
  // ↑ 10/21 은우 T139 「메타 광고는 여기(자비스 DM)로 줘, 내가 따로 보게, 단톡방 보내지 말고」 → 단톡방에서 뺌. 자비스 봇 열쇠는 PC 에만 있어서 은우 PC 의 italy-jungmiso/tools/meta_ad_dm.js(작업 스케줄러 Jarvis\Meta_Ad_DM)가 getMetaAdSignal(아래 module.exports)을 불러 자비스 DM 으로 보냄

  // 🏁 어제 종료된 캠페인 자동 정산 + 📣 진행중 캠페인 유입→전환
  const wrapupSection = await getPromoWrapups(promoSchedule);
  const activeFunnelSection = await getActivePromoFunnel(promos).catch(() => '');

  // 단톡방 메시지 — 송마망봇과 중복되는 섹션(매출·유입경로·VOC·재입고·광고URL)은 제거.
  // 송마망봇이 매일 통합 발송하므로 은우봇은 CX 고유 차원(사이트행동·결제흐름·상품페이지·리텐션·상품믹스·CX판단)만.
  const msg = `🔎 <b>CX 일간</b> · ${display}
━━━━━━━━━━━━━━━━━${conclusionBlock}
🚦 <b>사이트</b>
${healthSection}${inappNotice}${checkoutSection}${productPageSection}${inflowSection}

🔁 <b>리텐션</b> (Cafe24 raw)
${retentionSection}${ltvSection}${segmentSalesSection}

🛍️ <b>상품 별 매출</b> (상품금액·배송비 제외)
${productSalesOnly}${activeFunnelSection}${promoScheduleSection}${wrapupSection}${analysisSection}`;

  const analysisMsg = analysis ? `🤖 <b>CX 판단</b>\n${analysis}` : null;

  console.log('\n======= 텔레그램 전문 =======');
  console.log(msg.replace(/<[^>]+>/g, ''));
  if (analysisMsg) { console.log('\n--- Claude 분석 ---\n' + analysisMsg.replace(/<[^>]+>/g, '')); }
  console.log('==============================\n');

  let tasksSection = '';
  if (sheetsTasks && sheetsTasks.oneThing) {
    const isDone = sheetsTasks.isDone || sheetsTasks.oneThing.startsWith('[완료]');
    const oneThingText = sheetsTasks.oneThing.replace(/^\[완료\]\s*/, '');
    const statusIcon = isDone ? '✅' : '⬜';
    const oneThingFormatted = isDone ? `<s>${oneThingText}</s>` : oneThingText;
    tasksSection = `\n📋 <b>주간 전략</b>  ⭐ ${statusIcon} ${oneThingFormatted}`;
    if (sheetsTasks.subs.length) {
      const subLines = sheetsTasks.subs.map(s => {
        const done = s.startsWith('[완료]');
        const text = s.replace(/^\[완료\]\s*/, '');
        return done ? `  • <s>${text}</s>` : `  • ${text}`;
      });
      tasksSection += '\n' + subLines.join('\n');
    }
    if (sheetsTasks.note) {
      tasksSection += `\n📌 비고: ${sheetsTasks.note}`;
    }
  }

  // 개인메모 = COMPASS 전략대시보드에서 /메모로 추가한 것 (잊지 않게 매일 자동 표시)
  const compassMemos = await getCompassMemos();
  let memoSection = '';
  if (compassMemos.length > 0) {
    memoSection = `\n📝 <b>개인메모</b> (COMPASS · /메모)\n${compassMemos.map(m => `• ${m}`).join('\n')}`;
  }

  // 역할 고정(2026-05-20): 회의록/일일대화/리마인드는 미주 통합 영역. 은우봇은 CX 행동·이상신호 + 개인 할일/메모만 발송.
  // (processTelegramMessages/getRemindersFromSheet/saveMeetingNotes/getDailyMessagesFromSheet 함수는 personal-metrics 등 추후 재사용 위해 export 유지)

  // ── CX 관리자 분석 (개인 DM에 추가) ──
  // 콕핏 갱신+읽기 — ①분석 입력(진행중 개입 관련 지표 변화) ②DM 끝 한 줄 (보는 1곳)
  let cockpitText = '';
  try { const ck = await postToAppsScript({ action: 'refresh_cockpit' }, APPS_SCRIPT_URL); cockpitText = (ck?.text || '').replace(/🥇[^\n]*ONE THING\n·[^\n]*(\n|$)/, ''); } catch (e) {}   // ONE THING 두 줄 뺌(12/11 T556 · 은우 「시트로 회의 안 해 · 자동기록되던 것 삭제」)
  const [activities, dailyMessages] = await Promise.all([
    getRecentActivities(24).catch(() => []),
    getDailyMessagesFromSheet(today).catch(() => [])
  ]);
  const crmStatus = await fetchCrmStatus(); // 운영 중 CRM — 일간도 "이미 하는 것" 추천 방지
  const cxManagerAnalysis = await getCXManagerAnalysis({
    activities, dailyMessages, clarity, ga4Daily, dailyOrders, segments, voc, restock, adAudit, cockpitText, crm: crmStatus
  });
  const cxManagerSection = cxManagerAnalysis
    ? `\n\n🎯 <b>CX 관리자 분석</b>\n${cxManagerAnalysis}`
    : '';

  // 발송 전 자가점검 — 이상 있으면 콘솔 로그 + 개인 DM에 표시
  const songmamansSales = parseSongmamansSales(songmamans);
  const warnings = buildDataHealthWarnings({
    dailyOrders, cafe24, segments, ga4Daily, clarity, analysis, cxManagerAnalysis, restock, voc, adAudit,
    ltv: ltvForReport, songmamansSales, meta: metaToday, promos, reportDate: today,
  });
  if (warnings.length) console.error('⚠️ 데이터 점검 경고:\n- ' + warnings.join('\n- '));

  // ⏳ 반복 경고/액션 에이징 — 같은 알림이 N일째인지 (무뎌짐 방지). 키=숫자 제거 정규화(수치만 바뀌어도 같은 경고).
  // 해소되면 GAS가 🔔 경고_해소로그에 지속일 기록 (은우가 닫은 증거). DRY_RUN은 상태 오염 방지 위해 skip.
  const alertKey = (s) => String(s).replace(/<[^>]+>/g, '').replace(/[\d,.%]+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 80);
  let alertAges = {};
  if (!DRY_RUN && !SNAPSHOT_ONLY) {   // snapshot-only: 하루 2회 세면 에이징이 이틀치로 부풀어 skip
    try {
      const ar = await postToAppsScript({ action: 'track_alert_ages', keys: warnings.map(alertKey) }, APPS_SCRIPT_URL);
      alertAges = ar?.ages || {};
    } catch (e) { console.error('[경고 에이징]', e.message); }
  }
  const withAge = (s) => { const a = alertAges[alertKey(s)]; return a >= 2 ? `${s} ⏳${a}일째` : s; };
  let msgToSend = msg;
  // 💬 솔라피 잔액 (읽기전용) — 알림톡 CRM이 잔액 고갈로 조용히 멈추는 것 방지 (2026-07-02)
  let solapiLine = '';
  try {
    const bal = await getSolapiBalance();
    if (bal != null) solapiLine = bal < 30000 ? `\n🚨 솔라피 잔액 ${bal.toLocaleString()}원 — 3만원 미만, 충전 필요(알림톡 CRM 멈춤 위험)` : `\n💬 솔라피 잔액 ${bal.toLocaleString()}원`;
  } catch (e) {}
  // 액션엔 ⏳에이징 미적용 — 오늘 데이터로 매일 변하는 맥락 신호라(마감 있는 할일 X). 경고만 에이징.
  const healthSectionDM = (warnings.length || solapiLine) ? `\n\n🔧 <b>데이터 점검</b>\n${warnings.map(x => `⚠️ ${withAge(x)}`).join('\n')}${solapiLine}` : '';

  // 📍 DM 끝 콕핏 한 줄 — 아침 DM에서 바로 "오늘 뭐" (보는 1곳)
  let cockpitLine = '';
  if (cockpitText) {
    const oneM = cockpitText.match(/ONE THING\n· ?(.+)/);
    const wipM = cockpitText.match(/📌 진행중 \((\d+)\)/);
    const one = oneM ? oneM[1].trim() : '';
    cockpitLine = `\n\n📍 <b>콕핏</b> 🥇 ${one && !one.startsWith('(미설정') ? one : '미설정 (/원씽)'} · 📌 진행중 ${wipM ? wipM[1] : '-'}`;
  }

  // ※금요일 "기한 지난 확인 닫기" 리마인드는 17시 일간보고(daily_perf_report.js)에 있다 —
  //   기한 목록(pending)이 그쪽 로컬 상태파일에 있어서. 여기(클라우드)선 못 읽는다.

  // 개인 DM: CX 관리자 분석(은우 전용) + 오늘 액션(3버튼) + 공구 현황 한 줄 + 데이터 점검 + 콕핏 한 줄
  const personalMsg = `☀️ <b>CX 데일리</b> (${today})${cxManagerSection}${actionSection}${gonguLine}${healthSectionDM}`;   // 끝 「📍 콕핏 🥇 … · 📌 진행중」 줄 뺌(12/11 T556)
  // 액션 목록을 GAS에 저장 → 버튼 콜백(cxa:T/L/P:N)이 인덱스로 조회
  if (!DRY_RUN && !SNAPSHOT_ONLY && dmActions.length) {   // snapshot-only: DM이 안 나가니 버튼용 액션 저장도 skip
    await postToAppsScript({ action: 'set_cx_today_actions', actions: dmActions }, APPS_SCRIPT_URL).catch(() => {});
  }

  const groupResult = DAILY_TO_GROUP ? await sendTelegramGroup(msgToSend)
    : CX_DM_OFF ? (console.log('[CX 일간] 은우 DM 끔(12/22 CX_DM_OFF) → 안 보냄'), { ok: true, skipped: true })
    : (await sendTelegramChunked(`🔒 <b>내부용</b> · 단톡엔 안 나감 — 보고 괜찮은 것만 줄인 판으로 단톡에\n\n${msgToSend}`, false)) || { ok: false };
  if (groupResult.ok) {
    // 🤖 CX 판단은 단톡방 본문(analysisSection)에. DM=은우 전용 분석+액션버튼.
    if (!CX_DM_OFF && (cxManagerSection || actionSection || healthSectionDM || gonguLine)) await sendTelegram(personalMsg, actionKeyboard);
    // 🎨 디자인 사례집 — 발송 전 재고 자동보충(미발송<1 브랜드는 Claude 생성·적재) → 매일 1개 개인 DM
    //    snapshot-only: 주간 경로가 이미 발송했으므로 skip(안 하면 월요일에 2개 나감)
    //    ★응답을 반드시 찍는다 — 예전엔 `.catch(() => {})` 로 삼키고 로그도 없어서 2026-09-09~21 12일간
    //      발송이 끊겼는데도 아무 흔적이 없었다(은우가 "디자인큐 남은 것" 물어서 발견). 조용한 실패 금지.
    if (!DRY_RUN && !SNAPSHOT_ONLY) {
      await autoRefillDesignCases().catch(() => {});
      const _dz = await postToAppsScript({ action: 'send_next_design_case' }, APPS_SCRIPT_URL).catch((e) => ({ ok: false, error: String(e && e.message || e) }));
      console.log('[디자인 사례집] 발송 응답:', JSON.stringify(_dz).slice(0, 400));
    }
    console.log('일간 발송 완료 ✅');
  } else {
    console.error('발송 실패 ❌:', JSON.stringify(groupResult));
  }

  // ✂️ CX 일간 줄인 판 (T544) — 자비스 DM 「🔒 내부용」으로만(단톡 X). 본 일간 발송이 실패해도 따로 나간다.
  //   월요일은 주간 모드가 일간을 snapshot-only 로 돌려 다른 DM 이 다 꺼지지만, 줄인 판(일요일치)은 매일 받기로 해서 이것만 보낸다.
  //   수동 백필(mode=snapshot_only)에선 안 보냄.
  if (!CX_DM_OFF && (!SNAPSHOT_ONLY || SHORT_ON_SNAPSHOT)) {
    try {
      const shortMsg = await buildCxShortReport({ today, dailyOrders, cafe24 });
      if (shortMsg) {
        const _so = SNAPSHOT_ONLY; SNAPSHOT_ONLY = false;
        try { const r = await sendTelegramChunked(`🔒 <b>내부용</b> · 줄인 판\n${shortMsg}`, false); console.log('[줄인 판] 발송:', r && r.ok ? 'ok' : JSON.stringify(r).slice(0, 200)); }
        finally { SNAPSHOT_ONLY = _so; }
      } else console.log('[줄인 판] 이태리 주문 조회 실패 → 생략');
    } catch (e) { console.error('[줄인 판] 실패:', e.message); }
  }

  // 📊 일별 스냅샷 저장 (Before/After 측정 + 7일 이동평균 baseline용)
  try {
    let ltv = null;
    try { ltv = await calculateLTVMetrics(today); }
    catch (e) { console.error('[LTV 계산] 실패:', e.message); }
    const snap = buildDailySnapshot(today, { clarity, dailyOrders, segments, meta: metaToday, adAudit, pageStats, ltv, ga4Daily });
    const res = await saveDailySnapshot(snap);
    console.log(`[일별 스냅샷] ${today} 저장 → ${res && res.ok ? 'OK' : JSON.stringify(res)}`);
  } catch (e) { console.error('[일별 스냅샷] 실패:', e.message); }

  // 🔁 Cafe24 외부결제 → GA4 MP push (attribution 정확도 회복)
  try {
    const r = await pushExternalOrdersToGA4(today);
    console.log(`[GA4 외부결제 push] ${today} → ${JSON.stringify(r)}`);
  } catch (e) { console.error('[GA4 외부결제 push] 실패:', e.message); }
}

// ── 주간 스냅샷 (Looker Studio 다차원 보고서용) ──────────
const SNAP_CH_MAP = {
  'Paid Social':'유료SNS(메타)', 'Organic Social':'자연SNS', 'Direct':'직접유입',
  'Organic Search':'검색', 'Paid Search':'검색광고', 'Referral':'리퍼럴',
  'Email':'이메일', 'Display':'디스플레이', 'Paid Other':'기타광고',
  'Organic Shopping':'쇼핑검색', 'Organic Video':'자연동영상', 'Cross-network':'크로스네트워크',
  'Unassigned':'미지정', '(other)':'기타', '(미지정)':'미지정'
};
const snapCh = (ch) => SNAP_CH_MAP[ch] || ch;

// 월~일 주간 범위. weeksAgo=1 → 지난주(완전한 주). 라벨=그 주 월요일(YYYY-MM-DD).
function weekRange(weeksAgo) {
  const now = new Date();
  const day = now.getDay();                  // 0=일 ~ 6=토
  const mondayOffset = (day === 0 ? 6 : day - 1);
  const start = new Date(now); start.setDate(now.getDate() - mondayOffset - weeksAgo * 7);
  const end = new Date(start); end.setDate(start.getDate() + 6);
  const fmt = (d) => d.toISOString().split('T')[0];
  return { start: fmt(start), end: fmt(end), label: fmt(start) };
}

async function buildWeeklySnapshot(weekStart, weekEnd, label) {
  const [meta, cafe24, ga4, campaigns] = await Promise.all([
    getMetaStats(weekStart, weekEnd),
    getCafe24Sales(weekStart, weekEnd),
    getGA4Slices(weekStart, weekEnd),
    getMetaByCampaign(weekStart, weekEnd),
  ]);
  // cafe24 토큰 없으면 sales/count=0 → 실제 0과 구분 위해 blank 처리(주간 0매출은 비현실적)
  const hasCafe24 = cafe24 && (cafe24.sales > 0 || cafe24.count > 0);
  // 실제ROAS = 카페24 실매출 ÷ 광고비 (메타 자체 ROAS는 과대측정 경향이라 실매출 기준이 진짜)
  const realRoas = hasCafe24 && meta.spend > 0 ? Math.round((cafe24.sales / meta.spend) * 100) : '';
  // 메타주장비중 = 메타픽셀매출 ÷ 카페24 실매출 (높을수록 메타가 전체매출을 과하게 자기공으로 주장 = 과대측정)
  const metaShare = hasCafe24 && cafe24.sales > 0 ? Math.round((meta.revenue / cafe24.sales) * 100) : '';

  // 전환율 = cafe24 주문 ÷ GA4 세션(전채널 합). 결제슉/결제퍼널 효과 추적 핵심 지표 (양끝 정확).
  const totalSessions = (ga4.channels || []).reduce((s, c) => s + (c.sessions || 0), 0);
  const convRate = hasCafe24 && totalSessions > 0 ? +((cafe24.count / totalSessions) * 100).toFixed(2) : '';
  const summary = [{
    주차: label,
    광고비: Math.round(meta.spend),
    메타픽셀매출: Math.round(meta.revenue),
    메타ROAS: parseInt(meta.roas) || 0,
    실제ROAS: realRoas,
    메타주장비중: metaShare,
    카페24매출: hasCafe24 ? cafe24.sales : '',
    카페24주문: hasCafe24 ? cafe24.count : '',
    AOV: hasCafe24 && cafe24.count > 0 ? Math.round(cafe24.sales / cafe24.count) : '',
    세션: totalSessions || '',
    전환율: convRate,
  }];
  const channel = ga4.channels.map(c => ({
    주차: label, 채널: snapCh(c.channel), 세션: c.sessions, 전환: c.conv,
    전환율: c.sessions > 0 ? +((c.conv / c.sessions) * 100).toFixed(2) : 0,
  }));
  const customer = ga4.userType.map(u => ({
    주차: label, 구분: u.type === 'new' ? '신규' : u.type === 'returning' ? '재방문' : '미상',
    세션: u.sessions, 전환: u.conv,
    전환율: u.sessions > 0 ? +((u.conv / u.sessions) * 100).toFixed(2) : 0,
  }));
  const campaign = campaigns.map(c => ({
    주차: label, 캠페인: c.campaign, 광고비: c.spend, 매출: c.revenue,
    ROAS: c.roas, CTR: parseFloat(c.ctr) || 0, 구매: c.purchases,
  }));
  return { week: label, summary, channel, customer, campaign };
}

async function saveWeeklySnapshot(weekStart, weekEnd, label) {
  const snap = await buildWeeklySnapshot(weekStart, weekEnd, label);
  const res = await postToAppsScript({ action: 'save_weekly', ...snap }, APPS_SCRIPT_URL);
  console.log(`[스냅샷 ${label}] 채널 ${snap.channel.length} · 고객 ${snap.customer.length} · 캠페인 ${snap.campaign.length} → ${res && res.ok ? 'OK' : JSON.stringify(res)}`);
  return { snap, res };
}

// 지난 N주 백필 (오래된 주부터)
async function backfillWeeklySnapshots(numWeeks = 8) {
  for (let w = numWeeks; w >= 1; w--) {
    const { start, end, label } = weekRange(w);
    try { await saveWeeklySnapshot(start, end, label); }
    catch (e) { console.error(`[백필 ${label}] 실패:`, e.message); }
  }
}

// ── 쿠폰 전환율 (등급쿠폰 사용률 — 미주 발송, 전환 측정은 은우 고유) ──
// 등급쿠폰은 매월 재발급(recurring)이라 당월분은 사용시간 부족 → 직전 캘린더월 발급분으로 측정.
async function fetchCouponConversion() {
  try {
    const headers = { 'Authorization': `Bearer ${CAFE24_ACCESS_TOKEN}`, 'X-Cafe24-Api-Version': CAFE24_API_VERSION };
    const cpData = await fetchJson(`${CAFE24_BASE}coupons?limit=100`, headers);
    // 재구매 유도용 등급쿠폰만 (웰컴=신규용이라 제외, issues 5000+로 무겁기도)
    const coupons = (cpData.coupons || []).filter(c => /VIP|패밀리|Ambassador/i.test(c.coupon_name || ''));
    // 직전월 YYYY-MM (로컬 기준 — toISOString은 UTC라 월초가 전달로 밀려서 쓰면 안 됨)
    const dm = new Date(); dm.setDate(1); dm.setMonth(dm.getMonth() - 1);
    const lastMonth = dm.getFullYear() + '-' + String(dm.getMonth() + 1).padStart(2, '0');
    const out = [];
    for (const c of coupons) {
      let off = 0, all = [];
      while (true) {
        const d = await fetchJson(`${CAFE24_BASE}coupons/${c.coupon_no}/issues?limit=100&offset=${off}`, headers);
        if (!d.issues || !d.issues.length) break;
        all.push(...d.issues);
        if (d.issues.length < 100) break;
        off += 100; if (off > 3000) break;
      }
      const lm = all.filter(i => String(i.issued_date || '').slice(0, 7) === lastMonth);
      if (!lm.length) continue;
      const used = lm.filter(i => i.used_coupon === 'T');
      const orderIds = used.filter(i => i.related_order_id).map(i => i.related_order_id);
      out.push({ name: (c.coupon_name || '').replace(/\[|\]/g, '').slice(0, 14), issued: lm.length, used: used.length, rate: lm.length ? used.length / lm.length * 100 : 0, orders: orderIds.length });
    }
    return { month: lastMonth, coupons: out };
  } catch (e) { console.error('[쿠폰 전환]', e.message); return null; }
}

// ── 재구매 골든타임 세그먼트 (마지막 구매 경과일 버킷) ──
// 재구매 중앙값 ~20일 → D+21~35 = 막 떠나기 시작한 "깨울 타겟"
async function getRepurchaseGoldenZone(asOfDate) {
  try {
    const end = asOfDate || dateStr(1);
    const start = new Date(new Date(end + 'T00:00:00Z').getTime() - 365 * 86400000).toISOString().slice(0, 10);
    const orders = await fetchCafe24OrdersRange(start, end);
    if (!orders.length) return null;
    const lastByMember = {};
    orders.forEach(o => {
      const m = (o.member_id || '').trim();
      if (!m) return;
      const d = String(o.order_date || '').slice(0, 10);
      if (!lastByMember[m] || d > lastByMember[m]) lastByMember[m] = d;
    });
    const today = new Date(end + 'T00:00:00Z');
    const seg = { d0_20: 0, d21_35: 0, d36_60: 0, d61_90: 0, d91: 0 };
    Object.values(lastByMember).forEach(last => {
      const days = Math.round((today - new Date(last + 'T00:00:00Z')) / 86400000);
      if (days <= 20) seg.d0_20++; else if (days <= 35) seg.d21_35++;
      else if (days <= 60) seg.d36_60++; else if (days <= 90) seg.d61_90++; else seg.d91++;
    });
    return { ...seg, total: Object.keys(lastByMember).length };
  } catch (e) { console.error('[재구매 골든존]', e.message); return null; }
}

// ── 헤더 메뉴 페이지뷰 전주 대비 (레시피=재구매 동선 선행지표) ──
// ── 🎬 드라마 협찬 효과 3지표 (KBS2 '사랑이 온다', 2026-07-25 첫방송) ──
// 1창 지정: ①방영 시간대 유입(토·일 밤 30분 단위, 같은 요일 4주 평균 대비 배수)
//           ②브랜드 검색 유입(오가닉+네이버검색, 주말 평균 대비 배수) ③신규 방문 비율
// 판정: ①②가 같이 튀면 드라마 효과. ③은 확인사살. 상세 분석은 cx-data/bot/_drama_3.js
async function getDramaMetrics(thisStart, thisEnd) {
  try {
    const token = await getGA4Token(); if (!token) return null;
    const dow = ymd => new Date(ymd + 'T00:00:00Z').getUTCDay();          // 0=일 6=토
    const isWknd = d => [0, 6].includes(dow(d));
    const base = { start: dateStr(35), end: dateStr(8) };                  // 직전 4주(이번주 제외)
    const ymdOf = v => `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`;
    // ⚠️2026-09-22에 크리테오 제외 필터를 넣었다가 9/23 은우 「1번은 의미 없」으로 되돌렸다.
    //   숫자를 다듬어도 드라마 효과 신호 자체가 없어서(브랜드 검색 7월 55 → 9월 35) 지표를 손볼 값어치가 없다.
    //   ⚠️그래서 `드라마_방영시간대배수` 는 9/9 이후 크리테오가 섞인 값이다. 해석할 때 빼고 봐야 한다.
    //   빼고 재는 도구는 `cx-data/bot/_drama_spike.js`. 상세 memory/project_drama_sponsorship
    // ① 30분 슬롯 (20:00~23:30) — 주말만
    const hm = await ga4FetchIt(token, {
      dateRanges: [{ startDate: base.start, endDate: thisEnd }],
      dimensions: [{ name: 'dateHourMinute' }], metrics: [{ name: 'sessions' }], limit: 100000,
    });
    const slot = {};
    (hm.rows || []).forEach(x => {
      const v = x.dimensionValues[0].value, ymd = ymdOf(v);
      const h = +v.slice(8, 10); if (h < 20 || h > 23) return;
      const key = `${String(h).padStart(2, '0')}:${+v.slice(10, 12) < 30 ? '00' : '30'}`;
      slot[ymd] = slot[ymd] || {}; slot[ymd][key] = (slot[ymd][key] || 0) + (+x.metricValues[0].value);
    });
    const days = Object.keys(slot);
    const curW = days.filter(d => d >= thisStart && d <= thisEnd && isWknd(d));
    const baseW = days.filter(d => d >= base.start && d <= base.end && isWknd(d));
    let peak = null;
    ['20:00', '20:30', '21:00', '21:30', '22:00', '22:30', '23:00', '23:30'].forEach(s => {
      const c = curW.length ? curW.reduce((a, d) => a + ((slot[d] || {})[s] || 0), 0) / curW.length : 0;
      const b = baseW.length ? baseW.reduce((a, d) => a + ((slot[d] || {})[s] || 0), 0) / baseW.length : 0;
      if (b > 0) { const ratio = c / b; if (!peak || ratio > peak.ratio) peak = { s, ratio, cur: Math.round(c), base: Math.round(b) }; }
    });

    // ②③ 일자별 브랜드검색 / 세션·신규
    const bs = await ga4FetchIt(token, {
      dateRanges: [{ startDate: base.start, endDate: thisEnd }],
      dimensions: [{ name: 'date' }, { name: 'sessionSource' }, { name: 'sessionMedium' }],
      metrics: [{ name: 'sessions' }], limit: 5000,
    });
    const brand = {};
    (bs.rows || []).forEach(x => {
      const ymd = ymdOf(x.dimensionValues[0].value), src = x.dimensionValues[1].value, med = x.dimensionValues[2].value;
      if (med === 'organic' || /search\.naver/.test(src)) brand[ymd] = (brand[ymd] || 0) + (+x.metricValues[0].value);
    });
    const su = await ga4FetchIt(token, {
      dateRanges: [{ startDate: base.start, endDate: thisEnd }],
      dimensions: [{ name: 'date' }], metrics: [{ name: 'sessions' }, { name: 'newUsers' }], limit: 200,
    });
    const sess = {}, newu = {};
    (su.rows || []).forEach(x => { const y = ymdOf(x.dimensionValues[0].value); sess[y] = +x.metricValues[0].value; newu[y] = +x.metricValues[1].value; });
    const avgOf = (obj, list) => list.length ? list.reduce((a, d) => a + (obj[d] || 0), 0) / list.length : 0;
    const bBrand = avgOf(brand, baseW), cBrand = avgOf(brand, curW);
    const nr = d => sess[d] ? newu[d] / sess[d] * 100 : 0;
    const bNew = baseW.length ? baseW.reduce((a, d) => a + nr(d), 0) / baseW.length : 0;
    const cNew = curW.length ? curW.reduce((a, d) => a + nr(d), 0) / curW.length : 0;

    const r1 = peak ? peak.ratio : 0, r2 = bBrand > 0 ? cBrand / bBrand : 0;
    return {
      slotPeak: peak, slotRatio: r1,
      brandBase: bBrand, brandCur: cBrand, brandRatio: r2,
      newBase: bNew, newCur: cNew, newDiff: cNew - bNew,
      hit: (r1 >= 1.5 && r2 >= 1.5),
      verdict: (r1 >= 1.5 && r2 >= 1.5) ? '드라마 효과 신호' : (r1 >= 1.5 || r2 >= 1.5) ? '한쪽만 튐 — 관찰' : '신호 없음',
    };
  } catch (e) { console.error('[드라마 지표]', e.message); return null; }
}

async function getPageViewWoW() {
  try {
    const token = await getGA4Token();
    if (!token) return null;
    const tw = { startDate: dateStr(7), endDate: dateStr(1) };
    const lw = { startDate: dateStr(14), endDate: dateStr(8) };
    const q = (dr) => ga4Fetch(token, ga4Host({ dateRanges: [dr], metrics: [{ name: 'screenPageViews' }], dimensions: [{ name: 'pagePathPlusQueryString' }], limit: 400 }, GA4_HOST_NOT_KM));   // 12/7 T540 이태리만
    const [t, l] = await Promise.all([q(tw), q(lw)]);
    const bucket = (rows) => {
      const b = { 레시피: 0, 상품상세: 0, 장바구니: 0, 메인: 0, 마이페이지: 0 };
      (rows || []).forEach(rr => {
        const p = rr.dimensionValues[0].value, pv = parseInt(rr.metricValues[0].value) || 0;
        if (/recipe|레시피/i.test(p)) b.레시피 += pv;
        else if (/product\/detail/.test(p)) b.상품상세 += pv;
        else if (/basket|cart/.test(p)) b.장바구니 += pv;
        else if (p === '/' || /\/index/.test(p)) b.메인 += pv;
        else if (/myshop|mypage/.test(p)) b.마이페이지 += pv;
      });
      return b;
    };
    return { cur: bucket(t.rows), prev: bucket(l.rows) };
  } catch (e) { console.error('[페이지뷰 WoW]', e.message); return null; }
}

// ── UTM 채널 효과 (우리가 정한 campaign별 클릭→주문→매출) ──
// 카카오 친구톡·구글 검색광고·엽서 QR. UTM 적용 후 데이터 들어오기 시작.
// 수동 UTM(print·cta·influencer) 채널별 퍼널: 유입→장바구니→구매→매출. medium 기준 자동 그룹 → channel-* 등 새 캠페인 자동 포함.
// ⚠️ 구매=자사몰 결제분만(외부 간편결제는 GA4 미집계라 floor).
async function getUtmChannelEffect() {
  try {
    const token = await getGA4Token();
    if (!token) return null;
    const tw = { startDate: dateStr(7), endDate: dateStr(1) };
    const res = await ga4Fetch(token, ga4Host({   // 12/7 T540 이태리만
      dateRanges: [tw],
      metrics: [{ name: 'sessions' }, { name: 'addToCarts' }, { name: 'ecommercePurchases' }, { name: 'purchaseRevenue' }],
      dimensions: [{ name: 'sessionMedium' }, { name: 'sessionCampaignName' }],
      dimensionFilter: { filter: { fieldName: 'sessionMedium', inListFilter: { values: ['print', 'cta', 'influencer'] } } },
      limit: 50, orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
    }, GA4_HOST_NOT_KM));
    // 캠페인 한글 라벨 — 그룹 안 세부 표시용 (재입고·웰컴 등이 그룹에 묻히지 않게)
    const campLabel = (c) => {
      if (/^recipe/.test(c)) return '레시피';
      if (c === 'restock') return '재입고';
      if (c === 'welcome') return '웰컴';
      if (c === 'grade-coupon') return '등급쿠폰';
      if (c === 'welcome-benefit') return '웰컴혜택';
      if (c.startsWith('channel-')) return ({ home: '홈', buy: '구매', recipe: '레시피', magazine: '매거진', story: '스토리', cs: '문의' })[c.slice(8)] || c.slice(8);
      return c;
    };
    const grp = {};
    (res.rows || []).forEach(rr => {
      const med = rr.dimensionValues[0].value, camp = rr.dimensionValues[1].value, m = rr.metricValues;
      let key;
      if (med === 'print') key = '엽서 QR';
      else if (med === 'influencer') key = '인플루언서';
      else if (med === 'cta' && /^channel-|welcome-benefit/.test(camp)) key = '카톡 채널메뉴';
      else if (med === 'cta') key = '친구톡 CRM';
      else key = '기타';
      const g = grp[key] || (grp[key] = { ch: key, sessions: 0, carts: 0, purchases: 0, revenue: 0, camps: {} });
      const ss = parseInt(m[0].value) || 0;
      g.sessions += ss;
      g.carts += parseInt(m[1].value) || 0;
      g.purchases += parseInt(m[2].value) || 0;
      g.revenue += Math.round(Number(m[3].value)) || 0;
      const cl = campLabel(camp);
      g.camps[cl] = (g.camps[cl] || 0) + ss;
    });
    return Object.values(grp).filter(g => g.sessions > 0).sort((a, b) => b.sessions - a.sessions);
  } catch (e) { console.error('[UTM 채널 효과]', e.message); return null; }
}

// 주간 UTM 캠페인별 유입→전환 rows (📲 주간_UTM성과 적재용). GA4 노이즈 캠페인 제외, 우리 수동 UTM만.
async function getUtmCampaignRows(start, end) {
  try {
    const token = await getGA4Token();
    if (!token) return [];
    const MED = { cta: '친구톡/카카오', influencer: '인플루언서', cpc: '구글광고', print: '엽서QR', paid_social: '유료SNS' };
    const SKIP = ['(not set)', '(referral)', '(direct)', '(organic)', '(data not available)', ''];
    const res = await ga4FetchIt(token, {
      dateRanges: [{ startDate: start, endDate: end }],
      metrics: [{ name: 'sessions' }, { name: 'ecommercePurchases' }, { name: 'purchaseRevenue' }],
      dimensions: [{ name: 'sessionMedium' }, { name: 'sessionCampaignName' }],
      dimensionFilter: { filter: { fieldName: 'sessionMedium', inListFilter: { values: Object.keys(MED) } } },
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 100,
    });
    const today = dateStr(0);
    return (res.rows || []).filter(r => !SKIP.includes(r.dimensionValues[1].value)).map(r => ({
      week: start, group: MED[r.dimensionValues[0].value] || r.dimensionValues[0].value, campaign: r.dimensionValues[1].value,
      sessions: parseInt(r.metricValues[0].value) || 0, purchases: parseInt(r.metricValues[1].value) || 0, revenue: Math.round(Number(r.metricValues[2].value)) || 0, recordedAt: today,
    }));
  } catch (e) { console.error('[UTM 주간 rows]', e.message); return []; }
}

// 주간 버튼클릭(product_button_click) 위치×버튼별 — GA4 직접전송이라 모바일 잘 잡힘(95%). 📊 주간_버튼클릭 적재용.
async function getButtonClickRows(start, end) {
  try {
    const token = await getGA4Token();
    if (!token) return [];
    const res = await ga4FetchIt(token, {
      dateRanges: [{ startDate: start, endDate: end }],
      dimensions: [{ name: 'customEvent:button_zone' }, { name: 'customEvent:button_label' }],
      metrics: [{ name: 'eventCount' }],
      dimensionFilter: { filter: { fieldName: 'eventName', stringFilter: { value: 'product_button_click' } } },
      orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }], limit: 60,
    });
    const today = dateStr(0);
    return (res.rows || []).map(r => ({
      week: start, zone: r.dimensionValues[0].value, label: r.dimensionValues[1].value,
      clicks: parseInt(r.metricValues[0].value) || 0, recordedAt: today,
    }));
  } catch (e) { console.error('[버튼클릭 주간 rows]', e.message); return []; }
}

// 🔗 UTM watchdog — ★무력화 (2026-08-06 은우 "미주 쪽에서 자동화 해놨잖아").
// 8/3부터 공구·광고 UTM은 미주 /공구일정 자동화가 만들므로 "미발행" 감시 전제가 사라짐.
// 함수는 exports에 물려 있어 껍데기만 남김 — 어디서 불려도 조용히 빈 배열.
async function getMissingUtmRows() {
  return [];
  /* eslint-disable no-unreachable */
  try {
    const sched = await fetchPromoSchedule();
    if (!sched || !sched.length) return [];
    const token = await getGA4Token(); if (!token) return [];
    const u = await fetchJson('https://sheets.googleapis.com/v4/spreadsheets/1nxnsbqQSxv-lRcCDsUh6r16qoyeywVRJhPScd2N21bA/values/' + encodeURIComponent('🔗 UTM 링크') + '?majorDimension=ROWS', { 'Authorization': 'Bearer ' + token });
    const norm = s => String(s || '').replace(/공구|광고/g, '').replace(/[^가-힣A-Za-z0-9]/g, '').trim();
    const utmNorm = norm((u.values || []).map(row => row.join(' ')).join(' '));
    const t0 = new Date(); t0.setHours(0, 0, 0, 0);
    const today = dateStr(0); const out = [];
    sched.forEach(c => {
      const sd = new Date(c.start + 'T00:00:00');
      if (isNaN(sd) || sd < t0) return;          // ★예정만 (시작 >= 오늘)
      if (!c.who) return;
      // ★공구가 전용상품번호를 이미 가지면 UTM 불필요 — 공구 매출은 전용상품 실매출로 추적(=진실). (2026-07-13 꿀동이 2·3차 오탐 fix)
      // 광고(인플루언서 PPL)는 링크 없으면 유입추적 0 → 전용상품 있어도 UTM 필요, 여기서 안 뺌.
      if (c.type === '공구' && c.productNo) return;
      if (utmNorm.includes(norm(c.who))) return; // UTM 이미 있음
      out.push({ date: today, area: 'UTM', action: `🔗 UTM 만들기: ${c.who} (${c.type} ${c.start})` });
    });
    return out;
  } catch (e) { console.error('[UTM watchdog]', e.message); return []; }
}

// ── 월별 결제구분·결제수단·유입 자동 적재 (weeklyReport서 매주 호출, 현재월+지난달 upsert) ──
async function recordMonthlyAuto() {
  const mr = (y, m) => {
    const today = new Date();
    const isCur = (y === today.getFullYear() && m === today.getMonth());
    const endD = isCur ? today.getDate() : new Date(y, m + 1, 0).getDate();
    const mm = String(m + 1).padStart(2, '0');
    return { start: `${y}-${mm}-01`, end: `${y}-${mm}-${String(endD).padStart(2, '0')}`, label: `${y}-${mm}` };
  };
  const now = new Date();
  const cur = mr(now.getFullYear(), now.getMonth());
  const pd = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prev = mr(pd.getFullYear(), pd.getMonth());
  for (const m of [prev, cur]) {
    try {
      const v = (await fetchCafe24OrdersRange(m.start, m.end)).filter(o => o.canceled === 'F');
      const c = { cc_self: 0, cc_naver: 0, cc_kakao: 0, ext_naver: 0, ext_talk: 0, mem: 0, guest: 0, card: 0, prepaid: 0, transfer: 0, cell: 0 };
      v.forEach(o => {
        const p = String(o.order_place_name || ''); const g = (o.payment_gateway_names || []).join('').toLowerCase();
        if (String(o.member_id || '').trim() !== '') c.mem++; else c.guest++;
        if (p.indexOf('네이버') >= 0) c.ext_naver++;
        else if (p.indexOf('톡') >= 0) c.ext_talk++;
        else if (g.includes('naver')) c.cc_naver++;
        else if (g.includes('kakao')) c.cc_kakao++;
        else c.cc_self++;
        const pm = (o.payment_method || []).map(x => String(x).toLowerCase()); const prim = pm.filter(x => x !== 'coupon' && x !== 'point')[0] || pm[0] || '';
        if (prim === 'card') c.card++; else if (prim === 'prepaid') c.prepaid++; else if (prim === 'cell') c.cell++; else if (['cash', 'tcash', 'icash'].indexOf(prim) >= 0) c.transfer++;
      });
      const tot = v.length, store = c.cc_self + c.cc_naver + c.cc_kakao, ext = c.ext_naver + c.ext_talk, P = (n) => tot > 0 ? +(n / tot * 100).toFixed(1) : 0;
      await postToAppsScript({ action: 'record_pay_breakdown', rows: [{ month: m.label, tot, cc_self: c.cc_self, cc_naver: c.cc_naver, cc_kakao: c.cc_kakao, ext_naver: c.ext_naver, ext_talk: c.ext_talk, mem: c.mem, guest: c.guest, storePct: P(store), extPct: P(ext) }] }, APPS_SCRIPT_URL).catch(() => {});
      await postToAppsScript({ action: 'record_pay_method_detail', rows: [{ month: m.label, tot, card: c.card, prepaid: c.prepaid, transfer: c.transfer, cell: c.cell, cardPct: P(c.card), prepaidPct: P(c.prepaid), transferPct: P(c.transfer) }] }, APPS_SCRIPT_URL).catch(() => {});
      const g4 = await getGA4Slices(m.start, m.end);
      const ch = {}; (g4.channels || []).forEach(x => ch[x.channel] = x.sessions);
      const gtot = Object.values(ch).reduce((a, b) => a + b, 0);
      const search = (ch['Organic Search'] || 0) + (ch['Paid Search'] || 0);
      const known = (ch['Paid Social'] || 0) + (ch['Organic Video'] || 0) + (ch['Direct'] || 0) + search + (ch['Organic Shopping'] || 0);
      await postToAppsScript({ action: 'record_traffic_monthly', rows: [{ month: m.label, tot: gtot, paidSocial: ch['Paid Social'] || 0, youtube: ch['Organic Video'] || 0, direct: ch['Direct'] || 0, search, navershop: ch['Organic Shopping'] || 0, etc: gtot - known, psPct: gtot > 0 ? +((ch['Paid Social'] || 0) / gtot * 100).toFixed(1) : 0 }] }, APPS_SCRIPT_URL).catch(() => {});
      console.log('[월별 자동적재]', m.label, 'orders', tot, 'sessions', gtot);
    } catch (e) { console.error('[월별 자동적재]', m.label, e.message); }
  }
}

// ── 주간 리포트 (월요일) ────────────────────────────────
async function weeklyReport() {
  const thisStart = dateStr(7), thisEnd = dateStr(1);
  const display = `${formatDate(thisStart)} ~ ${formatDate(thisEnd)}`;
  console.log(`[주간] ${display}`);

  const [metaThis, metaLast, cafe24This, cafe24Last, clarity, ga4, reviews, repurchase, pvWoW, drama, cafe24Products, kmThis, kmLast] = await Promise.all([
    getMetaStats(thisStart, thisEnd),
    getMetaStats(dateStr(14), dateStr(8)),
    getCafe24Sales(thisStart, thisEnd),
    getCafe24Sales(dateStr(14), dateStr(8)),
    getClarityData(),
    getGA4Weekly(),
    getCafe24Reviews(thisStart, thisEnd),
    getRepurchaseStats(90, thisStart, thisEnd),
    getPageViewWoW(),
    getDramaMetrics(thisStart, thisEnd),   // 🎬 드라마 협찬 3지표
    getCafe24SalesByProduct(thisStart, thisEnd),
    getKamasotRange(thisStart, thisEnd),        // 🍳 12/7 T540 카마솥 칸
    getKamasotRange(dateStr(14), dateStr(8)),
  ]);
  // cafe24 무거운 호출(365일 orders·쿠폰 issues)은 순차 실행 —
  // Promise.all 동시 실행 시 cafe24 rate limit으로 최신 chunk가 누락돼 골든존이 부분 데이터(휴면만)로 나옴.
  const goldenZone = await getRepurchaseGoldenZone(thisEnd);
  const couponConv = await fetchCouponConversion();
  const utmEffect = await getUtmChannelEffect();

  // 📊 레버 baseline 저장 (UI/UX 개입 전후 비교의 기준점) — 매주 자동, 같은 주차 upsert.
  // 이게 있으면 UI/UX 바꾼 뒤 다음주 레버와 비교해 "바꿨더니 숫자가 바뀜"이 측정됨.
  // ★지난주 레버값 먼저 읽기(저장 전에! 저장 후엔 이번주가 마지막 행) — 골든타임 등 "변화 있을 때만" 판정용
  // 🔍 자연검색(브랜드 인지) = 광고 끄면 남는 자산. 네이버/구글로 쪼개야 SEO 레버가 보임.
  //    ★네이버는 m.search.naver 등 referral로 들어오지만 GA4가 Organic Search로 묶어줌(2026-07-28 실측) → source로 재분해.
  //    ★시트 저장(save_levers)보다 먼저 계산해야 값이 누적됨.
  let searchNaver = '', searchGoogle = '', searchSplitLine = '';
  try {
    const _tk = await getGA4Token();
    if (_tk) {
      const q = (s, e) => ga4Fetch(_tk, ga4Host({   // 12/7 T540 이태리만
        dateRanges: [{ startDate: s, endDate: e }],
        dimensions: [{ name: 'sessionSource' }, { name: 'sessionMedium' }], metrics: [{ name: 'sessions' }], limit: 300,
      }, GA4_HOST_NOT_KM));
      const pick = rows => {
        let nv = 0, gg = 0;
        (rows || []).forEach(x => {
          const src = x.dimensionValues[0].value, med = x.dimensionValues[1].value, n = +x.metricValues[0].value;
          if (/naver/i.test(src) && (med === 'organic' || med === 'referral') && !/pay|shopping|orders|blog|talk|link|navercorp/i.test(src)) nv += n;
          else if (/^google$/i.test(src) && med === 'organic') gg += n;
        });
        return { nv, gg };
      };
      const [cur, prev] = await Promise.all([q(thisStart, thisEnd), q(dateStr(14), dateStr(8))]);
      const c = pick(cur.rows), p = pick(prev.rows);
      searchNaver = c.nv; searchGoogle = c.gg;
      searchSplitLine = `\n🔍 자연검색(브랜드 인지): 네이버 ${c.nv}${diff(c.nv, p.nv)} · 구글 ${c.gg}${diff(c.gg, p.gg)}`;
    }
  } catch (e) { console.error('[자연검색 분해]', e.message); }

  let prevLevers = null;
  try {
    const lv = await postToAppsScript({ action: 'get_levers' }, APPS_SCRIPT_URL).catch(() => null);
    const rows = (lv && lv.ok && lv.rows) || [];
    prevLevers = rows.length ? rows[rows.length - 1] : null;
  } catch (e) { }
  try {
    const avgCoupon = couponConv?.coupons?.length ? Math.round(couponConv.coupons.reduce((s, c) => s + c.rate, 0) / couponConv.coupons.length) : '';
    const wk = repurchase?.week;
    const guestPct = wk && wk.guestCount != null && (wk.newCount + wk.repCount + wk.guestCount) > 0
      ? Math.round(wk.guestCount / (wk.newCount + wk.repCount + wk.guestCount) * 100) : '';
    await postToAppsScript({
      action: 'save_levers', 주차: display, 쿠폰전환: avgCoupon, 골든타임: goldenZone?.d21_35 || '',
      레시피PV: pvWoW?.cur?.레시피 || '', 재구매율: repurchase?.repurchaseRate || '', 게스트: guestPct,
      // 🎬 드라마 협찬 3지표 (2026-07-27~) — 매주 누적해야 제품 노출 후 비교 가능
      드라마_방영시간대배수: drama ? +drama.slotRatio.toFixed(2) : '',
      드라마_브랜드검색배수: drama ? +drama.brandRatio.toFixed(2) : '',
      드라마_브랜드검색: drama ? Math.round(drama.brandCur) : '',
      드라마_신규비율: drama ? +drama.newCur.toFixed(1) : '',
      드라마_판정: drama ? drama.verdict : '',
      // 🔍 자연검색(브랜드 인지) — 광고 끄면 남는 자산, SEO 레버 추적용
      자연검색_네이버: searchNaver, 자연검색_구글: searchGoogle,
    }, APPS_SCRIPT_URL).catch(() => {});
    console.log('[레버 baseline] 저장:', display);
  } catch (e) { console.error('[레버 저장]', e.message); }

  // 월별 결제구분·결제수단·유입 자동 적재 (현재월 MTD + 지난달 finalize)
  await recordMonthlyAuto();

  // 📲 주간 UTM 캠페인 성과 적재 (📲 주간_UTM성과 탭) — 매주 자동, 같은 주차 upsert. 유입→전환(GA4, 구매=외부결제 빠진 최소치)
  try {
    const utmRows = await getUtmCampaignRows(thisStart, thisEnd);
    if (utmRows.length) { await postToAppsScript({ action: 'record_utm_weekly', week: thisStart, rows: utmRows }, APPS_SCRIPT_URL); console.log('[주간 UTM 적재]', utmRows.length, '캠페인'); }
  } catch (e) { console.error('[주간 UTM 적재]', e.message); }
  // 📊 주간 버튼클릭 적재 (위치×버튼별, GA4 product_button_click)
  try {
    const btnRows = await getButtonClickRows(thisStart, thisEnd);
    if (btnRows.length) { await postToAppsScript({ action: 'record_button_weekly', week: thisStart, rows: btnRows }, APPS_SCRIPT_URL); console.log('[주간 버튼클릭 적재]', btnRows.length, '행'); }
  } catch (e) { console.error('[주간 버튼클릭 적재]', e.message); }
  // 🔗 ~~UTM watchdog (주1회)~~ 제거 (2026-08-06 은우) — 공구·광고 UTM은 미주 /공구일정 자동화가
  //     생성(8/3 이관)하므로 "만들어라" DM·콕핏 후보 적재가 전부 오탐이었음. getMissingUtmRows도 무력화.

  // 💰 스스 귀속매출 미입력 리마인드 (주1회) — 지난달 스마트스토어 행 G(매출) 비어있으면 DM (2026-07-02)
  try {
    const token2 = await getGA4Token();
    const pm = (() => { const d = new Date(); d.setMonth(d.getMonth() - 1); return d.toISOString().slice(0, 7); })();
    const rev = await fetchJson(`https://sheets.googleapis.com/v4/spreadsheets/1nxnsbqQSxv-lRcCDsUh6r16qoyeywVRJhPScd2N21bA/values/${encodeURIComponent('💰 은우 귀속 매출!A1:G40')}`, { 'Authorization': 'Bearer ' + token2 });
    const rrows = rev.values || [];
    const ssRow = rrows.find(r => String(r[1] || '').includes('스마트스토어') && String(r[0] || '').includes(pm));
    const filled = ssRow && String(ssRow[6] || '').trim();
    // (12/28 은우) 스마트스토어 월매출은 은우 귀속이 아님(브랜드커넥트 개인 계정 성과만) → 입력하라는 DM 끔 · 되돌리기 = false && 빼기
    if (false && !filled) {
      await sendTelegram(`💰 <b>${pm} 스마트스토어 귀속매출 미입력</b>\n💰시트 스마트스토어 행 G열에 지난달 매출 입력 → 협상카드 자동 반영. (입력 후엔 이 알림 안 옴)`, null);
      console.log('[귀속매출 리마인드]', pm, '미입력 DM');
    } else console.log('[귀속매출]', pm, '입력됨 — 리마인드 skip');
  } catch (e) { console.error('[귀속매출 리마인드]', e.message); }

  // 📄 주간 페이지뷰 시트 적재 (PV=실측 사람트래픽, 비교 baseline 누적) — 매주 자동, 같은 주차 upsert
  try {
    const _t = await getGA4Token();
    const _pv = await ga4FetchIt(_t, { dateRanges: [{ startDate: thisStart, endDate: thisEnd }], metrics: [{ name: 'screenPageViews' }, { name: 'sessions' }, { name: 'activeUsers' }] });
    const _mv = _pv.rows && _pv.rows[0] ? _pv.rows[0].metricValues : null;
    await postToAppsScript({ action: 'record_weekly_pv', rows: [{ period: `${thisStart}~${thisEnd}`, start: thisStart, end: thisEnd, pv: _mv ? +_mv[0].value : 0, sessions: _mv ? +_mv[1].value : 0, users: _mv ? +_mv[2].value : 0 }] }, APPS_SCRIPT_URL).catch(() => {});
    console.log('[주간 PV 적재]', `${thisStart}~${thisEnd}`, _mv ? _mv[0].value : 0);
  } catch (e) { console.error('[주간 PV]', e.message); }

  const crm = await fetchCrmStatus(); // 운영 중 CRM — 죽은/중복 액션 차단 + Claude에 주입
  const analysis = await getClaudeAnalysis('weekly', { meta: metaThis, cafe24: cafe24This, cafe24Products, clarity, ga4, reviews, repurchase, crm, pvWoW });

  const chMap = { 'Paid Social':'유료SNS(메타·인스타)', 'Paid Search':'유료검색(구글)', 'Organic Social':'자연SNS', 'Organic Search':'자연검색', 'Organic Video':'유튜브', 'Organic Shopping':'네이버쇼핑', 'Direct':'직접유입', 'Referral':'추천유입', 'Paid Other':'기타광고', 'Unassigned':'미분류' };
  // ★전주≈0이면 %가 ∞로 폭발(Cross-network ↑82567% 등) → 급변/신규로 표기. 구글은 검색+PMax(Cross-network) 합산(분리하면 예산이동을 폭락으로 오해).
  const chans = ga4?.channels || {};
  const cSess = k => chans[k]?.cur?.sessions || 0, pSess = k => chans[k]?.prev?.sessions || 0;
  const wowSafe = (c, p) => {
    if (!p || p < 10) return c > 30 ? ' 🆕(전주≈0)' : '';
    const d = Math.round((c - p) / p * 100);
    return Math.abs(d) > 300 ? ` (${d > 0 ? '↑' : '↓'}급변·전주 ${p})` : diff(c, p);
  };
  const merged = [
    ['유료검색+PMax(구글)', cSess('Paid Search') + cSess('Cross-network'), pSess('Paid Search') + pSess('Cross-network')],
    ['유료SNS(메타·인스타)', cSess('Paid Social'), pSess('Paid Social')],
  ];
  // ★'Unassigned'(미분류)는 GA4 집계지연 노이즈라 제외 — 매주 뜨는데 판단 불가 (2026-07-20 가독성 개선)
  Object.entries(chans).filter(([k]) => !['Paid Search', 'Cross-network', 'Paid Social', 'Unassigned'].includes(k))
    .sort((a, b) => b[1].cur.sessions - a[1].cur.sessions).slice(0, 3)
    .forEach(([k, v]) => merged.push([chMap[k] || k, v.cur.sessions, v.prev.sessions]));
  const chLines = merged.filter(m => m[1] > 0).map(([name, c, p]) => `${name}: ${c}명${wowSafe(c, p)}`).join('\n');
  const searchSplit = searchSplitLine;   // 위(시트 저장 전)에서 계산됨

  // 🍳 카마솥 칸 (12/7 T540 은우 OK) — 위 유입 경로·전환율은 이태리만, 카마솥은 여기서 따로
  const kmW = ga4?.km;
  const kmLines = [];
  if (kmThis) kmLines.push(`매출 ${formatMoney(kmThis.revenue)}${kmLast ? diff(kmThis.revenue, kmLast.revenue) : ''} · 주문 ${kmThis.count}건${kmLast ? ` (전주 ${kmLast.count}건)` : ''}`);
  if (kmW?.cur) {
    kmLines.push(`방문 ${kmW.cur.sessions.toLocaleString()}명${wowSafe(kmW.cur.sessions, kmW.prev?.sessions)} · GA4 구매 ${kmW.cur.purchases}건`);
    const kmTop = kmW.cur.channels.filter(c => c.name !== 'Unassigned' && c.sessions > 0).slice(0, 3).map(c => `${chMap[c.name] || c.name} ${c.sessions}`).join(' · ');
    if (kmTop) kmLines.push(`어디서: ${kmTop}`);
  }
  const kmBlock = kmLines.length ? `\n🍳 <b>카마솥</b> (전주대비)\n${kmLines.join('\n')}\n` : '';

  // 사이트 전환율 = cafe24 주문 ÷ GA4 총세션 (양끝 정확). Clarity funnel은 페이지 방문 수(순차 아님)라 비율 오해 → 카운트만 + 진짜 전환율 별도.
  const ga4TotalSess = Object.values(ga4?.channels || {}).reduce((a, v) => a + (v.cur?.sessions || 0), 0);
  const siteCvr = ga4TotalSess > 0 ? (cafe24This.count / ga4TotalSess * 100).toFixed(1) + '%' : '-';
  const f = clarity?.funnel;
  const funnelLine = `<b>전환율 ${siteCvr}</b> (cafe24 주문 ${cafe24This.count} ÷ GA4 세션 ${ga4TotalSess.toLocaleString()})`
    + (f ? `\n방문 흐름(순차 아님): 랜딩 ${f.landing} · 상품상세 ${f.product} · 장바구니 ${f.cart} · 구매버튼 ${f.checkout}` : '');

  const ut = ga4?.userType?.cur;
  const utPrev = ga4?.userType?.prev;
  const userTypeLine = ut
    ? `신규: ${ut.new.sessions.toLocaleString()}명 | 구매전환 ${pct(ut.new.conv, ut.new.sessions)}${diff(ut.new.conv/Math.max(ut.new.sessions,1)*100, utPrev?.new?.conv/Math.max(utPrev?.new?.sessions||1,1)*100)}
재방문: ${ut.ret.sessions.toLocaleString()}명 | 구매전환 ${pct(ut.ret.conv, ut.ret.sessions)}${diff(ut.ret.conv/Math.max(ut.ret.sessions,1)*100, utPrev?.ret?.conv/Math.max(utPrev?.ret?.sessions||1,1)*100)}`
    : '-';

  // ★URL 슬러그(/surl/P/88 등)는 사람이 못 읽음 → 상품명·페이지명으로 변환 (2026-07-20 가독성 개선)
  const humanPage = (p) => {
    const s = String(p || '').trim();
    if (!s || s === '/') return '홈';
    const m = s.match(/\/surl\/[Pp]\/(\d+)/) || s.match(/product_no=(\d+)/);
    if (m) return PRODUCT_NAME[m[1]] || `상품 #${m[1]}`;
    if (/\/product\/list/i.test(s)) return '카테고리(상품목록)';
    if (/\/product\/detail/i.test(s)) return '상품상세(기타)';
    if (/board|article/i.test(s)) return '게시판·레시피';
    if (/member|login/i.test(s)) return '로그인·회원';
    if (/order|basket|cart/i.test(s)) return '장바구니·주문';
    if (/shopinfo|magazine|promotion/i.test(s)) return '매거진·이벤트';
    return s.length > 18 ? s.slice(0, 18) + '…' : s;
  };
  const landingLines = (ga4?.landings||[])
    .filter(l => !/not set/i.test(l.page || ''))   // (not set)=GA4 집계중이라 제외
    .slice(0, 4)
    .map(l => `${humanPage(l.page)}: ${l.sessions}명 (구매전환 ${l.cvr})`).join('\n');

  // 상품별 페이지 성과 (top 5) — ★구매수는 GA4 대신 cafe24 실판매(GA4는 외부결제 미귀속으로 0 나옴). CVR=실판매÷GA4세션.
  // ★상품별 실판매 = cafe24 byProduct(진실). GA4 상품페이지 세션은 surl 유입으로 과소집계라 CVR 무의미 → 실판매·매출만.
  const cpById = (cafe24Products && cafe24Products.byProduct) || {};
  const productLines = Object.values(cpById).sort((a, b) => b.amount - a.amount).slice(0, 5).map(p => {
    const nm = PRODUCT_NAME[String(p.productNo)] || p.name || `#${p.productNo}`;
    return `${nm}(#${p.productNo}): 실판매 ${p.count}건 · ${formatMoney(p.amount)}`;
  }).join('\n');
  // 🛒 광고 랜딩 상품별 실판매 (2026-10-19 은우 「상품을 제대로 인식 못 한다」) — ★GA4 랜딩은 surl 유입이라 광고 상품이 안 잡힘(10/12~18 상위 12에 83·128·136 전부 없음).
  //   cafe24 실판매(진실)를 광고 전용 번호만 골라 보여 준다. 이름표 없는 번호는 「이름표 없음」으로 띄워 바로 눈에 띄게(136 사고 재발 방지).
  //   광고 랜딩 판별: 이름표에 「광고」가 있거나, 본상품(27)과 같은 이름의 복제 상품인데 공구·특가 이름표가 아닌 것(=비밀링크 광고 랜딩, 이름표 없으면 ⚠️로 뜸)
  const isAdLanding = p => {
    const lbl = String(PRODUCT_NAME[String(p.productNo)] || '');
    if (/광고/.test(lbl)) return true;
    if (lbl) return false;                                   // 공구·특가·콜라보·판매중지 등 이름표가 있는 건 광고가 아님
    return String(p.productNo) !== '27' && /바질페스토 150g/.test(String(p.name || ''));
  };
  const adProducts = Object.values(cpById)
    .filter(p => p.count > 0 && isAdLanding(p))
    .sort((a, b) => b.amount - a.amount);
  const adTop = adProducts[0] || null;
  const adLine = adProducts.length
    ? adProducts.slice(0, 6).map(p => {
        const lbl = PRODUCT_NAME[String(p.productNo)];
        const nm = lbl ? lbl.replace(/ 광고 \(/, ' ').replace(/\)$/, '') : '⚠️이름표 없음';
        return `${nm} #${p.productNo} ${p.count}개·${formatMoney(p.amount)}`;
      }).join('\n')
    : '지난주 광고 랜딩 판매 없음';

  // (결제 누수 추정 제거 2026-06-19 — 에러세션×CVR×AOV 곱셈 추정치라 측정값 아님. 절대규칙. 측정된 스크립트에러%·빠른뒤로%는 👁️Clarity 섹션에 그대로 노출)

  // 💳 쿠폰 전환 (등급쿠폰 사용률 — 직전월 발급분)
  let couponLine = '데이터 없음';
  if (couponConv && couponConv.coupons && couponConv.coupons.length) {
    const issued = couponConv.coupons.reduce((s, c) => s + c.issued, 0);
    const used = couponConv.coupons.reduce((s, c) => s + c.used, 0);
    const rate = issued ? Math.round(used / issued * 100) : 0;
    couponLine = `(${couponConv.month}분·매월재발급) 발급 ${issued} → 사용 ${used} (${rate}%) · 재구매 유도 효과 거의 없음`;
  } else if (couponConv) couponLine = '직전월 등급쿠폰 발급분 없음';

  // 🔁 재구매 골든타임 (마지막구매 경과일)
  let goldenLine = '데이터 없음';
  if (goldenZone) {
    goldenLine = `D+0~20 ${goldenZone.d0_20}명 · <b>D+21~35 ${goldenZone.d21_35}명</b> ⭐ · D+36~60 ${goldenZone.d36_60}명 · 휴면(D91+) ${goldenZone.d91}명
→ 이번주 깨울 타겟(소비주기 막 지남): <b>${goldenZone.d21_35}명</b>`;
  }

  // 📄 헤더 페이지뷰 전주 대비 (레시피=재구매 동선 선행지표)
  let pvLine = '데이터 없음';
  if (pvWoW) {
    const c = pvWoW.cur, p = pvWoW.prev;
    pvLine = `레시피 ${c.레시피}${diff(c.레시피, p.레시피)} · 상품상세 ${c.상품상세}${diff(c.상품상세, p.상품상세)} · 장바구니 ${c.장바구니}${diff(c.장바구니, p.장바구니)} · 메인 ${c.메인}${diff(c.메인, p.메인)}`;
  }

  // 📲 UTM 채널 퍼널 (유입→장바구니→구매). 적용 전엔 데이터 없음
  // ★영문 캠페인코드(danopick-basilpesto 등)는 못 읽음 → 한글 이름으로 (2026-07-20 가독성 개선)
  const CAMP_KR = { danopick: '다노픽', kimhajeong: '김하정', yamihome: '야미홈', seulgi: '슬기언니', choimanbok: '최만복', kongine: '콩이네', kimdubu: '김두부', yuna: '유나레시피', lazyhome: '레이지홈', 'keto-basac': '키토바삭', chacha: '차차식탁', nabrunch: '나브런치', mamabrunch: '마마브런치', kkuldongi: '꿀동이', 'kkuldongi-2': '꿀동이2차', 'magazine-regulars-jul': '단골매거진', 'coffee-for-you': '커피이벤트' };
  const campKr = (k) => {
    const base = String(k || '').replace(/-basilpesto$/, '').replace(/^ig-story-/, '');
    if (CAMP_KR[base]) return CAMP_KR[base];
    const ev = base.match(/^event-(\d{4})-(\d{2})$/);
    if (ev) return `${Number(ev[2])}월이벤트`;
    return base;
  };
  let utmLine = '아직 데이터 없음 — UTM 적용 후 측정 시작';
  if (utmEffect && utmEffect.length) {
    utmLine = utmEffect.map(u => {
      const cvr = u.sessions ? (u.purchases / u.sessions * 100).toFixed(1) : '0';
      const camps = Object.entries(u.camps || {}).sort((a, b) => b[1] - a[1]);
      const detail = camps.length > 1 ? ` [${camps.map(([k, v]) => `${campKr(k)} ${v}`).join('·')}]` : '';
      return `· ${u.ch}: 유입 ${u.sessions} → 구매 ${u.purchases}${u.revenue ? ' · ' + formatMoney(u.revenue) : ''}${detail}`;
    }).join('\n') + '\n※ 구매=자사몰 결제분만(외부 간편결제 미집계·최소치) · 장바구니 단계는 GA4가 인앱/외부결제 못 잡아 제외';
  }

  // 🎯 이번주 할 것 — 레버 종합 (데이터→행동, 측정값 직결). 각 줄 = "지표 → 바꿀 행동".
  // ★노이즈 제거 원칙 (2026-07-27 은우 "늘 있는 거 아냐? 꼭 필요한 것만"):
  //   "상태"(매주 존재하는 사실)는 액션이 아니다. **전주 대비 실제로 변한 것만** 액션으로 올린다.
  //   쿠폰 4%·골든타임 300명·레시피PV ±몇% 는 매주 나오는 상태값 → 임계 넘는 변화가 있을 때만 표출.
  const weeklyActions = [];
  if (couponConv && couponConv.coupons && couponConv.coupons.length) {
    const avgRate = couponConv.coupons.reduce((s, c) => s + c.rate, 0) / couponConv.coupons.length;
    // 쿠폰은 매월 재발급분 고정값이라 매주 반복 = 노이즈. 사실상 죽은 수준(2%↓)일 때만 1회성으로 짚음.
    if (avgRate < 2 && !(crm && crm.runningCoupon)) {
      weeklyActions.push(`💳 등급쿠폰 사용 ${avgRate.toFixed(0)}% — 사실상 미작동. 쿠폰 대신 다른 리텐션 수단 검토`);
    }
  }
  // 골든타임 = OKR 지표라 유지하되, **전주 대비 ±20% 이상 움직일 때만**(그 외엔 아래 본문 숫자로 충분)
  //   전주값 = 주간_레버 시트(save_levers가 매주 적재)에서 조회. 없으면(첫 주) 침묵.
  if (goldenZone && goldenZone.d21_35 > 0 && prevLevers && prevLevers.골든타임) {
    const gz = goldenZone.d21_35, gp = parseInt(prevLevers.골든타임) || 0;
    if (gp > 0) {
      const dPct = Math.round((gz - gp) / gp * 100);
      if (Math.abs(dPct) >= 20) {
        weeklyActions.push(`🔁 골든타임 ${gz}명 (전주 ${gp} ${dPct > 0 ? '↑' : '↓'}${Math.abs(dPct)}%) — 소비주기 막 지난 층이 ${dPct > 0 ? '몰림' : '줄어듦'}. ${crm && crm.runningRemind ? '리마인더 도달·문구 점검' : '레시피 리마인드'}`);
      }
    }
  }
  // 레시피 PV = 매주 ±로 흔들림 → **±25% 이상 급변만**
  if (pvWoW) {
    const rc = pvWoW.cur.레시피, rp = pvWoW.prev.레시피;
    if (rp) {
      const d = Math.round((rc - rp) / rp * 100);
      // ★PV 증감만 말하면 "그래서 뭘 하라고?"가 된다(2026-08-20 은우 지적).
      //   레시피 착지 세션의 담기율을 같이 재서, 낮으면 **무엇을 고칠지**까지 문장에 넣는다.
      let recipeAct = '';
      try {
        const rr = await ga4FetchIt(token, {
          dateRanges: [{ startDate: dateStr(7), endDate: dateStr(1) }],
          dimensions: [{ name: 'landingPagePlusQueryString' }],
          metrics: [{ name: 'sessions' }, { name: 'addToCarts' }], limit: 100,
        });
        let se = 0, ca = 0;
        (rr.rows || []).forEach(x => {
          const p = decodeURIComponent(x.dimensionValues[0].value);
          if (!/board/.test(p) || !/레시피|recipe/i.test(p)) return;
          se += +x.metricValues[0].value; ca += +x.metricValues[1].value;
        });
        if (se >= 30) {
          const rate = ca / se * 100;
          recipeAct = rate < 5
            ? `\n   ↳ 레시피 착지 ${se}세션인데 담기율 ${rate.toFixed(1)}% (사이트 평균의 절반 이하). 원인=레시피 글에 상품 링크가 없음\n   ↳ 할 일: 레시피 글 본문 끝에 "이 레시피에 쓴 바질페스토 →" 상품 링크 한 줄 추가(글당 1분, 게시판 에디터)`
            : `\n   ↳ 레시피 착지 ${se}세션 · 담기율 ${rate.toFixed(1)}% (상품 연결은 살아 있음)`;
        }
      } catch (e) { }
      if (d <= -25) weeklyActions.push(`📖 레시피 조회 ↓${Math.abs(d)}% (${rp}→${rc})` + recipeAct);
      else if (d >= 25) weeklyActions.push(`📖 레시피 조회 ↑${d}% (${rp}→${rc})` + recipeAct);
    }
  }
  // 🎥 Clarity 세션리뷰 = Clarity의 유일한 진짜 인사이트원(수동, 자동화 불가). 주간 상시 루틴으로 액션화 (2026-07-23 은우 "A: 제대로 살린다").
  //    데드/레이지클릭 급증(데드10%↑·레이지2%↑=진짜 막힘)이면 그 수치를 붙여 초점을 줌. 스크립트에러·빠른뒤로 단독은 인앱노이즈라 액션 X.
  {
    const _dead = clarity && clarity.deadClickPct, _rage = clarity && clarity.rageClickPct;
    const _spike = (_dead != null && _dead >= 10) || (_rage != null && _rage >= 2);
    weeklyActions.push(_spike
      ? `🎥 Clarity 마찰 신호↑ (데드 ${(_dead || 0).toFixed(1)}%·레이지 ${(_rage || 0).toFixed(2)}%) — ij-links.pages.dev/watch 최신 5개(1.5배속)로 막힘 1개 찾기 → /메모 클러리티`
      : `🎥 주간 세션리뷰 10분 — ij-links.pages.dev/watch 열어 최신 5개만(1.5배속). 질문 하나: 나가기 직전에 뭘 했나 → /메모 클러리티 MMDD 한 줄. ※지금 지켜보는 페이지=${adTop ? `지난주 실판매 1위 광고 랜딩 ${(PRODUCT_NAME[String(adTop.productNo)] || '이름표 없음').replace(/ 광고 \(/, ' ').replace(/\)$/, '')} #${adTop.productNo} (${adTop.count}개)` : '광고 랜딩(지난주 판매 없음)'}. 링크는 고정, 대상 바뀌면 3창이 목적지만 교체`);
  }
  // 🔔 운영 중 CRM 명시 (봇이 뭘 아는지 투명화 — "이미 하는 것" 위에서 액션)
  const crmRunLine = (crm && crm.running && crm.running.length)
    ? `🔔 <b>운영 중 CRM</b> (봇 인지): ${crm.running.join(' · ')}\n\n` : '';
  const weeklyActionSection = weeklyActions.length ? `📊 <b>저번주 분석 → 🎯 이번주 액션</b>\n${weeklyActions.join('\n')}\n\n` : '';

  // 📈 4주 추세 (2026-08-03 추가) — 주간_레버 시트 누적을 읽어 방향을 보여준다.
  //   단독 숫자만 보면 오르는 중인지 내리는 중인지 모른다. 시트엔 13주가 이미 쌓여 있었다.
  let trendLine = '';
  try {
    const _tk = await getGA4Token();
    const _tu = `https://sheets.googleapis.com/v4/spreadsheets/${DESIGN_SHEET_ID}/values/${encodeURIComponent('주간_레버!A1:H60')}`;
    const _td = await fetchJson(_tu, { 'Authorization': 'Bearer ' + _tk });
    const _rows = (_td.values || []).filter(r => r && r[0]);
    const _hd = _rows[0] || [];
    const _ix = (name) => _hd.findIndex(h => String(h).replace(/\s/g, '').includes(name));
    const last4 = _rows.slice(1).slice(-4);
    if (last4.length >= 3) {
      const pick = (name, fix) => {
        const c = _ix(name); if (c < 0) return null;
        const v = last4.map(r => { const n = parseFloat(String(r[c] || '').replace(/[^\d.]/g, '')); return isNaN(n) ? null : n; });
        if (v.filter(x => x != null).length < 3) return null;
        const txt = v.map(x => x == null ? '-' : (fix != null ? x.toFixed(fix) : Math.round(x))).join(' → ');
        // 화살표 = 직전 주 대비(최근 두 값). 첫값 대비로 하면 484→293→313→476이 ↘로 찍혀
        // '떨어졌다 회복 중'을 '하락'으로 오해하게 된다.
        const vv = v.filter(x => x != null);
        const lst = vv[vv.length - 1], prv = vv[vv.length - 2];
        const arrow = lst > prv ? '↗' : (lst < prv ? '↘' : '→');
        return { txt, arrow };
      };
      const rows = [];
      const a = pick('재구매율', 1); if (a) rows.push(`재구매율 ${a.txt}% ${a.arrow}`);
      const b = pick('게스트', 0);   if (b) rows.push(`게스트 ${b.txt}% ${b.arrow}`);
      const c = pick('레시피PV', 0); if (c) rows.push(`레시피PV ${c.txt} ${c.arrow}`);
      if (rows.length) trendLine = `📈 <b>4주 추세</b>\n${rows.join('\n')}\n\n`;
    }
  } catch (e) { console.error('[4주 추세]', e.message); }

  // 💳 결제수단 (2026-08-03 추가) — cafe24 원장 기준이라 GA4 누락과 무관하게 처음부터 정확.
  //   미주는 채널별 매출(자사몰/네이버/쿠팡)만 보고 "자사몰 안에서 뭘로 결제했나"는 아무도 안 본다.
  //   네이버페이는 외부(주문형=게스트)와 결제창 버튼(회원多)이 섞여 있어 분해해서 본다.
  let payLine = '데이터 없음';
  try {
    const [_dc, _dp] = await Promise.all([
      getCafe24DailyOrders(thisStart, thisEnd),
      getCafe24DailyOrders(dateStr(14), dateStr(8)),
    ]);
    const _pc = (_dc && _dc.payMethods) || null;
    const _pp = (_dp && _dp.payMethods) || null;
    if (_pc) {
      const dd = (a, b) => (b ? ` ${a - b >= 0 ? '↑' : '↓'}${Math.abs(Math.round((a - b) / b * 100))}%` : '');
      const parts = ['네이버페이', '자체결제', '카카오페이', '기타간편']
        .filter(k => _pc[k] > 0)
        .map(k => `${k} ${_pc[k]}건${_pp ? dd(_pc[k], _pp[k]) : ''}`);
      const tot = (_pc.회원 || 0) + (_pc.비회원 || 0);
      const guestPct = tot ? Math.round(_pc.비회원 / tot * 100) : null;
      const gPrev = _pp && (_pp.회원 + _pp.비회원) ? Math.round(_pp.비회원 / (_pp.회원 + _pp.비회원) * 100) : null;
      // 2026-10-19 은우: 회원으로 산 사람·비회원으로 산 사람 수를 바로 보이게 (회원=사람 수, 비회원=주문 건수)
      payLine = parts.join(' · ')
        + (guestPct != null ? `\n👤 회원 구매 ${_pc.회원_사람 != null ? `${_pc.회원_사람}명` : `${_pc.회원}건`}(주문 ${_pc.회원}건) · 비회원 구매 ${_pc.비회원}건 → 비회원 ${guestPct}%${gPrev != null ? ` (전주 ${gPrev}%)` : ''} · 네이버 외부주문 ${_pc.네이버_외부}건` : '');
    }
  } catch (e) { }

  const dramaLine = (drama && drama.hit)
    ? `\n🎬 <b>드라마 협찬</b> 방영시간대 ${drama.slotRatio.toFixed(2)}배 · 브랜드검색 ${drama.brandRatio.toFixed(2)}배 → <b>${drama.verdict}</b> 🎬\n`
    : ''; // 신호 없으면 아예 안 씀 (3주째 "신호 없음"만 나가던 줄)

  const weeklyMsg = `📈 <b>이태리정미소 지난주 CX 리포트</b>
📅 ${display}
━━━━━━━━━━━━━━━━━
${weeklyActionSection}🔁 <b>리텐션</b> (회원·90일)
${repurchase
  ? `재구매율 ${repurchase.repurchaseRate.toFixed(1)}% (${repurchase.repeatMembers}/${repurchase.distinctMembers}명)${repurchase.avgDaysToRepeat != null ? ` · 평균 ${repurchase.avgDaysToRepeat}일` : ''}
⭐ 깨울 타겟(D+21~35) <b>${goldenZone?.d21_35 ?? '-'}명</b> · 휴면 ${goldenZone?.d91 ?? '-'}명`
  : '데이터 없음'}

${trendLine}💳 <b>결제수단</b> (cafe24 원장)
${payLine}

🛒 <b>광고 랜딩 상품별 실판매</b> (cafe24 원장 · GA4엔 안 잡힘)
${adLine}

📊 <b>유입 경로</b> (이태리만 · 전주대비)
${chLines}${searchSplit}
${userTypeLine}
${kmBlock}${dramaLine}
<i>※ 매출·광고 ROAS·퍼널·상품별·리뷰는 송마망봇 월요일 보고 (중복 제거)</i>`;

  const claudeMsg = analysis ? `🤖 <b>이번 주 판단</b>\n${analysis}` : '';

  console.log('\n======= 텔레그램 전문 (주간) =======');
  console.log(weeklyMsg.replace(/<[^>]+>/g, ''));
  if (claudeMsg) { console.log('\n--- Claude 분석 ---'); console.log(claudeMsg.replace(/<[^>]+>/g, '')); }
  console.log('=====================================\n');

  // 📋 분석→액션을 개입기록(🛠)에 "후보"로 자동 적재 + Before 스냅샷 — 데이터→내 할일 루프 (은우가 착수/완료로)
  try {
    // 🗄️ 회의(월 10시) 전 백업: 완료 성과 ✅아카이브 복사 + 📊월간 협상요약 생성 (비파괴 — 삭제는 회의 후 /정리)
    await postToAppsScript({ action: 'archive_cx' }, APPS_SCRIPT_URL).catch(() => {});
    const ms = await postToAppsScript({ action: 'build_monthly_summary' }, APPS_SCRIPT_URL).catch(() => null);
    console.log('[월간 성과요약]', ms && ms.ok ? `완료${ms.done}·진행${ms.wip}` : '실패');
    const utc = ga4?.userType?.cur;
    const beforeSnap = `전환율 ${siteCvr} · 재구매 ${repurchase?.repurchaseRate?.toFixed(1) || '-'}% · 재방문CVR ${utc ? pct(utc.ret.conv, utc.ret.sessions) : '-'} · 골든 ${goldenZone?.d21_35 || '-'}명`;
    // ★콕핏엔 제목만 (2026-10-01 은우 「🎥 주간 세션리뷰 10분 으로 축소」) — 긴 안내는 개입기록 D(맥락) 칸으로.
    //   제목을 시트에서만 줄이면 다음 주 긴 문장이 「다른 내용」으로 읽혀 후보가 하나 더 쌓인다(중복방지가 개입내용 글자로 비교).
    const candRows = (weeklyActions || []).map(a => {
      const t = a.replace(/<[^>]+>/g, '');
      const m = t.match(/^(🎥 주간 세션리뷰 10분)\s*—\s*([\s\S]*)$/);
      return m ? { date: display, area: 'CX주간', action: m[1], context: m[2], before: beforeSnap }
               : { date: display, area: 'CX주간', action: t, context: '', before: beforeSnap };
    });
    if (candRows.length) {
      const cr = await postToAppsScript({ action: 'append_cx_candidates', rows: candRows }, APPS_SCRIPT_URL).catch(() => null);
      console.log('[CX 후보 적재]', cr && cr.ok ? `+${cr.added}` : '실패');
    }
    // 📈 개입_추적 주별 적재 (2026-08-03) — 개입 효과를 한 주 Before/After가 아니라 추세로 보기 위해.
    //   바페 상단에서 실제로 속았다: 11.1→17.5%를 "개선"으로 읽었으나 8주로 보니 원래 14~17%대였다.
    //   지표는 GA4 view_item/add_to_cart(페이지 기준)와 cafe24 실판매. 시트 쓰기는 GAS 경유.
    try {
      const _tk = await getGA4Token();
      // ★크리테오 무료광고를 뺀다 (2026-09-24) — 9/9부터 상품조회의 52~64% 가 크리테오였고 그 사람들은 거의 안 담는다.
      //   그래서 담기율이 8~9.7% → 2.8~4.1% 로 「반토막」처럼 적혔다. 빼고 재면 7.2~8.6% — 조금 내려온 정도다.
      //   (드라마 지표의 크리테오 제외는 9/23 은우 「의미 없」으로 되돌렸지만, 담기율은 결제율 판단의 핵심이라 다르다)
      const _ga = await ga4FetchIt(_tk, {
        dateRanges: [{ startDate: thisStart, endDate: thisEnd }],
        dimensions: [{ name: 'pagePathPlusQueryString' }, { name: 'eventName' }], metrics: [{ name: 'eventCount' }],
        dimensionFilter: { andGroup: { expressions: [
          { filter: { fieldName: 'eventName', inListFilter: { values: ['view_item', 'add_to_cart'] } } },
          { notExpression: { filter: { fieldName: 'sessionSource', stringFilter: { matchType: 'CONTAINS', value: 'criteo', caseSensitive: false } } } },
        ] } }, limit: 100000,
      });
      // ★줄 제한 3000 → 100000 (2026-09-24) — 주소(물음표 뒤 광고 꼬리표까지)별로 세서 줄이 폭증한다.
      //   8/31주 5,052줄 중 3,000줄만 받아 41% 가 조용히 버려졌고, 9/14주는 18,291줄 중 84% 가 버려졌다.
      //   즉 크리테오 이전 값부터 부정확했다. 상품번호 칸(itemId)은 비어 있어(담기 이벤트가 items 를 안 보냄) 못 쓴다.
      //   다시는 조용히 잘리지 않게, 잘리면 로그에 남긴다.
      if (_ga.rowCount && (_ga.rows || []).length < _ga.rowCount) {
        console.warn(`[개입추적 담기율] ⚠️GA4 결과가 잘림 — ${_ga.rowCount}줄 중 ${(_ga.rows || []).length}줄만 받음. 담기율이 실제보다 틀릴 수 있다`);
      }
      const _bp = {};
      (_ga.rows || []).forEach(x => {
        const p = x.dimensionValues[0].value, ev = x.dimensionValues[1].value, n = +x.metricValues[0].value;
        const m = p.match(/product_no=(\d+)/) || p.match(/surl\/P\/(\d+)/i);
        if (!m) return;
        _bp[m[1]] = _bp[m[1]] || {}; _bp[m[1]][ev] = (_bp[m[1]][ev] || 0) + n;
      });
      const _label = `${thisStart}~${thisEnd.slice(5)}`;
      const _rows = [];
      // 추적 대상 — 개입이 생기면 여기에 추가
      [['#27 오가닉', '27'], ['#88 광고', '88'], ['#83 광고', '83']].forEach(([lb, no]) => {
        const v = _bp[no] || {}; const vi = v.view_item || 0, ac = v.add_to_cart || 0;
        if (!vi) return;
        _rows.push([_label, thisStart, thisEnd, '담기율', lb, +(ac / vi * 100).toFixed(1), vi, `담기 ${ac}`, '']);
      });
      const _bpq = (cafe24Products && cafe24Products.byProduct) || {};
      const _q = ['27', '88', '83'].reduce((t, n) => t + ((_bpq[n] || {}).count || 0), 0);
      if (_q) _rows.push([_label, thisStart, thisEnd, '실판매', '바페 3종', _q, 7, `일평균 ${(_q / 7).toFixed(1)}`, '']);
      // 비회원 주문 비율 — 알파푸시 무료 한 칸을 「결제 직후 비회원에게 적립금 1% 회원가입 유도」로 교체(2026-09-18 은우).
      //   가입은 결제 뒤에 일어나 그 주문은 그대로 비회원이므로, 효과는 그 사람의 다음 주문부터 = 주별 추세로만 보인다.
      //   Before = 8/21~9/17 58.6%(784/1,337). 가입 수·적립금 원장은 우리 토큰 권한 밖(customers·points 403)이라 이 지표로 대신한다.
      //   ⚠분모는 payMethods(결제완료+미취소) 기준. 소급분 track_weekly.js 와 같은 기준이어야 개입 시점에 가짜 계단이 안 생긴다.
      //   교체 전 8주 실측: 평균 56.0% · 주별 48.4~61.7%(1σ 4.2pt) → 한 주 흔들림으로 판정 금지, 3주 평균으로 본다.
      try {
        const _wo = await getCafe24DailyOrders(thisStart, thisEnd);
        const _pm = _wo && _wo.payMethods;
        const _ot = _pm ? (_pm.회원 + _pm.비회원) : 0;
        if (_ot) _rows.push([_label, thisStart, thisEnd, '비회원비율', '전체 주문', +(_pm.비회원 / _ot * 100).toFixed(1), _ot, `비회원 ${_pm.비회원}건`, '']);
        // 외부 주문형 결제 비율 — 네이버페이 주문형·톡체크아웃은 자사몰 밖에서 결제가 끝나 GA4 퍼널에 아예 안 잡힌다.
        //   2026-09-18 실측 55.9%(749/1,339). 비회원 59%의 본체라, 이 비중이 곧 「우리가 못 보는 결제」의 크기다.
        if (_ot) {
          const _ext = (_pm.네이버_외부 || 0) + (_pm.카카오_외부 || 0);
          _rows.push([_label, thisStart, thisEnd, '외부결제비율', '전체 주문', +(_ext / _ot * 100).toFixed(1), _ot, `외부 ${_ext}건(네이버 ${_pm.네이버_외부}·톡 ${_pm.카카오_외부})`, '']);
        }
      } catch (e) { console.error('[개입 추적] 비회원비율·외부결제', e.message); }
      // 주문서 전환율 — 주문서까지 온 세션 중 몇이 샀나. UIUX·결제율 개선의 마지막 칸.
      //   begin_checkout 은 주문서 도달의 33%만 찍는 고장 이벤트라 쓰지 않고 주문서 page_view 로 잰다(2026-09-18 검증).
      //   분자 GA4 purchase 세션 600 ≈ 원장 결제창 경유 주문 590 → 외부 주문형은 여기 안 잡히는 게 정상이다.
      try {
        const _sessOf = async (f) => { const j = await ga4FetchIt(_tk, { dateRanges: [{ startDate: thisStart, endDate: thisEnd }], dimensions: [{ name: f.d }], metrics: [{ name: 'sessions' }], dimensionFilter: { filter: { fieldName: f.d, stringFilter: { matchType: 'EXACT', value: f.v } } } }); return j.rows && j.rows[0] ? +j.rows[0].metricValues[0].value : 0; };
        const _ofs = await _sessOf({ d: 'pagePath', v: '/order/orderform.html' });
        const _pus = await _sessOf({ d: 'eventName', v: 'purchase' });
        if (_ofs) _rows.push([_label, thisStart, thisEnd, '주문서전환율', '자사몰 결제창', +(_pus / _ofs * 100).toFixed(1), _ofs, `구매 세션 ${_pus}`, '']);
      } catch (e) { console.error('[개입 추적] 주문서전환율', e.message); }
      // 띠배너 클릭률 — 2026-09-18 발행. 상단 띠 전체가 회원가입으로 가는데 표시가 없어 헤더 사람아이콘 클릭과 한 덩어리였다.
      //   `?from=topbar` 로 갈랐다(내부 링크라 UTM 금지 — 세션·유입출처를 덮어써 광고 측정이 망가진다).
      //   분모는 페이지뷰가 아니라 세션: 띠를 X 로 닫아도 페이지뷰는 계속 늘어 클릭률이 낮게 나온다.
      try {
        const _tj = await ga4FetchIt(_tk, {
          dateRanges: [{ startDate: thisStart, endDate: thisEnd }],
          dimensions: [{ name: 'pagePathPlusQueryString' }], metrics: [{ name: 'sessions' }],
          dimensionFilter: { filter: { fieldName: 'pagePathPlusQueryString', stringFilter: { matchType: 'EXACT', value: '/member/join.html?from=topbar' } } },
        });
        const _tb = _tj.rows && _tj.rows[0] ? +_tj.rows[0].metricValues[0].value : 0;
        if (_tb) {
          const _sj = await ga4FetchIt(_tk, { dateRanges: [{ startDate: thisStart, endDate: thisEnd }], dimensions: [{ name: 'date' }], metrics: [{ name: 'sessions' }], limit: 14 });
          const _ts = (_sj.rows || []).reduce((t, x) => t + +x.metricValues[0].value, 0);
          if (_ts) _rows.push([_label, thisStart, thisEnd, '띠배너클릭률', '회원가입 유도', +(_tb / _ts * 100).toFixed(2), _ts, `띠배너 세션 ${_tb}`, '']);
        }
      } catch (e) { console.error('[개입 추적] 띠배너클릭률', e.message); }
      // 신규 가입(구매까지 온 회원) — 같은 개입을 반대 방향에서 본다: 비회원비율은 내려가야, 이건 올라가야 한다.
      //   2026-09-18 실측: 회원으로 산 사람의 80~88%가 그 주 신규 가입자 = 회원 증가는 거의 전부 「처음 사면서 가입」.
      //   교체 전 8주 130·165·150·83·165·120·106·91명(폭이 커서 한 주로 판정 금지, 4주 평균으로 본다).
      try {
        const _nm = await getCafe24NewMembers(thisStart, thisEnd);
        if (_nm && _nm.buyingMembers) _rows.push([_label, thisStart, thisEnd, '신규가입', '구매까지 온 회원', _nm.newMembers, _nm.buyingMembers, `구매 회원 ${_nm.buyingMembers}명 중`, '']);
      } catch (e) { console.error('[개입 추적] 신규가입', e.message); }
      if (_rows.length) {
        const _tr = await postToAppsScript({ action: 'track_weekly', rows: _rows }, APPS_SCRIPT_URL).catch(() => null);
        console.log('[개입 추적]', _tr && _tr.ok ? `+${_tr.added}·갱신${_tr.updated}` : '실패');
      }
    } catch (e) { console.error('[개입 추적]', e.message); }

    // 📍 콕핏(COMPASS E55) 갱신 — 개입기록 라이브 뷰(이번주 액션+진행중+이번달 완료). 후보 적재 후 호출.
    const rr = await postToAppsScript({ action: 'refresh_cockpit' }, APPS_SCRIPT_URL).catch(() => null);
    console.log('[콕핏 갱신]', rr && rr.ok ? `행${rr.row}` : '실패');
  } catch (e) { console.error('[CX 후보/비고 적재]', e.message); }

  // 매주 월요일 송마망 단톡방으로 — 저번주 CX 리포트 + 분석→액션 2개 다 (2026-06-08 DM→단톡방 변경)
  //   12/8 은우 「주간도 같이 빼고」 → 주간도 은우 DM 으로만(내부용) · 다시 단톡 = 시크릿 CX_DAILY_TO_GROUP=1
  const wkHead = DAILY_TO_GROUP ? '' : '🔒 <b>내부용</b> · 단톡엔 안 나감 — 보고 괜찮은 것만 줄인 판으로 단톡에\n\n';
  const weeklyOff = !DAILY_TO_GROUP && CX_DM_OFF;   // 12/22 은우 DM 끔 — 단톡으로 다시 켠 때만 나감
  const r1 = weeklyOff ? (console.log('[CX 주간] 은우 DM 끔(12/22 CX_DM_OFF) → 안 보냄'), { ok: true }) : await sendTelegramChunked(wkHead + weeklyMsg, DAILY_TO_GROUP);
  if (claudeMsg && !weeklyOff) await sendTelegramChunked(claudeMsg, DAILY_TO_GROUP);
  if (r1 && r1.ok) {
    console.log(`주간 발송 완료 ✅ (${DAILY_TO_GROUP ? '단톡방' : '은우 DM'})`);
  } else {
    console.error('발송 실패 ❌:', JSON.stringify(r1));
  }

  // 주간 스냅샷 적재 (Looker Studio 다차원 보고서용) — 지난주(완전한 주) 기준
  try {
    const wk = weekRange(1);
    await saveWeeklySnapshot(wk.start, wk.end, wk.label);
  } catch (e) { console.error('주간 스냅샷 적재 실패:', e.message); }
}

// ── 실행 ───────────────────────────────────────────────
async function main() {
  const tokenOk = await refreshCafe24Token();
  if (!tokenOk && !DRY_RUN) {
    console.error('[FATAL] cafe24 토큰 갱신 실패. 일간 발송 중단 (VPS 점검 필요).');
    await sendTelegram('🚨 <b>cafe24 토큰 만료</b>\nDrive 토큰 읽기 불가 — VPS 갱신 상태 확인 필요. 일간/주간 리포트 발송 중단.').catch(() => {});
    process.exit(1);
  }
  if (!tokenOk && DRY_RUN) console.warn('[DRY_RUN] 토큰 갱신 실패 — 진행 (메시지 미리보기 목적)');
  const mode = process.argv[2] || (isMonday() ? 'weekly' : 'daily');
  console.log(`모드: ${mode}`);
  // ★pooltest — 디자인 풀 자동보충이 진짜 되는지만 확인한다. 보고서·DM·시트 쓰기 전부 안 한다.
  //   왜 필요: 풀이 기준(12) 위에 있으면 한 달 뒤에나 처음 돌아서, 그때까지 되는지 알 수 없다.
  //   Claude 호출 1회 + 도메인 확인만 하고 끝낸다(저장 안 함).
  if (mode === 'pooltest') {
    console.log('POOL_AI_ON =', process.env.POOL_AI_ON === '1' ? '켜짐' : '꺼짐', '· 키', (process.env.CLAUDE_API_KEY || '').length ? '있음' : '없음');
    // ⚠️제외 목록을 빈 채로 부른다(호출 1번으로 가볍게) — 그래서 이미 있는 사이트가 나와도 정상이다.
    //   여기서 보는 건 「두꺼운 카드가 오나」다(2026-09-24 틀 수정 확인용). 길이 문(60/50)도 같이 찍는다.
    const gen = await refillPoolViaClaude('D 홈페이지', 5, [], []);
    console.log('생성 결과', gen.length, '건');
    for (const g of gen.slice(0, 5)) {
      const dom = String(g.src || '').replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0].toLowerCase();
      const ok = await isLiveBrandSite(dom).catch(() => false);
      const pl = String(g.point || '').length, al = String(g.apply || '').length;
      const pass = pl >= 60 && al >= 50;
      console.log(`  ${ok ? 'O' : 'X'} ${pass ? '두꺼움' : '얇음  '} 핵심${String(pl).padStart(4)}자 적용${String(al).padStart(4)}자  ${String(g.title).slice(0, 40).padEnd(42)} ${dom}`);
    }
    if (gen[0]) console.log('  예시 핵심:', String(gen[0].point || '').slice(0, 200), '\n  예시 적용:', String(gen[0].apply || '').slice(0, 200));
    console.log('pooltest 끝 — 아무것도 저장하지 않았다');
    return;
  }
  if (mode === 'weekly') {
    await weeklyReport();
    // ★디자인 사례집은 일간 경로에만 있어서 월요일(주간 모드)마다 빠지던 것 — 주간에도 발송 (2026-07-13)
    if (!DRY_RUN) {
      await autoRefillDesignCases().catch(() => {});
      // ★"트리거 완료"만 찍던 줄 — 응답을 안 봐서 12일 끊긴 걸 못 잡았다(2026-09-21). 이제 응답 그대로 남긴다.
      const _dzw = await postToAppsScript({ action: 'send_next_design_case' }, APPS_SCRIPT_URL).catch((e) => ({ ok: false, error: String(e && e.message || e) }));
      console.log('[디자인 사례집] 주간모드 발송 응답:', JSON.stringify(_dzw).slice(0, 400));
    }
    // ★월요일에도 일요일 데이터는 남긴다 (2026-08-17): 위 디자인 사례집과 같은 병의 근본 —
    //   주간 모드가 일간을 통째 대체해 일별 스냅샷·GA4 외부결제 push가 매주 일요일치만 빠졌다.
    //   발송은 전부 끈 채(dailyReport 안의 sendTelegram이 no-op) 데이터 수집·적재만 한 번 더 돈다.
    try {
      SNAPSHOT_ONLY = true; SHORT_ON_SNAPSHOT = true;
      await dailyReport();
      console.log('[snapshot-only] 일요일 스냅샷·GA4 push 적재 완료');
    } catch (e) { console.error('[snapshot-only] 실패:', e.message); }
    finally { SNAPSHOT_ONLY = false; SHORT_ON_SNAPSHOT = false; }
  }
  else if (mode === 'snapshot_only') {
    // 수동 백필용: 발송 없이 어제치 스냅샷·GA4 push만 (워크플로우 dispatch mode=snapshot_only)
    SNAPSHOT_ONLY = true;
    await dailyReport();
    console.log('[snapshot-only] 수동 백필 완료');
  }
  else if (mode === 'ux_draft') await uxDraftFlow();
  else if (mode === 'ux_send') await uxSendFlow();
  else if (mode === 'poolfill') {
    // ★후보 풀만 채운다 (2026-09-30) — 시트 적재·발송·DM 없음. 풀 보충이 고장 났을 때 로컬에서 고친 걸 바로 확인하며 채우는 용.
    //   POOL_AI_ON=1 node report.js poolfill → design_pool.json 저장(커밋은 사람 확인 뒤).
    const token = await getGA4Token();
    const data = await fetchJson(`https://sheets.googleapis.com/v4/spreadsheets/${DESIGN_SHEET_ID}/values/${encodeURIComponent('🎨 디자인_사례!A2:J2000')}`, { 'Authorization': `Bearer ${token}` });
    const rows = (data.values || []).filter(r => r[0]);
    const { loadPool, savePool, poolDepth } = require('./design_pool');
    const pool = loadPool();
    console.log('풀 전:', poolDepth(pool), '· 시트', rows.length, '행 · POOL_AI_ON', POOL_AI_ON ? '켜짐' : '꺼짐');
    const brands = [{ kr: 'A 식품', pre: 'A' }, { kr: 'B 주방기기', pre: 'B' }, { kr: 'D 홈페이지', pre: 'D' }];
    const titles = rows.map(r => String(r[3] || '')), srcs = rows.map(r => String(r[7] || ''));
    // 이미 풀에 들어간 틀린 카드(이태리정미소 = 쌀) 먼저 걷어낸다
    let purged = 0;
    Object.keys(pool).forEach((k) => { const before = (pool[k] || []).length; pool[k] = (pool[k] || []).filter((x) => !wrongBrandCard(x)); purged += before - pool[k].length; });
    if (purged) { savePool(pool); console.log('  쌀가게로 쓴 카드 걷어냄:', purged, '장 →', poolDepth(pool)); }
    const only = process.argv[3];   // 예: poolfill B — 한 칸만
    for (const b of brands) {       // 칸마다 저장 — 중간에 끊겨도 채운 칸은 남게
      if (only && b.pre !== only) continue;
      if (await fillPoolViaAI(pool, [b], titles, srcs)) { savePool(pool); console.log('  저장:', b.kr, '→', poolDepth(pool)); }
    }
    console.log('풀 뒤:', poolDepth(pool));
  }
  else if (mode === 'design_refill') {
    // 디자인 사례집만 보충+발송 (미발송 사고 수동 복구용 — 리포트 중복 발송 없음)
    const added = await autoRefillDesignCases();
    await postToAppsScript({ action: 'send_next_design_case' }, APPS_SCRIPT_URL);
    console.log(`[디자인 사례집] 수동 보충 ${added}건 + 발송 트리거 완료`);
  }
  else await dailyReport();
}

// 모듈로 require될 때(personal-metrics 등)는 main 자동실행 금지
if (require.main === module) {
  main()
    .then(() => {
      // ★gramjs(텔레그램 유저클라) update loop가 안 죽어 job이 6h 공회전한 사고(2026-07-12) 방지 — 5초 유예 후 강제 종료
      setTimeout(() => process.exit(0), 5000);
    })
    .catch(e => { console.error('에러:', e.message); process.exit(1); });
}

// personal-metrics 등 외부 스크립트에서 데이터 수집 함수 재사용
module.exports = {
  getMetaAdSignal,
  getActivePromos,
  fetchPromoSchedule, getActivePromoFunnel,
  refreshCafe24Token,
  getCafe24Sales,
  getCafe24SalesByProduct,
  PRODUCT_NAME,
  getCafe24DailyOrders,
  getKamasotDaily, getKamasotRange, loadCafe24FromDrive, KAMASOT_TOKEN_DRIVE_FILE_ID,
  getKamasotGonguSplit, buildCxShortReport,
  getCafe24Reviews,
  getRepurchaseStats,
  getCafe24CustomerSegments,
  enrichGuestSegmentsWithCRM,
  fetchCafe24OrdersRange,
  fetchRestockRequests,
  fetchNegativeVOC,
  fetchSongmamansContext,
  getMetaStats,
  getMetaByCampaign,
  auditMetaAdUrls,
  getGA4Weekly,
  getGA4Daily,
  getGA4Slices,
  getClarityData,
  getClarityPageStats,
  getKkulDongYiSchedule,
  buildDailySnapshot,
  saveDailySnapshot,
  getDailyBaseline,
  calculateLTVMetrics,
  generateUXInsight,
  uxDraftFlow,
  uxSendFlow,
  fetchRecentUXArticles,
  pushExternalOrdersToGA4,
  getMemos,
  getCXManagerAnalysis,
  getRecentActivities,
  getDailyMessagesFromSheet,
  getSheetsTasks,
  getClaudeAnalysis,
  buildWeeklySnapshot,
  saveWeeklySnapshot,
  recordMonthlyAuto,
  getMissingUtmRows,
  fetchCrmStatus,
  autoRefillDesignCases,
  getDailySignals,
  getSolapiBalance,
  backfillWeeklySnapshots,
  weekRange,
  dateStr,
  formatDate,
  ga4Fetch,
  getGA4Token,
  fetchCouponConversion,
  getRepurchaseGoldenZone,
  getPageViewWoW,
  getCompassMemos,
  getUtmChannelEffect,
};
