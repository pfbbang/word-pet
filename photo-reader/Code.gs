/**
 * 말랑 단어 다마고치 — 사진 읽기 서버 (Google Apps Script)
 *
 * API 키는 이 코드에 적지 않습니다. 프로젝트 설정 → 스크립트 속성에 넣어요.
 *   ANTHROPIC_API_KEY : Anthropic API 키 (sk-ant- 로 시작)
 *   APP_PIN           : 앱에서 입력할 가족 비밀번호 (아무 숫자/글자, 예: 2580)
 *   DAILY_LIMIT       : (선택) 하루 최대 사진 수, 기본 40
 *
 * 배포: 배포 → 새 배포 → 유형 "웹 앱" → 실행: 나 / 액세스: 모든 사용자
 */

const MODEL = 'claude-opus-5-5';

const PROMPT = [
  '이 사진은 한국 학생의 영어 교재/단어장 페이지입니다. 인쇄된 표제어(영어 단어나 표현)를 모두 찾아 한국어 뜻, 예문과 함께 뽑아 주세요.',
  '규칙:',
  '- 학생이 손으로 쓴 메모(한글 발음, 낙서 등)는 무시합니다.',
  '- 품사 표시(명, 동, 형 등)와 유의어(유) 표시는 빼고 뜻만 씁니다. 뜻이 여러 개면 쉼표로 이어 씁니다.',
  '- 예문에 빈칸(____)이 있으면 표제어를 알맞은 형태로 넣어 완성된 영어 문장으로 씁니다. 한국어 해석은 넣지 않습니다. 예문이 없으면 빈 문자열.',
  '- 표제어에 "~"가 있으면 빼고 씁니다 (예: "How about ~?" → "How about").',
  '- 사진에 보이는 순서대로. 단어가 없으면 빈 목록.'
].join('\n');

const SCHEMA = {
  type: 'object',
  properties: {
    words: {
      type: 'array',
      items: {
        type: 'object',
        properties: { en: { type: 'string' }, ko: { type: 'string' }, ex: { type: 'string' } },
        required: ['en', 'ko', 'ex'],
        additionalProperties: false
      }
    }
  },
  required: ['words'],
  additionalProperties: false
};

// 속성 이름에 띄어쓰기·소문자·오타가 있어도 찾아냄
function findSettings() {
  const all = PropertiesService.getScriptProperties().getProperties();
  let key = null, pin = null;
  Object.keys(all).forEach(function (name) {
    const n = name.replace(/[\s_-]/g, '').toUpperCase();
    const v = String(all[name]).trim();
    const vn = v.replace(/[\s_-]/g, '').toUpperCase();
    if (!key && (v.indexOf('sk-ant-') === 0 || n === 'ANTHROPICAPIKEY' || n === 'APIKEY')) key = v;
    else if (!key && name.trim().indexOf('sk-ant-') === 0) key = name.trim();   // 이름 칸과 값 칸을 바꿔 넣은 경우
    else if (!pin && n.indexOf('PIN') >= 0) pin = v;
    else if (!pin && vn.indexOf('PIN') >= 0) pin = name.trim();                  // 이름·값을 바꿔 넣은 경우
  });
  // 응답에 키가 새지 않도록 sk-ant- 로 시작하는 이름은 가려서 돌려줌
  const names = Object.keys(all).map(function (nm) { return nm.trim().indexOf('sk-ant-') === 0 ? '(키 모양의 이름)' : nm; });
  return { key: key, pin: pin, names: names };
}

