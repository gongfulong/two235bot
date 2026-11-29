// two235bot · Author: gongfulong (https://github.com/gongfulong)
// SPDX-License-Identifier: MIT
// Telegram customer-support relay for Cloudflare Workers + D1.
const WELCOME = '您好！欢迎联系客服！\n如有问题，请留言，我们会尽快回复您。';
const schema = [
  `CREATE TABLE IF NOT EXISTS installation (
     scope TEXT PRIMARY KEY, active INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS inbox (
     scope TEXT NOT NULL, id INTEGER NOT NULL, body TEXT, state TEXT NOT NULL DEFAULT 'pending',
     ready INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, lease TEXT,
     PRIMARY KEY(scope,id))`,
  'CREATE INDEX IF NOT EXISTS ready_jobs ON inbox(scope,state,ready,id)',
  `CREATE TABLE IF NOT EXISTS routes (
     scope TEXT NOT NULL, admin_msg INTEGER NOT NULL, customer INTEGER NOT NULL,
     PRIMARY KEY(scope,admin_msg))`,
];

function scope(env) {
  return env.BOT_TOKEN.split(':')[0] + '/' + env.ADMIN_ID;
}

function configured(env) {
  return env.DB && /^[1-9]\d*:[\w-]+$/.test(env.BOT_TOKEN || '') &&
    /^[1-9]\d{0,15}$/.test(env.ADMIN_ID || '') && /^[\w-]{32,256}$/.test(env.WEBHOOK_SECRET || '');
}

function stmt(env, sql, ...args) {
  return env.DB.prepare(sql).bind(...args);
}

class TelegramError extends Error {
  constructor(method, code, delay) {
    super(method + ' (' + code + ')');
    this.code = code;
    this.delay = Number(delay) || 0;
  }
}

async function telegram(env, method, params) {
  const response = await fetch('https://api.telegram.org/bot' + env.BOT_TOKEN + '/' + method, {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(params),
    signal:AbortSignal.timeout(8000),
  });
  const data = await response.json();
  if (!response.ok || !data.ok) {
    throw new TelegramError(method, data.error_code || response.status, data.parameters?.retry_after);
  }
  return data.result;
}

async function deliver(env, msg) {
  const admin = Number(env.ADMIN_ID);
  const sender = msg.chat.id;
  const command = (msg.text || '').trim().split(/\s+/)[0].split('@')[0];
  const say = (chat_id, text) => telegram(env, 'sendMessage', {chat_id, text});
  if (sender === admin) {
    if (command === '/start' || command === '/help') {
      await say(admin, '235 私聊客服已连接。\n引用一条转来的客户消息并回复，即可发给对应客户。\n输入 /status 查看状态。\n\n项目作者：@gongfulong（GitHub）');
    } else if (command === '/status') {
      const [routes, pending, failed] = await Promise.all([
        stmt(env, 'SELECT count(*) AS n FROM routes WHERE scope=? AND customer>0', scope(env)).first(),
        stmt(env, "SELECT count(*) AS n FROM inbox WHERE scope=? AND state='pending'", scope(env)).first(),
        stmt(env, "SELECT count(*) AS n FROM inbox WHERE scope=? AND state='failed'", scope(env)).first(),
      ]);
      await say(admin, ['已转发：' + routes.n, '待处理：' + Math.max(0,pending.n-1), '失败：' + failed.n].join('\n'));
    } else if (!command.startsWith('/')) {
      const reply = msg.reply_to_message;
      const target = reply && await stmt(env, 'SELECT customer FROM routes WHERE scope=? AND admin_msg=? AND customer>0',
        scope(env), reply.message_id).first();
      if (target && target.customer !== admin) {
        await telegram(env, 'copyMessage', {chat_id:target.customer, from_chat_id:admin, message_id:msg.message_id});
      } else {
        await say(admin, '请引用一条已经转来的客户消息，再发送回复。');
      }
    }
    return;
  }
  if (command === '/start') {
    await say(sender, env.WELCOME_TEXT || WELCOME);
    return;
  }
  const display = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || String(sender);
  let sent;
  let copied = false;
  if (msg.has_protected_content) {
    sent = await say(admin, '客户「' + display + '」发送了受保护内容。可以引用此提示回复客户，请对方用文字描述。');
  } else {
    const params = {chat_id:admin, from_chat_id:sender, message_id:msg.message_id};
    try {
      sent = await telegram(env, 'forwardMessage', params);
    } catch (error) {
      if (error.code !== 400) throw error;
      sent = await telegram(env, 'copyMessage', params);
      copied = true;
    }
  }
  return {adminMessage:sent.message_id, customer:sender, copied, display};
}

