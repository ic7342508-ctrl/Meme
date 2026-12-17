// 목련 알리미 서버 (설치할 것 없이 Node.js 기본 기능만 사용)
const http = require('http'), https = require('https'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const FILE = path.join(__dirname, 'data.json');

// 저장소: data.json 파일에 일정과 게시글을 저장
let db = { events: [], posts: [] };
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) {}
const saveDb = () => fs.writeFile(FILE, JSON.stringify(db), () => {});

// 반 목록: 1학년 1~9반, 2·3학년 1~8반
const CLASSES = [];
for (let c = 1; c <= 9; c++) CLASSES.push('1-' + c);
for (let c = 1; c <= 8; c++) { CLASSES.push('2-' + c); CLASSES.push('3-' + c); }

// 반별 반장·선생님 비밀번호: '목련반장' + 학년 + 반  (예: 1학년 1반 → 목련반장11, 2학년 1반 → 목련반장21)
// 앞부분(목련반장)을 바꾸고 싶으면 아래 글자만 고치세요.
const PW_PREFIX = process.env.CLASS_PW_PREFIX || '목련반장';
const pwFor = cls => PW_PREFIX + String(cls).replace('-', '');

// 게시판 주제
const BOARDS = ['학교생활', 'Q&A', '건의사항', '자유'];

// 도배 방지: 1분에 쓰기 20번까지
let hits = {};
setInterval(() => { hits = {}; }, 60000);
const limited = ip => (hits[ip] = (hits[ip] || 0) + 1) > 20;

const clean = (s, n) => String(s || '').trim().slice(0, n);
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
const readBody = (req, cb) => {
  let b = '';
  req.on('data', d => { b += d; if (b.length > 10000) req.destroy(); });
  req.on('end', () => { try { cb(JSON.parse(b || '{}')); } catch (e) { cb(null); } });
};
// 작성자 정보(owner, reporters)는 숨기고, 내 글인지(mine)만 알려줌
const pub = (o, t) => { const { owner, reporters, ...rest } = o; return { ...rest, mine: owner === t }; };

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };


// ----- 급식: 학교 이름으로 NEIS에서 학교 코드를 자동으로 찾아요 -----
const SCHOOL_NAME = '충북여자고등학교';
const NEIS_BASE = process.env.NEIS_BASE || 'https://open.neis.go.kr/hub/';
let school = null;
const mealCache = {};