// 편집기에서 이 함수를 골라 ▶실행 하면, 설정 상태가 실행 로그에 나와요 (키 값은 보여주지 않아요)
function checkSetup() {
  const s = findSettings();
  console.log('저장된 속성 이름: ' + (s.names.length ? s.names.join(', ') : '(없음)'));
  console.log('API 키: ' + (s.key ? (s.key.indexOf('sk-ant-') === 0 ? '찾음 (sk-ant-…)' : '찾았지만 sk-ant- 로 시작하지 않아요') : '못 찾음'));
  console.log('가족 비밀번호(APP_PIN): ' + (s.pin ? '찾음' : '못 찾음'));
}

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    const props = PropertiesService.getScriptProperties();
    const s = findSettings();
    const key = s.key, pin = s.pin;
    if (!key || !pin) {
      const miss = [!key ? 'API 키(ANTHROPIC_API_KEY)' : null, !pin ? '가족 비밀번호(APP_PIN)' : null].filter(Boolean).join(', ');
      return out({ error: 'setup', message: '서버에서 ' + miss + ' 을(를) 못 찾았어요. 지금 저장된 속성: ' + (s.names.join(', ') || '없음') });
    }
    if (String(req.pin || '') !== pin) return out({ error: 'pin', message: '가족 비밀번호가 맞지 않아요.' });
    if (req.ping) return out({ ok: true });

    // ---- 가족 공용 단어장 (구글 시트) ----
    if (req.action === 'list') return out({ sets: listSets_() });
    if (req.action === 'save') { saveSet_(req.set); return out({ ok: true }); }
    if (req.action === 'delete') { deleteSet_(String(req.id || '')); return out({ ok: true }); }

    const image = String(req.image || '');
    const mediaType = /^image\/(jpeg|png|webp|gif)$/.test(req.mediaType) ? req.mediaType : 'image/jpeg';
    if (!image || image.length > 7000000) return out({ error: 'image', message: '사진이 없거나 너무 커요.' });

    // 하루 사용량 제한 (키 보호용)
    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    const today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
    const limit = Number(props.getProperty('DAILY_LIMIT') || 40);
    const used = props.getProperty('USED_' + today);
    const n = Number(used || 0);
    if (n >= limit) { lock.releaseLock(); return out({ error: 'limit', message: '오늘 사진 읽기 횟수를 다 썼어요. 내일 다시 해 주세요.' }); }
    props.setProperty('USED_' + today, String(n + 1));
    lock.releaseLock();

    const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
      method: 'post',
      contentType: 'application/json',
      muteHttpExceptions: true,
      headers: {
        'x-api-key': key,
        'anthropic-version': '2026-10-21',
        'anthropic-beta': 'server-side-fallback-2026-07-01'
      },
      payload: JSON.stringify({
        model: MODEL,
        max_tokens: 8000,
        fallbacks: 'default',
        output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mediaType, data: image } },
            { type: 'text', text: PROMPT }
          ]
        }]
      })
    });

    const code = res.getResponseCode();
    const body = JSON.parse(res.getContentText());
    if (code !== 200) {
      const msg = body && body.error ? body.error.type + ': ' + body.error.message : 'HTTP ' + code;
      return out({ error: 'api', message: 'AI 요청이 실패했어요 (' + msg + ')' });
    }
    if (body.stop_reason === 'refusal') return out({ error: 'refusal', message: '이 사진은 읽을 수 없어요.' });
    if (body.stop_reason === 'max_tokens') return out({ error: 'long', message: '단어가 너무 많아요. 사진을 나눠서 찍어 주세요.' });

    const text = (body.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
    const parsed = JSON.parse(text);
    return out({ words: Array.isArray(parsed.words) ? parsed.words : [] });
  } catch (err) {
    return out({ error: 'server', message: '사진 읽기 서버 오류: ' + err });
  }
}

/* 단어는 내 구글 드라이브의 "말랑 단어 다마고치 - 단어장" 시트에 저장돼요. 시트에서 직접 고쳐도 앱에 반영돼요. */
function sheet_() {
  const p = PropertiesService.getScriptProperties();
  const id = p.getProperty('WORDS_SHEET_ID');
  let ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) {
    ss = SpreadsheetApp.create('말랑 단어 다마고치 - 단어장');
    p.setProperty('WORDS_SHEET_ID', ss.getId());
    const first = ss.getSheets()[0];
    first.setName('words');
    first.getRange(1, 1, 1, 6).setValues([['묶음ID', '묶음 이름', '추가 시각', '영어', '뜻', '예문']]);
    first.setFrozenRows(1);
    first.getRange('A:F').setNumberFormat('@');
  }
  return ss.getSheetByName('words') || ss.getSheets()[0];
}

function listSets_() {
  const sh = sheet_();
  const rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 6).getValues() : [];
  const map = {}, order = [];
  rows.forEach(function (r) {
    const id = String(r[0]).trim();
    if (!id || !String(r[3]).trim() || !String(r[4]).trim()) return;
    if (!map[id]) { map[id] = { id: id, name: String(r[1]) || '단어', at: Number(r[2]) || 0, words: [] }; order.push(id); }
    map[id].words.push({ en: String(r[3]).trim(), ko: String(r[4]).trim(), ex: String(r[5] || '').trim() });
  });
  return order.map(function (id) { return map[id]; });
}

function saveSet_(set) {
  if (!set || !set.id || !Array.isArray(set.words)) throw '저장할 단어 묶음이 이상해요';
  const id = String(set.id).slice(0, 40);
  const rows = set.words.slice(0, 300)
    .filter(function (w) { return w && w.en && w.ko; })
    .map(function (w) { return [id, String(set.name || '단어').slice(0, 60), String(Number(set.at) || Date.now()), String(w.en).slice(0, 120), String(w.ko).slice(0, 200), String(w.ex || '').slice(0, 400)]; });
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    deleteRows_(id);
    if (rows.length) {
      const sh = sheet_();
      const r = sh.getRange(sh.getLastRow() + 1, 1, rows.length, 6);
      r.setNumberFormat('@'); r.setValues(rows);
    }
  } finally { lock.releaseLock(); }
}

function deleteSet_(id) {
  if (!id) return;
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try { deleteRows_(id); } finally { lock.releaseLock(); }
}

function deleteRows_(id) {
  const sh = sheet_();
  const last = sh.getLastRow(); if (last < 2) return;
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = ids.length - 1; i >= 0; i--) if (String(ids[i][0]).trim() === id) sh.deleteRow(i + 2);
}

function doGet() {
  return out({ ok: true, app: 'word-pet photo reader' });
}

function out(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
