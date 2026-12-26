export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // 首页：返回后台/安装引导界面
    if (path === '/' && request.method === 'GET') {
      return new Response(renderHTML(), {
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      });
    }

    // 检查安装状态（无需登录，方便首次安装引导）
    if (path === '/api/setup/status' && request.method === 'GET') {
      const status = await checkSetupStatus(env);
      return jsonResponse(status);
    }

    // 一键安装初始化（无需登录，仅在尚未初始化时允许执行，或已登录后允许重装）
    if (path === '/api/setup/install' && request.method === 'POST') {
      const status = await checkSetupStatus(env);
      if (!status.dbBound) {
        return jsonResponse({ error: '尚未检测到 D1 数据库绑定（变量名需为 DB）。请先在 Cloudflare Worker 控制台绑定 D1 后再点击一键安装。' }, 400);
      }
      if (status.installed) {
        const authed = await verifyAuth(request, env);
        if (!authed) return jsonResponse({ error: '系统已安装，请先登录后再操作' }, 401);
      }
      await runInstall(env.DB);
      return jsonResponse({ ok: true, message: '一键安装完成！默认管理员账号 admin，密钥 123456' });
    }

    // 登录接口
    if (path === '/api/login' && request.method === 'POST') {
      const status = await checkSetupStatus(env);
      if (!status.dbBound || !status.installed) {
        return jsonResponse({ error: '请先完成安装引导' }, 400);
      }
      const body = await request.json().catch(() => ({}));
      const cfg = await getSettings(env.DB);
      const validUser = cfg.admin_user || 'admin';
      const validPass = cfg.admin_pass || '123456';

      if (body.username === validUser && body.password === validPass) {
        const token = await signSession(validUser, cfg.session_secret || 'default-secret');
        return jsonResponse({ ok: true }, 200, {
          'Set-Cookie': `session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=86400`
        });
      }
      return jsonResponse({ error: '管理员账号或密钥错误' }, 401);
    }

    // 退出登录
    if (path === '/api/logout' && request.method === 'POST') {
      return jsonResponse({ ok: true }, 200, {
        'Set-Cookie': 'session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0'
      });
    }

    // 其余后台 API 均需管理员鉴权
    if (path.startsWith('/api/')) {
      const authed = await verifyAuth(request, env);
      if (!authed) return jsonResponse({ error: '未登录或会话已过期' }, 401);

      try {
        if (path === '/api/settings' && request.method === 'GET') {
          const cfg = await getSettings(env.DB);
          return jsonResponse({
            api_base: cfg.api_base || 'https://mail.v.cd/api/open/v1',
            api_token: cfg.api_token || '',
            mailbox_id: cfg.mailbox_id || '',
            from_address: cfg.from_address || '',
            admin_user: cfg.admin_user || 'admin'
          });
        }

        if (path === '/api/settings' && request.method === 'POST') {
          const body = await request.json();
          const allowed = ['api_base', 'api_token', 'mailbox_id', 'from_address', 'admin_user', 'admin_pass'];
          for (const k of allowed) {
            if (body[k] !== undefined && String(body[k]).trim() !== '') {
              await env.DB.prepare(
                'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
              ).bind(k, String(body[k]).trim()).run();
            }
          }
          return jsonResponse({ ok: true });
        }

        if (path === '/api/mailboxes' && request.method === 'GET') {
          const cfg = await getSettings(env.DB);
          const token = cfg.api_token || '';
          const base = (cfg.api_base || 'https://mail.v.cd/api/open/v1').replace(/\/$/, '');
          if (!token) return jsonResponse({ error: '请先填写并保存 API Token' }, 400);

          const res = await fetch(`${base}/me/mailboxes?limit=50`, {
            headers: { 'Authorization': `Bearer ${token}` }
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) return jsonResponse({ error: data.error || `拉取失败 (${res.status})，若 Token 仅含发信权限请直接手动填写 mailboxId` }, res.status);
          return jsonResponse(data);
        }

        if (path === '/api/templates' && request.method === 'GET') {
          const { results } = await env.DB.prepare('SELECT * FROM templates ORDER BY id ASC').all();
          return jsonResponse({ items: results });
        }

        if (path === '/api/templates' && request.method === 'POST') {
          const body = await request.json();
          if (!body.code || !body.name || !body.subject || !body.html_body) {
            return jsonResponse({ error: '类型标识、名称、主题和 HTML 不能为空' }, 400);
          }
          let varsJson = body.variables_json || '[]';
          try {
            const parsed = JSON.parse(varsJson);
            if (!Array.isArray(parsed)) throw new Error();
            varsJson = JSON.stringify(parsed);
          } catch {
            return jsonResponse({ error: '变量配置必须是合法的 JSON 数组' }, 400);
          }

          await env.DB.prepare(`
            INSERT INTO templates (code, name, subject, html_body, variables_json)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(code) DO UPDATE SET
              name = excluded.name,
              subject = excluded.subject,
              html_body = excluded.html_body,
              variables_json = excluded.variables_json
          `).bind(body.code.trim(), body.name.trim(), body.subject, body.html_body, varsJson).run();
          return jsonResponse({ ok: true });
        }

        if (path.startsWith('/api/templates/') && request.method === 'DELETE') {
          const id = path.split('/').pop();
          await env.DB.prepare('DELETE FROM templates WHERE id = ?').bind(id).run();
          return jsonResponse({ ok: true });
        }

        if (path === '/api/tasks' && request.method === 'GET') {
          const { results } = await env.DB.prepare('SELECT * FROM tasks ORDER BY send_date ASC, id DESC LIMIT 200').all();
          return jsonResponse({ items: results });
        }

        if (path === '/api/tasks' && request.method === 'POST') {
          const body = await request.json();
          if (!body.template_code || !body.recipient_email || !body.send_date) {
            return jsonResponse({ error: '模板类型、收件人邮箱、发送日期均为必填' }, 400);
          }
          const varsData = typeof body.variables_data === 'string'
            ? body.variables_data
            : JSON.stringify(body.variables_data || {});
          await env.DB.prepare(
            'INSERT INTO tasks (template_code, recipient_email, send_date, variables_data, status) VALUES (?, ?, ?, ?, ?)'
          ).bind(body.template_code.trim(), body.recipient_email.trim(), body.send_date.trim(), varsData, 'pending').run();
          return jsonResponse({ ok: true });
        }

        if (path.startsWith('/api/tasks/') && request.method === 'DELETE') {
          const id = path.split('/').pop();
          await env.DB.prepare('DELETE FROM tasks WHERE id = ?').bind(id).run();
          return jsonResponse({ ok: true });
        }

        if (path === '/api/test-send' && request.method === 'POST') {
          const body = await request.json();
          const { to, template_code, variables } = body;
          if (!to || !template_code) return jsonResponse({ error: '测试收件人和模板不能为空' }, 400);

          const tpl = await env.DB.prepare('SELECT * FROM templates WHERE code = ?').bind(template_code).first();
          if (!tpl) return jsonResponse({ error: '模板不存在' }, 404);

          const subject = renderTemplate(tpl.subject, variables || {});
          const html = renderTemplate(tpl.html_body, variables || {});
          const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

          const res = await sendViaDNSHE(env, { to: [to], subject, html, text });
          await writeLog(env.DB, 'test_send', `测试发送至 ${to}（${template_code}）: ${res.ok ? '成功' : res.error}`);
          return jsonResponse(res, res.ok ? 200 : 500);
        }

        if (path === '/api/run-cron' && request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const summary = await processScheduledEmails(env, body.date);
          return jsonResponse(summary);
        }

        if (path === '/api/logs' && request.method === 'GET') {
          const { results } = await env.DB.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT 100').all();
          return jsonResponse({ items: results });
        }

        return jsonResponse({ error: 'Not Found' }, 404);
      } catch (err) {
        return jsonResponse({ error: err.message || 'Server Error' }, 500);
      }
    }

    return new Response('Not Found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(processScheduledEmails(env));
  }
};