async function processOne(env, id) {
  const key = scope(env);
  const lease = crypto.randomUUID();
  const job = await stmt(env, `UPDATE inbox SET ready=unixepoch()+120,lease=?,attempts=attempts+1
    WHERE scope=? AND id=? AND state='pending' AND ready<=unixepoch()
    AND EXISTS(SELECT 1 FROM installation WHERE scope=inbox.scope AND active=1) RETURNING body,attempts`,
    lease, key, id).first();
  if (!job) {
    const row = await stmt(env,'SELECT state FROM inbox WHERE scope=? AND id=?',key,id).first();
    return row?.state !== 'pending';
  }
  let route;
  try {
    route = await deliver(env, JSON.parse(job.body));
  } catch (error) {
    const permanent = error.code === 400 || error.code === 403;
    const delay = Math.max(error.delay || 0, Math.min(300, 2 ** Math.min(job.attempts,8)));
    await stmt(env, `UPDATE inbox SET state=?,ready=unixepoch()+?,lease=NULL
      WHERE scope=? AND id=? AND lease=?`, permanent?'failed':'pending', delay, key, id, lease).run();
    if (permanent) {
      await telegram(env, 'sendMessage', {chat_id:Number(env.ADMIN_ID),
        text:'有一条消息未能送达。更新编号 ' + id + '，Telegram 返回 ' + error.code + '。'}).catch(() => {});
    }
    return permanent;
  }
  const writes = [];
  if (route) {
    writes.push(stmt(env, 'INSERT INTO routes(scope,admin_msg,customer) VALUES(?,?,?)',
      key,route.adminMessage,route.customer));
  }
  writes.push(stmt(env, `UPDATE inbox SET state='done',body=NULL,lease=NULL WHERE scope=? AND id=? AND lease=?`,
    key,id,lease));
  await env.DB.batch(writes);
  if (route?.copied) {
    await telegram(env,'sendMessage',{chat_id:Number(env.ADMIN_ID),
      text:'上一条复制的消息来自「' + route.display + '」。请引用消息本身回复。'}).catch(() => {});
  }
  return true;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({
    '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
  })[c]);
}

function icon(name) {
  const paths = {
    chat: '<path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9l-6 3v-3a2 2 0 0 1-2-2V7a3 3 0 0 1 3-3Z"/><path d="M7 10h10m-10 4h6"/>',
    database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>',
    power: '<path d="M12 2v9m-6.2-6a9 9 0 1 0 12.4 0"/>',
    key: '<circle cx="8" cy="9" r="4"/><path d="m11 12 8 8m-2-2 3-3m-6 0 2-2"/>',
    lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
    plane: '<path d="m3 11 18-7-4 17-6-6-4 3v-5Zm4 2L21 4"/>',
    screen: '<rect x="2" y="3" width="20" height="15" rx="3"/><path d="M8 22h8m-4-4v4"/>',
  };
  return '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'+paths[name]+'</svg>';
}

