// ✅ 결정판 체크 — 「오늘 정할 것」 판(decide-1125.vercel.app)의 칸마다 「해결 완료」를 누르면 여기 적힌다 (2026-11-26 1창 · 은우 「2개다 하자」)
// 미주·은우가 서로 다른 기기에서 봐도 같은 체크를 본다. 사례집 ★베스트(bestset)와 같은 꼴 · 저장 탭만 따로.
// page=decidelist&board=decide-1125            → { ok, items: { '8': '2026-11-26 14:10', … } }
// page=decideset&board=decide-1125&no=8&v=1|0  → 체크 / 풀기(멱등)
function getDecideTab_() {
  var ss = SpreadsheetApp.openById(PERSONAL_METRICS_SHEET_ID);
  var sh = ss.getSheetByName('✅ 결정판_체크');
  if (!sh) {
    sh = ss.insertSheet('✅ 결정판_체크');
    sh.appendRow(['판', '칸 번호', '누른 시각']);
    sh.setFrozenRows(1);
  }
  return sh;
}
function decideListWeb_(board) {
  board = String(board || '').trim();
  var sh = getDecideTab_(), out = {};
  if (sh.getLastRow() < 2) return out;
  sh.getRange(2, 1, sh.getLastRow() - 1, 3).getDisplayValues().forEach(function (r) {
    if (String(r[0]).trim() === board && String(r[1]).trim()) out[String(r[1]).trim()] = String(r[2]);
  });
  return out;
}
function decideSetWeb_(board, no, on) {
  board = String(board || '').trim(); no = String(no || '').trim();
  if (!board || !/^\d{1,3}$/.test(no)) return { ok: false, err: '판·칸 번호 없음' };
  var lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    var sh = getDecideTab_(), last = sh.getLastRow(), at = -1;
    if (last >= 2) sh.getRange(2, 1, last - 1, 2).getDisplayValues().forEach(function (r, i) {
      if (String(r[0]).trim() === board && String(r[1]).trim() === no) at = i + 2;
    });
    // ' 를 붙여 글자 그대로 저장(시트가 칸 번호를 숫자로, 시각을 날짜로 바꾸지 않게)
    if (on && at < 0) sh.appendRow([board, "'" + no, "'" + Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm')]);
    else if (!on && at > 0) sh.deleteRow(at);
  } finally { lock.releaseLock(); }
  return { ok: true, board: board, no: no, on: !!on, items: decideListWeb_(board) };
}
function decideWeb_(e) {
  var P = (e && e.parameter) || {}, r;
  try {
    if (P.page === 'decidelist') r = { ok: true, items: decideListWeb_(P.board) };
    else r = decideSetWeb_(P.board, P.no, String(P.v || '1') === '1');
  } catch (err) { r = { ok: false, err: String(err).slice(0, 160) }; }
  var js = JSON.stringify(r);
  if (P.callback && /^[\w.]{1,40}$/.test(P.callback)) return ContentService.createTextOutput(P.callback + '(' + js + ')').setMimeType(ContentService.MimeType.JAVASCRIPT);
  return ContentService.createTextOutput(js).setMimeType(ContentService.MimeType.JSON);
}
