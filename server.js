const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
const port = process.env.PORT || 3000;

/* ================= 可配置项（在 Render 的 Environment 里改） =================
   ADMIN_KEY     管理员密码，用于打开 /admin 看谁注册了。不设置时默认 admin888，请务必改掉
   INVITE_CODE   邀请码。设置后，只有知道邀请码的人才能注册，陌生人进不来
   OPEN_REGISTER 设为 false 就彻底关闭注册（只允许已有账号登录）
=========================================================================== */
const ADMIN_KEY = process.env.ADMIN_KEY || 'admin888';
const INVITE_CODE = (process.env.INVITE_CODE || '').trim();
// 邀请码比对：忽略空格与大小写，避免朋友多打一个空格就进不来
const normCode = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
const OPEN_REGISTER = String(process.env.OPEN_REGISTER || 'true').toLowerCase() !== 'false';

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/* ================= 工具 ================= */
function hash(pwd) {
  return crypto.createHash('sha256').update('thai$' + pwd).digest('hex');
}
function nowStr(d) {
  const t = d || new Date();
  const p = n => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;
}
function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
}
function ok(res, extra) { res.json(Object.assign({ code: 0 }, extra || {})); }
function bad(res, msg) { res.json({ code: 1, msg: msg || '操作失败' }); }

/* ================= 数据库 ================= */
const db = new sqlite3.Database('./users.db', err => {
  if (err) console.error('数据库连接失败：', err.message);
  else console.log('数据库已连接');
});

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    progress TEXT DEFAULT '{}',
    wrongList TEXT DEFAULT '[]',
    created_at TEXT,
    last_active TEXT,
    ip TEXT
  )`);
  // 老库自动补列（已存在会报错，忽略即可）
  ['created_at', 'last_active', 'ip'].forEach(col => {
    db.run(`ALTER TABLE users ADD COLUMN ${col} TEXT`, () => { });
  });
});

/* ================= 注册 ================= */
app.post('/register', (req, res) => {
  const { username, password, code } = req.body || {};
  if (!OPEN_REGISTER) return bad(res, '暂时关闭注册，请联系管理员');
  const u = String(username || '').trim();
  const p = String(password || '').trim();
  if (!u || !p) return bad(res, '账号和密码不能为空');
  if (u.length < 2 || u.length > 20) return bad(res, '账号需 2–20 个字符');
  if (p.length < 6) return bad(res, '密码至少 6 位');
  if (INVITE_CODE && normCode(code) !== normCode(INVITE_CODE)) return bad(res, '邀请码错误');

  db.get(`SELECT id FROM users WHERE username = ?`, [u], (err, row) => {
    if (row) return bad(res, '账号已存在');
    const t = nowStr();
    db.run(
      `INSERT INTO users (username,password,created_at,last_active,ip) VALUES (?,?,?,?,?)`,
      [u, hash(p), t, t, clientIp(req)],
      err2 => {
        if (err2) return bad(res, '注册失败');
        ok(res, { msg: '注册成功', username: u });
      }
    );
  });
});

/* ================= 登录 ================= */
app.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  const u = String(username || '').trim();
  const p = String(password || '').trim();
  db.get(`SELECT * FROM users WHERE username = ?`, [u], (err, row) => {
    if (!row) return bad(res, '账号密码错误');
    // 兼容老数据：以前是明文，现在存哈希
    if (row.password !== p && row.password !== hash(p)) return bad(res, '账号密码错误');
    db.run(`UPDATE users SET last_active=?, ip=? WHERE id=?`, [nowStr(), clientIp(req), row.id]);
    ok(res, {
      data: {
        username: row.username,
        progress: row.progress,
        wrongList: row.wrongList
      }
    });
  });
});

/* ================= 保存进度 ================= */
app.post('/saveProgress', (req, res) => {
  const { username, progress, wrongList } = req.body || {};
  if (!username) return bad(res, '未登录');
  db.run(
    `UPDATE users SET progress=?, wrongList=?, last_active=? WHERE username=?`,
    [progress || '{}', wrongList || '[]', nowStr(), username],
    err => (err ? bad(res, '保存失败') : ok(res))
  );
});

/* ================= 管理后台接口 ================= */
app.post('/admin/api', (req, res) => {
  const { key, action, username } = req.body || {};
  if (String(key || '') !== ADMIN_KEY) return bad(res, '管理员密码错误');

  if (action === 'delete') {
    if (!username) return bad(res, '缺少账号');
    return db.run(`DELETE FROM users WHERE username = ?`, [username], err => {
      if (err) return bad(res, '删除失败');
      ok(res, { msg: '已删除 ' + username });
    });
  }

  // 默认：列出全部用户
  db.all(`SELECT username,created_at,last_active,ip,progress,wrongList FROM users ORDER BY id DESC`, (err, rows) => {
    if (err) return bad(res, '读取失败');
    const today = nowStr().slice(0, 10);
    let todayNew = 0;
    const users = (rows || []).map(r => {
      let p = {};
      let w = [];
      try { p = JSON.parse(r.progress || '{}'); } catch (e) { }
      try { w = JSON.parse(r.wrongList || '[]'); } catch (e) { }
      const created = r.created_at || '';
      if (created.slice(0, 10) === today) todayNew++;
      return {
        username: r.username,
        created_at: created || '（早期账号）',
        last_active: r.last_active || '—',
        ip: r.ip || '—',
        done: p.done ? Object.keys(p.done).length : 0,
        fav: p.fav ? Object.keys(p.fav).length : 0,
        bad: Array.isArray(w) ? w.length : (Array.isArray(p.bad) ? p.bad.length : 0)
      };
    });
    ok(res, {
      data: {
        users,
        total: users.length,
        todayNew,
        inviteOn: !!INVITE_CODE,
        registerOpen: OPEN_REGISTER
      }
    });
  });
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/admin.html'));
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/index.html'));
});

app.listen(port, () => {
  console.log(`服务启动，端口：${port}`);
  console.log(`注册：${OPEN_REGISTER ? (INVITE_CODE ? '需邀请码' : '开放') : '已关闭'}`);
});