const setupStyle = `
* { box-sizing:border-box }
:root { color-scheme:light; font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; color:#202128; background:#f5f5f7; --surface:#fff; --line:#dedee5; --muted:#61636c; --blue:#005ec4; --field:#f5f5f8 }
body { margin:0; -webkit-font-smoothing:antialiased }
svg { width:20px; height:20px; flex:none }
h1,h2,h3,p { margin:0 }
header { border-bottom:1px solid #dfdfe5; background:#fafafc }
.bar,main { width:min(1040px,calc(100% - 72px)); margin:auto }
.bar { height:57px; display:flex; align-items:center; justify-content:space-between; font-size:15px }
.brand,.private,.identity,.status-pill,.input-wrap,.glyph,.avatar,.tg-head,.notice { display:flex; align-items:center }
.brand { gap:10px; font-weight:680 }
.mark { display:grid; place-items:center; background:#202128; color:white; height:26px; padding:0 8px; border-radius:8px; font:italic 730 16px/1 Arial,sans-serif; letter-spacing:-1px }
.private { gap:6px; font-size:13px; color:var(--muted) }
.private svg { width:14px }
main { padding:30px 0 42px }
.hero { position:relative; isolation:isolate; overflow:hidden; border-radius:25px; padding:27px 36px 28px; min-height:183px; background:linear-gradient(112deg,#f7faff 3%,#e3eafa 55%,#bebfeb); border:1px solid #dedfeb }
.hero:before,.hero:after { pointer-events:none; content:""; position:absolute; z-index:-1; border-radius:50%; transform:rotate(-28deg) }
.hero:before { width:86%; height:260%; left:64%; top:-182%; background:linear-gradient(150deg,#7ca9df 5%,#b0bceb 47%,#e1e4ff 72%,#b7a8dd); box-shadow:0 11px 24px #aeadd36b,0 1px 1px #ffffffb3 }
.hero:after { width:75%; height:170%; left:60%; top:41%; background:linear-gradient(175deg,#fff9fa 0%,#eed5eb 29%,#c9b9ee 58%,#a1b9ed 89%); box-shadow:0 -9px 24px #a9a5ca36 }
.identity { gap:8px; color:#464754; font-size:14px; font-weight:650 }
.identity svg { width:18px }
h1 { margin:8px 0 14px; font-size:clamp(35px,4.3vw,55px); font-weight:720; letter-spacing:-.065em; line-height:1.15; color:#191b23 }
.status-pill { width:max-content; gap:7px; margin:0; padding:4px 11px; color:#505361; font-size:14px; font-weight:650; background:#ffffffdb; border:1px solid #ffffffef; border-radius:22px }
.status-pill i { width:8px; height:8px; border-radius:50%; background:#8b8e98 }
.status-pill[data-state=running] { color:#146137 }
.status-pill[data-state=running] i { background:#1c9953 }
.status-pill[data-state=attention] i,.status-pill[data-state=unknown] i { background:#b67512 }
.layout { display:grid; grid-template-columns:1.29fr 1fr; align-items:start; gap:24px; margin-top:25px }
.layout>*,.form-body { min-width:0 }
.card { border-radius:22px; background:var(--surface); border:1px solid #e1e1e6; box-shadow:0 3px 12px #25274406; overflow:hidden }
.form-body,.preview-body { padding:25px }
h2 { font-size:21px; line-height:1.25; letter-spacing:-.04em; font-weight:700 }
.key-label,legend { font-size:14px; font-weight:640 }
.key-label { display:block; margin:19px 0 6px }
.input-wrap { gap:9px; padding:0 12px; background:var(--field); color:#717480; height:43px; border-radius:10px; border:1px solid var(--line) }
.input-wrap svg { width:16px }
.input-wrap:focus-within,.choice:has(input:focus-visible),button:focus-visible { outline:3px solid #82b7fa; outline-offset:2px }
input[type=password] { min-width:0; width:100%; font:inherit; font-size:15px; color:inherit; background:none; border:0; outline:0 }
fieldset { padding:0; border:0; margin:16px 0; min-width:0 }
legend { margin:0 0 7px; padding:0 }
.choices { border:1px solid var(--line); border-radius:13px; overflow:hidden }
.choice { position:relative; display:grid; grid-template-columns:31px minmax(0,1fr) 18px; gap:12px; align-items:center; padding:10px 13px; cursor:pointer }
.choice + .choice { border-top:1px solid var(--line) }
.choice:hover { background:var(--field) }
.choice:has(input:checked) { background:#f1f6fd }
.choice strong,.choice small { display:block }
.choice strong { font-size:15px; font-weight:650 }
.choice small { font-size:13px; color:var(--muted); margin-top:1px }
.glyph { justify-content:center; width:31px; height:31px; border-radius:9px; color:white }
.glyph svg { width:17px }
.glyph.database { background:linear-gradient(#8992a5,#616b80) }
.glyph.power { background:linear-gradient(#38bb86,#188859) }
.choice input { appearance:none; width:18px; height:18px; margin:0; border:1.5px solid #c6c8d0; border-radius:50% }
.choice input:checked { background:#096acc; border-color:#096acc }
.choice input:checked:after { content:""; display:block; width:7px; height:4px; margin:4px 0 0 4px; transform:rotate(-45deg); border-bottom:2px solid white; border-left:2px solid white }
button { font:inherit; cursor:pointer }
.submit { border:0; color:white; width:100%; padding:11px 14px; background:#0668ce; border-radius:12px; font-size:16px; font-weight:650 }
.submit:hover { background:#005abb }
.preview-body { padding-bottom:20px }
.preview { margin-top:17px; overflow:hidden; border:1px solid var(--line); border-radius:16px; color:#222536 }
.tg-head { padding:14px 16px; background:#f7f8fc; gap:10px }
.avatar { justify-content:center; width:38px; height:38px; background:linear-gradient(145deg,#65b5e9,#3080c0); color:white; border-radius:50% }
.tg-head strong,.tg-head small { display:block }
.tg-head small { font-size:12px; color:#626773 }
.conversation { min-height:213px; padding:20px 15px; display:flex; flex-direction:column; justify-content:center; gap:9px; background:radial-gradient(ellipse at 10% 2%,#cbd8fa,transparent 70%),radial-gradient(ellipse at 96% 96%,#b9e0d8,transparent 70%),#e0e3f2 }
.bubble { align-self:flex-start; max-width:96%; padding:12px 15px; border-radius:15px 15px 15px 4px; background:#ffffffef; box-shadow:0 1px 5px #25233710; overflow-wrap:anywhere }
.bubble p { white-space:pre-wrap; font-size:14px; line-height:1.65; max-height:250px; overflow:auto }
.sample-start { align-self:flex-end; padding:5px 13px; border-radius:12px 12px 4px; background:#e3f8df }
.notice { gap:10px; margin:15px 0 -7px; padding:12px 16px; border-radius:12px; background:#e2f4e8; color:#194d30; font-size:15px }
.notice.bad { color:#8e3026; background:#ffedeb }
@media(max-width:760px) {
  .bar,main { width:min(100% - 32px,560px) }
  .bar { height:52px }
  main { padding:16px 0 32px }
  .hero { padding:24px; border-radius:20px; min-height:158px }
  .layout { grid-template-columns:minmax(0,1fr); gap:16px; margin-top:16px }
  .form-body,.preview-body { padding:20px }
}
`;