// ---------------- 安装检测与一键初始化 ----------------

async function checkSetupStatus(env) {
  if (!env || !env.DB) {
    return { dbBound: false, installed: false };
  }
  try {
    const row = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='settings'"
    ).first();
    if (!row) return { dbBound: true, installed: false };

    const initFlag = await env.DB.prepare(
      "SELECT value FROM settings WHERE key = 'installed'"
    ).first();
    return { dbBound: true, installed: initFlag?.value === '1' };
  } catch {
    return { dbBound: false, installed: false };
  }
}

async function runInstall(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `).run();

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      subject TEXT NOT NULL,
      html_body TEXT NOT NULL,
      variables_json TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `).run();

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      template_code TEXT NOT NULL,
      recipient_email TEXT NOT NULL,
      send_date TEXT NOT NULL,
      variables_data TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      last_error TEXT,
      sent_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `).run();

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      detail TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `).run();

  const defaults = [
    ['installed', '1'],
    ['api_base', 'https://mail.v.cd/api/open/v1'],
    ['api_token', ''],
    ['mailbox_id', ''],
    ['from_address', ''],
    ['admin_user', 'admin'],
    ['admin_pass', '123456'],
    ['session_secret', crypto.randomUUID()]
  ];

  for (const [k, v] of defaults) {
    await db.prepare(
      'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
    ).bind(k, v).run();
  }

  await db.prepare(`
    INSERT OR IGNORE INTO templates (code, name, subject, html_body, variables_json) VALUES (
      'new_year',
      '新年祝福',
      '{{name}}，祝你新年快乐！',
      '<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:24px;border:1px solid #eee;border-radius:12px;"><h2 style="color:#d93025;">🎉 新年快乐，{{name}}！</h2><p style="font-size:15px;line-height:1.7;color:#333;">{{wish}}</p><p style="margin-top:24px;font-size:13px;color:#888;">来自 {{sender}}</p></div>',
      '[{"key":"name","label":"姓名","desc":"收件人姓名或称呼"},{"key":"wish","label":"祝福语","desc":"新年祝福正文"},{"key":"sender","label":"署名","desc":"发件人署名"}]'
    )
  `).run();

  await db.prepare(`
    INSERT OR IGNORE INTO templates (code, name, subject, html_body, variables_json) VALUES (
      'birthday',
      '生日祝福',
      '🎂 {{name}}，生日快乐！',
      '<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:24px;border:1px solid #ffe4e6;background:#fff8f8;border-radius:12px;"><h2 style="color:#e11d48;">🎂 生日快乐，{{name}}！</h2><p style="font-size:15px;line-height:1.7;color:#333;">{{wish}}</p><p style="font-size:13px;color:#666;">日期：{{date}}</p><p style="margin-top:24px;font-size:13px;color:#888;">— {{sender}}</p></div>',
      '[{"key":"name","label":"姓名","desc":"寿星姓名"},{"key":"wish","label":"祝福语","desc":"生日祝福内容"},{"key":"date","label":"日期","desc":"生日日期"},{"key":"sender","label":"署名","desc":"发件人署名"}]'
    )
  `).run();

  await writeLog(db, 'install', '一键初始化完成，已创建数据表与默认模板');
}