// 인터넷에서 JSON 가져오기 (Node 버전과 상관없이 동작)
function getJson(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const rq = lib.get(url, { headers: { 'User-Agent': 'magnolia-alimi' } }, r => {
      let body = '';
      r.setEncoding('utf8');
      r.on('data', d => { body += d; });
      r.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error('NEIS 응답을 읽지 못했어요 (' + r.statusCode + ')')); }
      });
    });
    rq.setTimeout(8000, () => rq.destroy(new Error('NEIS 서버가 응답하지 않아요')));
    rq.on('error', reject);
  });
}
async function neis(name, params) {
  const q = new URLSearchParams({ Type: 'json', ...params });
  if (process.env.NEIS_KEY) q.set('KEY', process.env.NEIS_KEY); // 인증키가 있으면 사용(선택)
  const d = await getJson(NEIS_BASE + name + '?' + q);
  if (d[name]) return (d[name][1] && d[name][1].row) || [];
  if (d.RESULT) {
    if (d.RESULT.CODE === 'INFO-200') return [];          // 데이터 없음 (주말·방학 등)
    throw new Error(d.RESULT.CODE + ' ' + d.RESULT.MESSAGE);
  }
  throw new Error('예상하지 못한 NEIS 응답');
}
async function findSchool() {
  if (school) return school;
  for (const name of [SCHOOL_NAME, SCHOOL_NAME.replace('고등학교', '')]) {
    const rows = await neis('schoolInfo', { SCHUL_NM: name });
    const row = rows.find(r => r.SCHUL_NM === SCHOOL_NAME) || rows[0];
    if (row) { school = { office: row.ATPT_OFCDC_SC_CODE, code: row.SD_SCHUL_CODE }; return school; }
  }
  throw new Error('학교를 찾지 못했어요: ' + SCHOOL_NAME);
}
async function getMeal(date) {
  if (mealCache[date]) return mealCache[date];
  const s = await findSchool();
  const rows = await neis('mealServiceDietInfo', { ATPT_OFCDC_SC_CODE: s.office, SD_SCHUL_CODE: s.code, MLSV_YMD: date });
  const meals = rows.map(r => ({
    name: r.MMEAL_SC_NM,
    kcal: r.CAL_INFO,
    // 메뉴를 줄별로 나누고, 알레르기 번호 (1.5.6) 는 지워요
    dishes: String(r.DDISH_NM).split(/<br\s*\/?>/i).map(x => x.replace(/\s*\([\d.\s]+\)/g, '').trim()).filter(Boolean)
  }));
  if (meals.length) mealCache[date] = meals;
  return meals;
}

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const t = u.searchParams.get('t') || '';

  if (p.startsWith('/api/')) {
    // 일정 목록 (우리 반 것만)
    if (req.method === 'GET' && p === '/api/events') {
      const c = u.searchParams.get('cls');
      return send(res, 200, db.events.filter(e => e.cls === c).map(e => pub(e, t)));
    }
    // 게시글 목록 (신고 3번 이상은 숨김)
    if (req.method === 'GET' && p === '/api/posts') {
      return send(res, 200, db.posts.filter(x => x.reporters.length < 3).sort((a, b) => b.id - a.id).slice(0, 100).map(x => ({ ...pub(x, t), comments: (x.comments || []).map(k => pub(k, t)) })));
    }
    // 일정 등록
    if (req.method === 'POST' && p === '/api/events') {
      if (limited(ip)) return send(res, 429, { error: '너무 빨라요. 잠시 후 다시 해주세요.' });
      return readBody(req, b => {
        if (!b || !CLASSES.includes(b.cls) || b.pw !== pwFor(b.cls)) return send(res, 403, { error: '반장 비밀번호가 맞지 않아요.', badpw: true });
        if (!CLASSES.includes(b.cls) || !clean(b.title, 40) || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || ''))
          return send(res, 400, { error: '입력을 확인해 주세요.' });
        db.events.push({ id: Date.now(), cls: b.cls, title: clean(b.title, 40), date: b.date, type: clean(b.type, 10), subject: clean(b.subject, 10), note: clean(b.note, 100) });
        saveDb(); send(res, 200, { ok: true });
      });
    }
    // 게시글 등록 (익명)
    if (req.method === 'POST' && p === '/api/posts') {
      if (limited(ip)) return send(res, 429, { error: '너무 빨라요. 잠시 후 다시 해주세요.' });
      return readBody(req, b => {
        if (!b || !clean(b.text, 300) || clean(b.token, 40).length < 8) return send(res, 400, { error: '내용을 입력해 주세요.' });
        db.posts.push({ id: Date.now(), text: clean(b.text, 300), category: BOARDS.includes(b.category) ? b.category : '자유', owner: clean(b.token, 40), reporters: [] });
        saveDb(); send(res, 200, { ok: true });
      });
    }
    // 댓글 등록 (익명)
    let cm = p.match(/^\/api\/posts\/(\d+)\/comments$/);
    if (req.method === 'POST' && cm) {
      if (limited(ip)) return send(res, 429, { error: '너무 빨라요. 잠시 후 다시 해주세요.' });
      return readBody(req, b => {
        const x = db.posts.find(x => x.id == cm[1]);
        if (!x || !b || !clean(b.text, 200) || clean(b.token, 40).length < 8) return send(res, 400, { error: '내용을 입력해 주세요.' });
        x.comments = x.comments || [];
        if (x.comments.length >= 100) return send(res, 400, { error: '댓글이 너무 많아요.' });
        x.comments.push({ id: Date.now(), text: clean(b.text, 200), owner: clean(b.token, 40) });
        saveDb(); send(res, 200, { ok: true });
      });
    }
    // 댓글 삭제 (내 댓글만)
    cm = p.match(/^\/api\/posts\/(\d+)\/comments\/(\d+)$/);
    if (req.method === 'DELETE' && cm) {
      const x = db.posts.find(x => x.id == cm[1]);
      const i = x && x.comments ? x.comments.findIndex(k => k.id == cm[2] && k.owner === t) : -1;
      if (i < 0) return send(res, 403, { error: '내가 쓴 댓글만 지울 수 있어요.' });
      x.comments.splice(i, 1); saveDb(); return send(res, 200, { ok: true });
    }
    // 신고
    let m = p.match(/^\/api\/posts\/(\d+)\/report$/);
    if (req.method === 'POST' && m) {
      return readBody(req, b => {
        const x = db.posts.find(x => x.id == m[1]), tk = clean(b && b.token, 40);
        if (x && tk && !x.reporters.includes(tk)) { x.reporters.push(tk); saveDb(); }
        send(res, 200, { ok: true });
      });
    }
    // 내가 쓴 일정/글만 삭제
    m = p.match(/^\/api\/(events|posts)\/(\d+)$/);
    if (req.method === 'DELETE' && m) {
      if (m[1] === 'events' && limited(ip)) return send(res, 429, { error: '너무 빨라요. 잠시 후 다시 해주세요.' });
      const arr = db[m[1]], i = arr.findIndex(x => x.id == m[2] && (m[1] === 'events' ? u.searchParams.get('pw') === pwFor(x.cls) : x.owner === t));
      if (i < 0) return send(res, 403, { error: m[1] === 'events' ? '반장 비밀번호가 맞지 않아요.' : '내가 쓴 것만 지울 수 있어요.', badpw: m[1] === 'events' });
      arr.splice(i, 1); saveDb(); return send(res, 200, { ok: true });
    }
    // 급식 (날짜별)
    if (req.method === 'GET' && p === '/api/meal') {
      const date = (u.searchParams.get('date') || '').replace(/-/g, '');
      if (!/^\d{8}$/.test(date)) return send(res, 400, { error: '날짜를 확인해 주세요.' });
      return getMeal(date).then(m => send(res, 200, m)).catch(e => send(res, 500, { error: '급식 정보를 불러오지 못했어요. (' + e.message + ')' }));
    }
    return send(res, 404, { error: 'not found' });
  }

  // 화면 파일(public 폴더) 보여주기
  const f = path.join(PUBLIC, p === '/' ? 'index.html' : p);
  if (!f.startsWith(PUBLIC)) { res.writeHead(404); return res.end(); }
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, '0.0.0.0', () => console.log('서버 시작: ' + PORT));