const labels = {
  running:'机器人运行中', inactive:'尚未启用', unknown:'状态暂不可用',
  attention:'消息投递待检查', unlinked:'Webhook 未连接', setup:'待配置',
};

// Share Telegram status checks briefly across simultaneous page visits in the same isolate.
const webhookChecks = new WeakMap();

async function inspectInstallation(env, expectedUrl) {
  let active;
  try {
    active = await stmt(env,'SELECT active FROM installation WHERE scope=?',scope(env)).first();
  } catch (error) {
    return /no such table: (?:main\.)?installation/i.test(String(error)) ? 'inactive' : 'unknown';
  }
  if (active?.active !== 1) return 'inactive';
  let cached = webhookChecks.get(env);
  if (!cached || cached.until < Date.now()) {
    cached = {until:Date.now()+20000, result:telegram(env,'getWebhookInfo',{}).catch(() => null)};
    webhookChecks.set(env,cached);
  }
  const info = await cached.result;
  if (!info) return 'unknown';
  if (info.url !== expectedUrl) return 'unlinked';
  if (info.pending_update_count > 0 && info.last_error_date > Date.now()/1000 - 180) return 'attention';
  return 'running';
}

function setupResponse(env, {notice='',status=200,selected='prepare',state='unknown'} = {}) {
  const nonce = crypto.randomUUID();
  const options = [
    ['prepare','database','初始化数据库','首次部署或导入旧记录时使用。'],
    ['activate','power','启用机器人','连接 Telegram，开始接收和转发消息。'],
  ];
  const choices = options.map(([value,glyph,title,hint]) =>
    '<label class="choice"><span class="glyph '+glyph+'">'+icon(glyph)+'</span><span><strong>'+title+'</strong><small>'+hint+
    '</small></span><input required type="radio" name="action" value="'+value+'" '+(selected===value?'checked':'')+'></label>').join('');
  const alert = notice ? '<div role="'+(status>=400?'alert':'status')+'" class="notice '+(status>=400?'bad':'')+'">'+escapeHtml(notice)+'</div>' : '';
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>机器人设置 · 235 客服</title><style nonce="${nonce}">${setupStyle}</style></head><body>
<header><div class="bar"><div class="brand"><span class="mark">235</span>客服工作台</div><span class="private">${icon('lock')}管理员</span></div></header>
<main><section class="hero"><p class="identity">${icon('chat')}235bot</p><h1>机器人设置</h1>
<p class="status-pill" data-state="${state}" aria-label="机器人状态"><i aria-hidden="true"></i>${labels[state]}</p></section>
${alert}<div class="layout"><form class="card form-body" method="post" action="/setup"><h2>机器人管理</h2>
<label class="key-label" for="secret">设置密钥</label><div class="input-wrap">${icon('key')}<input id="secret" name="secret" type="password" autocomplete="off" placeholder="输入 WEBHOOK_SECRET" required></div>
<fieldset><legend>选择操作</legend><div class="choices">${choices}</div></fieldset><button class="submit" type="submit">执行所选操作</button></form>
<section class="card preview-body" aria-label="Telegram 欢迎语预览"><h2>欢迎语预览</h2>
<div class="preview"><div class="tg-head"><span class="avatar">${icon('plane')}</span><div><strong>235bot</strong><small>机器人</small></div></div>
<div class="conversation">
<div class="sample-start">/start</div><div class="bubble welcome-view"><p>${escapeHtml(env.WELCOME_TEXT || WELCOME)}</p></div></div></div></section></div><footer><small>two235bot · 项目作者 <a href="https://github.com/gongfulong" rel="noreferrer">@gongfulong</a></small></footer></main></body></html>`;
  return new Response(html,{status,headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
    'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':"default-src 'none'; style-src 'nonce-"+nonce+"'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"}});
}

async function setup(request, env) {
  const expectedUrl = new URL('/telegram',request.url).href;
  async function page(options = {}) {
    const state = options.state || await inspectInstallation(env,expectedUrl);
    return setupResponse(env,{...options,state});
  }
  if (request.method === 'GET') {
    return page();
  }
  if (request.method !== 'POST') return new Response('Method not allowed',{status:405});
  const form = await request.formData();
  const action = form.get('action');
  if (!['prepare','activate'].includes(action)) return page({notice:'请选择一项操作。',status:400});
  if (form.get('secret') !== env.WEBHOOK_SECRET) return page({notice:'设置密钥不匹配，请检查 WEBHOOK_SECRET 后重新提交。',status:403,selected:action});
  if (action === 'prepare') {
    await env.DB.batch(schema.map(sql => env.DB.prepare(sql)));
    await stmt(env,'INSERT OR IGNORE INTO installation(scope) VALUES(?)',scope(env)).run();
    return page({notice:'数据库已就绪，可以导入旧记录或启用机器人。',selected:'activate'});
  }
  if ([...(env.WELCOME_TEXT || WELCOME)].length > 4096) return page({notice:'WELCOME_TEXT 最多 4096 个字符。',status:400,selected:action});
  let installation;
  try {
    installation = await stmt(env,'SELECT active FROM installation WHERE scope=?',scope(env)).first();
  } catch (error) {
    if (!/no such table: (?:main\.)?installation/i.test(String(error))) throw error;
  }
  if (!installation) return page({notice:'请先初始化数据库，再启用机器人。',status:409,selected:'prepare'});
  const me = await telegram(env,'getMe',{});
  // Remove the default empty-chat description published by previous releases.
  await telegram(env,'setMyDescription',{description:''});
  await telegram(env,'setWebhook',{url:expectedUrl, secret_token:env.WEBHOOK_SECRET,
    allowed_updates:['message'],drop_pending_updates:false,max_connections:1});
  await stmt(env,'UPDATE installation SET active=1 WHERE scope=?',scope(env)).run();
  webhookChecks.delete(env);
  return page({notice:'@' + me.username + ' 已启用，正在接收 Telegram 消息。',state:'running',selected:'activate'});
}

export default {
  async fetch(request,env) {
    const path = new URL(request.url).pathname;
    if (!['/setup','/telegram'].includes(path)) return new Response('Not found',{status:404});
    if (!configured(env)) {
      const notice = '请检查 DB、BOT_TOKEN、ADMIN_ID 和 WEBHOOK_SECRET。';
      return path === '/setup' ? setupResponse(env,{notice,status:503,state:'setup'}) : new Response(notice,{status:503});
    }
    try {
      if (path === '/setup') return await setup(request,env);
      if (request.method !== 'POST') return new Response('Method not allowed',{status:405});
      if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
        return new Response('Unauthorized',{status:403});
      }
      const update = await request.json();
      if (!Number.isSafeInteger(update.update_id)) return new Response('Invalid update',{status:400});
      if (update.message?.chat?.type !== 'private') return new Response('OK');
      const active = await stmt(env,'SELECT active FROM installation WHERE scope=?',scope(env)).first();
      if (active?.active !== 1) return new Response('机器人尚未启用',{status:503});
      await stmt(env, 'INSERT OR IGNORE INTO inbox(scope,id,body) VALUES(?,?,?)',
        scope(env), update.update_id, JSON.stringify(update.message)).run();
      const done = await processOne(env,update.update_id);
      return new Response(done?'OK':'稍后重试',{status:done?200:503});
    } catch (error) {
      const message = error instanceof TelegramError ? error.message : '请检查 D1 绑定、配置或网络，再重试。';
      return path === '/setup' ? setupResponse(env,{notice:message,status:503}) : new Response(message,{status:503});
    }
  },

  async scheduled(event,env) {
    if (!configured(env)) return;
    let active;
    try {
      active = await stmt(env,'SELECT active FROM installation WHERE scope=?',scope(env)).first();
    } catch (error) {
      if (/no such table: (?:main\.)?installation/i.test(String(error))) return;
      throw error;
    }
    if (active?.active !== 1) return;
    const jobs = await stmt(env, `SELECT id FROM inbox WHERE scope=? AND state='pending'
      AND ready<=unixepoch() ORDER BY ready,id LIMIT 5`,scope(env)).all();
    for (const {id} of jobs.results) await processOne(env,id);
  },
};