// ---------------- 定时发信与合并批处理 ----------------

async function processScheduledEmails(env, overrideDate) {
  if (!env || !env.DB) return { ok: false, error: '未绑定 D1 数据库' };
  const targetDate = overrideDate || new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

  const { results: tasks } = await env.DB.prepare(
    "SELECT * FROM tasks WHERE status = 'pending' AND send_date <= ? ORDER BY template_code, id ASC"
  ).bind(targetDate).all();

  if (!tasks || tasks.length === 0) {
    await writeLog(env.DB, 'cron', `日期 ${targetDate} 无待发任务`);
    return { ok: true, date: targetDate, total: 0, sent: 0, failed: 0, requests: 0 };
  }

  const { results: tpls } = await env.DB.prepare('SELECT * FROM templates').all();
  const tplMap = Object.fromEntries(tpls.map(t => [t.code, t]));

  const batches = new Map();
  let failed = 0;

  for (const task of tasks) {
    const tpl = tplMap[task.template_code];
    if (!tpl) {
      await markTask(env.DB, task.id, 'failed', `找不到模板: ${task.template_code}`);
      failed++;
      continue;
    }
    let vars = {};
    try { vars = JSON.parse(task.variables_data || '{}'); } catch {}
    const subject = renderTemplate(tpl.subject, vars);
    const html = renderTemplate(tpl.html_body, vars);
    const key = `${subject}\n---\n${html}`;

    if (!batches.has(key)) {
      batches.set(key, { subject, html, items: [] });
    }
    batches.get(key).items.push(task);
  }

  let sent = 0;
  let requests = 0;

  for (const batch of batches.values()) {
    for (let i = 0; i < batch.items.length; i += 100) {
      const chunk = batch.items.slice(i, i + 100);
      const recipients = [...new Set(chunk.map(c => c.recipient_email.trim()))];
      const text = batch.html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

      const payload = recipients.length === 1
        ? { to: recipients, subject: batch.subject, html: batch.html, text }
        : { to: [recipients[0]], bcc: recipients.slice(1), subject: batch.subject, html: batch.html, text };

      const res = await sendViaDNSHE(env, payload);
      requests++;

      for (const t of chunk) {
        if (res.ok) {
          await markTask(env.DB, t.id, 'sent', null);
          sent++;
        } else {
          await markTask(env.DB, t.id, 'failed', res.error);
          failed++;
        }
      }
    }
  }

  const msg = `日期 ${targetDate}: 共 ${tasks.length} 条，成功 ${sent}，失败 ${failed}，合并为 ${requests} 次 API 请求`;
  await writeLog(env.DB, 'cron', msg);
  return { ok: true, date: targetDate, total: tasks.length, sent, failed, requests };
}

