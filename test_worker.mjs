import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import worker from './worker.mjs';

class Database {
  constructor() { this.sqlite = new DatabaseSync(':memory:'); }
  prepare(sql) {
    const statement = (args) => ({
      bind: (...values) => statement(values),
      run: () => this.sqlite.prepare(sql).run(...args),
      first: () => this.sqlite.prepare(sql).get(...args),
      all: () => ({results:this.sqlite.prepare(sql).all(...args)}),
    });
    return statement([]);
  }
  batch(commands) {
    this.sqlite.exec('BEGIN');
    try {
      const results = commands.map(c => c.run());
      this.sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
}

function fixture(t) {
  const env = {DB:new Database(), BOT_TOKEN:'999:abc', ADMIN_ID:'42',
    WEBHOOK_SECRET:'x'.repeat(32), WELCOME_TEXT:'你好\n请留言'};
  const calls = [];
  const errors = [];
  let webhook = '';
  t.mock.method(globalThis,'fetch', async (url, options) => {
    const method = url.split('/').pop();
    const params = JSON.parse(options.body);
    calls.push({method,params});
    const fail = errors[0];
    if (fail?.method === method) {
      errors.shift();
      return Response.json({ok:false,error_code:fail.code,parameters:{retry_after:2}},{status:fail.code});
    }
    if (method === 'setWebhook') webhook = params.url;
    const result = method === 'getWebhookInfo' ? {url:webhook} :
      method === 'getMe' ? {username:'dummy_bot'} : {message_id:calls.length+100};
    return Response.json({ok:true,result});
  });
  t.after(() => env.DB.sqlite.close());
  const setup = (action,secret=env.WEBHOOK_SECRET) => worker.fetch(new Request('https://demo.test/setup',{
    method:'POST',body:new URLSearchParams({action,secret}),
  }),env);
  const update = (id,chat,extra={},secret=env.WEBHOOK_SECRET) => worker.fetch(new Request('https://demo.test/telegram',{
    method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':secret},
    body:JSON.stringify({update_id:id,message:{message_id:id,chat:{type:'private',id:chat},...extra}}),
  }),env);
  return {env,calls,errors,setup,update};
}

test('retired visitor endpoints are closed and old website reply mappings cannot address Telegram chats',async t=>{
  const {env,calls,setup,update}=fixture(t);
  for (const path of ['/','/kf/','/api/chat','/chat-notify.js']) {
    for (const method of ['GET','POST']) {
      assert.equal((await worker.fetch(new Request('https://demo.test'+path,{method}),env)).status,404);
    }
  }
  await setup('prepare'); await setup('activate');
  env.DB.sqlite.exec("INSERT INTO routes VALUES('999/42',567,-3)");
  await update(20,42,{text:'reply',reply_to_message:{message_id:567}});
  assert.equal(calls.at(-1).params.chat_id,42);
  assert.equal(calls.some(c=>c.params.chat_id<0),false);
});

test('manual initialization preserves routes and activation removes the legacy default description',async t=>{
  const {env,calls,setup} = fixture(t);
  assert.equal((await setup('prepare','wrong')).status,403);
  assert.equal((await setup('activate')).status,409);
  assert.equal((await setup('prepare')).status,200);
  assert.equal(calls.length,0);
  env.DB.sqlite.exec("INSERT INTO routes VALUES('999/42',1,123)");
  assert.equal((await setup('activate','wrong')).status,403);
  env.BOT_DESCRIPTION = '旧简介';
  assert.equal((await setup('activate')).status,200);
  assert.deepEqual(calls.filter(c=>c.method==='setMyDescription').map(c=>c.params),[{description:''}]);
  assert.equal(calls.find(c=>c.method==='setWebhook').params.drop_pending_updates,false);
  await setup('prepare');
  assert.equal(env.DB.sqlite.prepare('SELECT active FROM installation').get().active,1);
  assert.equal(env.DB.sqlite.prepare('SELECT customer FROM routes').get().customer,123);
  for (const action of ['description','hide-description','deactivate']) {
    assert.equal((await setup(action)).status,400);
  }
});

test('setup only shows running for an active installation with a matching webhook',async t=>{
  const {env,setup} = fixture(t);
  const load = async (context=env) => (await worker.fetch(new Request('https://demo.test/setup'),context)).text();
  assert.match(await load(),/data-state="inactive"/);
  assert.match(await load(),/初始化数据库/);
  assert.doesNotMatch(await load(),/聊天简介|关闭机器人|仅更新简介|它能做什么/);
  await setup('prepare');
  assert.match(await (await setup('activate')).text(),/data-state="running"/);
  const info = {url:'https://demo.test/telegram',pending_update_count:0};
  t.mock.method(globalThis,'fetch',async()=>Response.json({ok:true,result:info}));
  assert.match(await load(),/data-state="running"/);
  info.url = '';
  assert.match(await load({...env}),/data-state="unlinked"/);
  Object.assign(info,{url:'https://demo.test/telegram',pending_update_count:4,last_error_date:Date.now()/1000});
  assert.match(await load({...env}),/data-state="attention"/);
  t.mock.method(globalThis,'fetch',async()=>{ throw Error('offline'); });
  assert.match(await load({...env}),/data-state="unknown"/);
});

test('native forwarding, welcome, protected content, copy fallback and scoped admin replies',async t=>{
  const {calls,errors,setup,update,env} = fixture(t);
  await setup('prepare');
  await setup('activate');
  assert.equal((await update(1,111,{text:'/start'},'wrong')).status,403);
  await update(1,111,{text:'/start'});
  assert.equal(calls.at(-1).params.text,env.WELCOME_TEXT);
  await Promise.all([update(2,111,{text:'客户消息'}),update(2,111,{text:'客户消息'})]);
  assert.equal(calls.filter(c=>c.method==='forwardMessage').length,1);
  const forwarded = calls.length+100;
  await update(3,42,{reply_to_message:{message_id:forwarded},text:'收到'});
  assert.equal(calls.at(-1).method,'copyMessage');
  assert.equal(calls.at(-1).params.chat_id,111);
  await update(4,222,{has_protected_content:true});
  assert.equal(calls.at(-1).method,'sendMessage');
  errors.push({method:'forwardMessage',code:400});
  await update(5,222,{text:'备用复制'});
  assert.deepEqual(calls.slice(-3).map(c=>c.method),['forwardMessage','copyMessage','sendMessage']);
  await update(6,42,{text:'/status'});
  assert.match(calls.at(-1).params.text,/已转发：3/);
  const length = calls.length;
  await update(7,-1,{chat:{id:-1,type:'group'}});
  assert.equal(calls.length,length);
});

test('failed send is retried by cron and repeated webhook is deduplicated',async t=>{
  const {calls,errors,setup,update,env} = fixture(t);
  await setup('prepare');
  await setup('activate');
  errors.push({method:'forwardMessage',code:429});
  assert.equal((await update(8,111,{text:'暂缓'})).status,503);
  await worker.scheduled(null,env);
  assert.equal(calls.filter(c=>c.method==='forwardMessage').length,1);
  env.DB.sqlite.exec('UPDATE inbox SET ready=0');
  await worker.scheduled(null,env);
  await update(8,111,{text:'暂缓'});
  assert.equal(calls.filter(c=>c.method==='forwardMessage').length,2);
});