async function sendViaDNSHE(env, { to, bcc, subject, html, text }) {
  const cfg = await getSettings(env.DB);
  const base = (cfg.api_base || 'https://mail.v.cd/api/open/v1').replace(/\/$/, '');
  const token = cfg.api_token || '';
  const mailboxId = cfg.mailbox_id || '';

  if (!token) return { ok: false, error: '未配置 API Token' };
  if (!mailboxId) return { ok: false, error: '未配置 mailboxId（发件邮箱 ID）' };

  const body = { mailboxId, to, subject, html, text };
  if (bcc && bcc.length > 0) body.bcc = bcc;

  const res = await fetch(`${base}/send`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID()
    },
    body: JSON.stringify(body)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, error: data.error || `HTTP ${res.status}` };
  return { ok: true, data };
}

// ---------------- 工具函数 ----------------

function renderTemplate(str, vars) {
  return String(str || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) =>
    vars[k] !== undefined ? String(vars[k]) : ''
  );
}

async function getSettings(db) {
  const { results } = await db.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries((results || []).map(r => [r.key, r.value]));
}

async function markTask(db, id, status, err) {
  await db.prepare(
    "UPDATE tasks SET status = ?, last_error = ?, sent_at = CASE WHEN ? = 'sent' THEN datetime('now') ELSE sent_at END WHERE id = ?"
  ).bind(status, err || null, status, id).run();
}

async function writeLog(db, action, detail) {
  await db.prepare('INSERT INTO logs (action, detail) VALUES (?, ?)').bind(action, detail).run();
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders }
  });
}

async function signSession(username, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const payload = `${username}.${Date.now()}`;
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  const sigHex = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  return btoa(`${payload}.${sigHex}`);
}

async function verifyAuth(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/session=([^;]+)/);
  if (!match) return false;
  try {
    const raw = atob(match[1]);
    const parts = raw.split('.');
    if (parts.length !== 3) return false;
    const [user, ts, sigHex] = parts;
    const cfg = await getSettings(env.DB);
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', enc.encode(cfg.session_secret || 'default-secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${user}.${ts}`));
    const expected = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
    return sigHex === expected;
  } catch {
    return false;
  }
}

// ---------------- 安装引导 + 管理后台 UI ----------------

function renderHTML() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>自动邮件祝福系统</title>
<style>
  *{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}
  body{margin:0;background:#f4f6f9;color:#1f2937;}
  .container{max-width:1040px;margin:0 auto;padding:20px;}
  .card{background:#fff;border-radius:10px;padding:20px;box-shadow:0 1px 4px rgba(0,0,0,.08);margin-bottom:18px;}
  .hidden{display:none;}
  h2{margin-top:0;font-size:18px;}
  label{display:block;font-size:13px;color:#4b5563;margin:10px 0 4px;}
  input,select,textarea{width:100%;padding:8px 10px;border:1px solid #d1d5db;border-radius:6px;font-size:14px;}
  textarea{font-family:monospace;}
  button{background:#2563eb;color:#fff;border:none;padding:8px 14px;border-radius:6px;cursor:pointer;font-size:14px;}
  button.sec{background:#6b7280;} button.danger{background:#dc2626;} button.ok{background:#16a34a;}
  .tabs{display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap;}
  .tabs button{background:#e5e7eb;color:#1f2937;} .tabs button.active{background:#2563eb;color:#fff;}
  table{width:100%;border-collapse:collapse;font-size:13px;}
  th,td{border-bottom:1px solid #e5e7eb;padding:8px;text-align:left;vertical-align:top;}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;}
  .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
  .badge{display:inline-block;padding:2px 6px;border-radius:4px;font-size:12px;}
  .pending{background:#fef3c7;color:#92400e;} .sent{background:#dcfce7;color:#166534;} .failed{background:#fee2e2;color:#991b1b;}
  .step{padding:12px;border:1px solid #e5e7eb;border-radius:8px;margin-bottom:12px;background:#fafafa;}
</style>
</head>
<body>
<div class="container">
  <!-- 安装引导界面 -->
  <div id="setupView" class="card" style="max-width:640px;margin:40px auto;">
    <h2>🚀 安装引导向导</h2>
    <p style="color:#4b5563;font-size:14px;">先部署 Worker 再绑定数据库与定时任务。请按以下步骤完成初始化（无需手动执行 SQL）：</p>

    <div class="step">
      <strong>第 1 步：绑定 D1 数据库与每天定时任务（Cloudflare 免费版）</strong>
      <p style="font-size:13px;color:#4b5563;margin:6px 0 0;">
        1. 在 Cloudflare 左侧进入 <b>Storage & Databases -> D1</b> 创建一个数据库（如 <code>mailer_db</code>）。<br/>
        2. 打开你的 Worker -> <b>Settings -> Bindings -> Add -> D1 database</b>，变量名填 <code>DB</code>，选择刚创建的数据库并保存。<br/>
        3. 在 Worker 的 <b>Settings -> Triggers -> Cron Triggers</b> 确认已添加每天执行一次的表达式（如 <code>0 1 * * *</code>）。
      </p>
    </div>

    <div class="step">
      <strong>第 2 步：检测环境并一键安装</strong>
      <p id="setupEnvText" style="font-size:13px;margin:6px 0;">正在检测数据库连接状态...</p>
      <div class="row" style="margin-top:10px;">
        <button class="sec" onclick="checkSetup()">重新检测</button>
        <button class="ok" id="installBtn" onclick="doInstall()">一键安装（建表 + 默认模板 + 默认账号）</button>
      </div>
      <p id="setupMsg" style="font-size:13px;margin-top:8px;"></p>
    </div>
  </div>

  <!-- 登录卡片 -->
  <div id="loginView" class="card hidden" style="max-width:380px;margin:80px auto;">
    <h2>管理员登录</h2>
    <label>账号</label><input id="lUser" value="admin" />
    <label>密钥</label><input id="lPass" type="password" placeholder="默认 123456" />
    <div style="margin-top:14px;"><button onclick="login()" style="width:100%">登录后台</button></div>
    <p id="lErr" style="color:#dc2626;font-size:13px;"></p>
  </div>

  <!-- 主界面 -->
  <div id="appView" class="hidden">
    <div class="row" style="justify-content:space-between;margin-bottom:12px;">
      <h2 style="margin:0;">📬 自动发信管理后台</h2>
      <div class="row">
        <button class="ok" onclick="runCron()">立即触发今日发信</button>
        <button class="sec" onclick="logout()">退出</button>
      </div>
    </div>

    <div class="tabs">
      <button class="active" onclick="tab('tasks',this)">数据库任务</button>
      <button onclick="tab('templates',this)">模板与类型</button>
      <button onclick="tab('settings',this)">邮箱配置</button>
      <button onclick="tab('test',this)">测试发件</button>
      <button onclick="tab('logs',this)">发信日志</button>
    </div>

    <div id="tab-tasks" class="card">
      <h2>添加定时发信任务</h2>
      <div class="grid">
        <div><label>选择类型（模板）</label><select id="tCode" onchange="renderTaskVarInputs()"></select></div>
        <div><label>发送日期</label><input id="tDate" type="date" /></div>
      </div>
      <label>收件人邮箱</label><input id="tEmail" placeholder="friend@example.com" />
      <div id="tVarsBox"></div>
      <div style="margin-top:12px;"><button onclick="addTask()">添加到数据库</button></div>

      <h2 style="margin-top:24px;">已录入任务</h2>
      <table>
        <thead><tr><th>ID</th><th>类型</th><th>收件人</th><th>日期</th><th>状态</th><th>操作</th></tr></thead>
        <tbody id="taskRows"></tbody>
      </table>
    </div>

    <div id="tab-templates" class="card hidden">
      <h2>新增 / 编辑模板类型</h2>
      <div class="grid">
        <div><label>类型标识（英文，如 new_year）</label><input id="tplCode" /></div>
        <div><label>类型名称（如 新年祝福）</label><input id="tplName" /></div>
      </div>
      <label>邮件主题（支持 {{变量名}}）</label><input id="tplSubject" />
      <label>HTML 模板（支持 {{变量名}}）</label><textarea id="tplHtml" rows="7"></textarea>
      <label>变量说明 JSON（数组，每项含 key / label / desc）</label>
      <textarea id="tplVars" rows="4">[{"key":"name","label":"姓名","desc":"收件人姓名"},{"key":"wish","label":"祝福语","desc":"祝福正文"}]</textarea>
      <div style="margin-top:12px;"><button onclick="saveTemplate()">保存模板</button></div>

      <h2 style="margin-top:24px;">现有模板</h2>
      <table>
        <thead><tr><th>标识</th><th>名称</th><th>主题</th><th>操作</th></tr></thead>
        <tbody id="tplRows"></tbody>
      </table>
    </div>

    <div id="tab-settings" class="card hidden">
      <h2>发件邮箱与 API 配置</h2>
      <label>API 基址</label><input id="sBase" />
      <label>API Token（Bearer Token）</label><input id="sToken" type="password" placeholder="lq_..." />
      <label>发件邮箱 ID（mailboxId）</label>
      <div class="row">
        <input id="sMbx" style="flex:1;" placeholder="mbx_xxx" />
        <button class="sec" onclick="fetchMailboxes()">自动拉取邮箱</button>
      </div>
      <label>备注发件地址（可选）</label><input id="sFrom" placeholder="hello@example.com" />
      <hr style="margin:18px 0;border:none;border-top:1px solid #e5e7eb;" />
      <div class="grid">
        <div><label>管理员账号</label><input id="sAdminUser" /></div>
        <div><label>修改管理员密钥（留空不改）</label><input id="sAdminPass" type="password" /></div>
      </div>
      <div style="margin-top:12px;"><button onclick="saveSettings()">保存配置</button></div>
    </div>

    <div id="tab-test" class="card hidden">
      <h2>模拟测试发件</h2>
      <div class="grid">
        <div><label>选择模板</label><select id="testCode" onchange="renderTestVarInputs()"></select></div>
        <div><label>测试收件邮箱</label><input id="testTo" placeholder="test@example.com" /></div>
      </div>
      <div id="testVarsBox"></div>
      <div style="margin-top:12px;"><button class="ok" onclick="sendTest()">发送测试邮件</button></div>
      <pre id="testRes" style="background:#f9fafb;padding:10px;border-radius:6px;margin-top:12px;font-size:12px;"></pre>
    </div>

    <div id="tab-logs" class="card hidden">
      <h2>发信日志</h2>
      <table>
        <thead><tr><th>时间</th><th>动作</th><th>详情</th></tr></thead>
        <tbody id="logRows"></tbody>
      </table>
    </div>
  </div>
</div>

<script>
let templates = [];
function hideAllViews(){
  ['setupView','loginView','appView'].forEach(id=>document.getElementById(id).classList.add('hidden'));
}
async function boot(){
  const res = await fetch('/api/setup/status').then(r=>r.json()).catch(()=>({dbBound:false,installed:false}));
  if(!res.dbBound || !res.installed){
    hideAllViews();
    document.getElementById('setupView').classList.remove('hidden');
    renderSetupStatus(res);
    return;
  }
  api('/api/settings').then(()=>showApp()).catch(()=>showLogin());
}
function renderSetupStatus(res){
  setupEnvText.innerHTML = res.dbBound
    ? '✅ 已检测到 D1 数据库绑定（<code>DB</code>）。你可以点击下方按钮一键初始化。'
    : '⚠️ 尚未检测到 D1 数据库绑定（<code>DB</code>）。请先完成第 1 步绑定并重新部署/保存绑定后再点检测。';
}
async function checkSetup(){
  const res = await fetch('/api/setup/status').then(r=>r.json());
  renderSetupStatus(res);
}
async function doInstall(){
  setupMsg.style.color = '#374151';
  setupMsg.textContent = '正在执行一键初始化...';
  const res = await fetch('/api/setup/install',{method:'POST'});
  const data = await res.json().catch(()=>({}));
  if(!res.ok){
    setupMsg.style.color = '#dc2626';
    setupMsg.textContent = data.error || '安装失败';
    return;
  }
  setupMsg.style.color = '#16a34a';
  setupMsg.textContent = data.message + '，即将进入登录页...';
  setTimeout(()=>showLogin(), 1000);
}
async function api(url, opts={}) {
  const res = await fetch(url, { headers:{'Content-Type':'application/json'}, ...opts });
  const data = await res.json().catch(()=>({}));
  if (res.status === 401 && url !== '/api/login') { showLogin(); throw new Error('未登录'); }
  if (!res.ok) throw new Error(data.error || '请求失败');
  return data;
}
function showLogin(){ hideAllViews(); document.getElementById('loginView').classList.remove('hidden'); }
function showApp(){ hideAllViews(); document.getElementById('appView').classList.remove('hidden'); loadAll(); }
async function login(){
  try {
    await api('/api/login', { method:'POST', body:JSON.stringify({ username:lUser.value, password:lPass.value }) });
    showApp();
  } catch(e){ lErr.textContent = e.message; }
}
async function logout(){ await api('/api/logout',{method:'POST'}); showLogin(); }
function tab(name, btn){
  document.querySelectorAll('[id^="tab-"]').forEach(el=>el.classList.add('hidden'));
  document.getElementById('tab-'+name).classList.remove('hidden');
  document.querySelectorAll('.tabs button').forEach(b=>b.classList.remove('active'));
  btn.classList.add('active');
  if(name==='logs') loadLogs();
}
async function loadAll(){
  await loadTemplates(); await loadTasks(); await loadSettings(); await loadLogs();
}
async function loadTemplates(){
  const { items } = await api('/api/templates');
  templates = items;
  const opts = items.map(t=>\`<option value="\${t.code}">\${t.name} (\${t.code})</option>\`).join('');
  tCode.innerHTML = opts; testCode.innerHTML = opts;
  renderTaskVarInputs(); renderTestVarInputs();
  tplRows.innerHTML = items.map(t=>\`<tr><td>\${t.code}</td><td>\${t.name}</td><td>\${t.subject}</td><td>
    <button class="sec" onclick='editTpl(\${JSON.stringify(t)})'>编辑</button>
    <button class="danger" onclick="delTpl(\${t.id})">删除</button></td></tr>\`).join('');
}
function renderVarInputs(selectId, boxId, prefix){
  const code = document.getElementById(selectId).value;
  const tpl = templates.find(t=>t.code===code);
  let vars = [];
  try { vars = JSON.parse(tpl?.variables_json || '[]'); } catch{}
  document.getElementById(boxId).innerHTML = vars.map(v=>
    \`<label>\${v.label} (<code>{{\${v.key}}}</code>) — \${v.desc||''}</label>
     <input id="\${prefix}_\${v.key}" placeholder="填写 \${v.label}" />\`
  ).join('');
}
function renderTaskVarInputs(){ renderVarInputs('tCode','tVarsBox','tv'); }
function renderTestVarInputs(){ renderVarInputs('testCode','testVarsBox','tsv'); }
function collectVars(selectId, prefix){
  const code = document.getElementById(selectId).value;
  const tpl = templates.find(t=>t.code===code);
  let vars = [];
  try { vars = JSON.parse(tpl?.variables_json || '[]'); } catch{}
  const out = {};
  vars.forEach(v=>{ const el=document.getElementById(prefix+'_'+v.key); if(el) out[v.key]=el.value; });
  return out;
}
function editTpl(t){
  tplCode.value=t.code; tplName.value=t.name; tplSubject.value=t.subject;
  tplHtml.value=t.html_body; tplVars.value=t.variables_json;
}
async function saveTemplate(){
  try {
    await api('/api/templates',{method:'POST',body:JSON.stringify({
      code:tplCode.value,name:tplName.value,subject:tplSubject.value,html_body:tplHtml.value,variables_json:tplVars.value
    })});
    alert('模板已保存'); loadTemplates();
  } catch(e){ alert(e.message); }
}
async function delTpl(id){ if(confirm('确定删除该模板？')){ await api('/api/templates/'+id,{method:'DELETE'}); loadTemplates(); } }
async function loadTasks(){
  const { items } = await api('/api/tasks');
  taskRows.innerHTML = items.map(t=>\`<tr>
    <td>\${t.id}</td><td>\${t.template_code}</td><td>\${t.recipient_email}</td><td>\${t.send_date}</td>
    <td><span class="badge \${t.status}">\${t.status}</span>\${t.last_error?'<br><small>'+t.last_error+'</small>':''}</td>
    <td><button class="danger" onclick="delTask(\${t.id})">删除</button></td></tr>\`).join('');
}
async function addTask(){
  try {
    await api('/api/tasks',{method:'POST',body:JSON.stringify({
      template_code:tCode.value, recipient_email:tEmail.value, send_date:tDate.value,
      variables_data:collectVars('tCode','tv')
    })});
    alert('已添加到数据库'); tEmail.value=''; loadTasks();
  } catch(e){ alert(e.message); }
}
async function delTask(id){ if(confirm('删除该任务？')){ await api('/api/tasks/'+id,{method:'DELETE'}); loadTasks(); } }
async function loadSettings(){
  const s = await api('/api/settings');
  sBase.value=s.api_base; sToken.value=s.api_token; sMbx.value=s.mailbox_id; sFrom.value=s.from_address; sAdminUser.value=s.admin_user;
}
async function saveSettings(){
  try {
    await api('/api/settings',{method:'POST',body:JSON.stringify({
      api_base:sBase.value, api_token:sToken.value, mailbox_id:sMbx.value, from_address:sFrom.value,
      admin_user:sAdminUser.value, admin_pass:sAdminPass.value
    })});
    alert('配置已保存'); sAdminPass.value='';
  } catch(e){ alert(e.message); }
}
async function fetchMailboxes(){
  try {
    const res = await api('/api/mailboxes');
    if(res.items && res.items.length){
      sMbx.value = res.items[0].id; sFrom.value = res.items[0].address;
      alert('已拉取: '+res.items.map(i=>i.address+' ('+i.id+')').join(', '));
    } else alert('未找到可用邮箱');
  } catch(e){ alert(e.message); }
}
async function sendTest(){
  try {
    const res = await api('/api/test-send',{method:'POST',body:JSON.stringify({
      to:testTo.value, template_code:testCode.value, variables:collectVars('testCode','tsv')
    })});
    testRes.textContent = JSON.stringify(res,null,2);
  } catch(e){ testRes.textContent = '失败: '+e.message; }
}
async function runCron(){
  if(!confirm('立即执行一次今日待发任务？')) return;
  try {
    const res = await api('/api/run-cron',{method:'POST',body:'{}'});
    alert(\`执行完成：共 \${res.total} 条，成功 \${res.sent}，失败 \${res.failed}，请求 \${res.requests} 次\`);
    loadTasks(); loadLogs();
  } catch(e){ alert(e.message); }
}
async function loadLogs(){
  const { items } = await api('/api/logs');
  logRows.innerHTML = items.map(l=>\`<tr><td>\${l.created_at}</td><td>\${l.action}</td><td>\${l.detail}</td></tr>\`).join('');
}
boot();
</script>
</body>
</html>`;
}