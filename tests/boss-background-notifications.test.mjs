import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {registerHooks} from 'node:module';
import {generateKeyPairSync} from 'node:crypto';
import vm from 'node:vm';
const hooks=registerHooks({resolve(s,c,n){return s==='xlsx'?{url:'data:text/javascript,export const utils={};',shortCircuit:true}:n(s,c);}});
const {notificationApi,queueNotification,scheduledNotificationJobs,deliverPendingPush,shouldFlushPush}=await import('../src/server/notifications/notification-core.ts');
const {handleApiRequest}=await import('../src/server/routes/api-handler.ts');
const {handleCrmRequest}=await import('../src/server/crm/router.ts');
const {hashRecoveryCode}=await import('../src/server/auth/recovery.ts');
const {default:worker}=await import('../src/worker/index.ts');
hooks.deregister();
const migrations=fs.readdirSync(new URL('../migrations/',import.meta.url)).filter(f=>/^\d{4}_.*\.sql$/.test(f)).sort();
const migration=(sql,f)=>sql.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'));
const latest=migrations.find(f=>f.startsWith('0022_'));
const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',dateStyle:'short'}).format(new Date());
const day=(offset=0)=>new Date(Date.now()+6*3600000+offset*86400000).toISOString().slice(0,10);
const b64=x=>Buffer.from(x,'base64url');
const vapidJwk=generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({format:'jwk'});
const vapid={VAPID_PUBLIC_KEY:Buffer.concat([Buffer.from([4]),b64(vapidJwk.x),b64(vapidJwk.y)]).toString('base64url'),VAPID_PRIVATE_KEY:vapidJwk.d,VAPID_SUBJECT:'mailto:test@example.com'};
async function subscription(id){
 const pair=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},true,['deriveBits']);
 return {endpoint:'https://fcm.googleapis.com/fcm/send/'+id,p256dh:Buffer.from(await crypto.subtle.exportKey('raw',pair.publicKey)).toString('base64url'),auth:Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url')};
}
async function setup(beforeMigration){
 const sql=new DatabaseSync(':memory:');sql.exec('PRAGMA foreign_keys=ON;');
 for(const f of migrations.filter(f=>f!==latest))migration(sql,f);
 sql.exec("INSERT INTO office_settings(id) VALUES('default')");
 for(const [id,role,team] of [['boss','super_admin','Mgmt'],['hr','hr_admin','HR'],['mgr','team_manager','Sales'],['other','team_manager','Ops'],['emp','employee','Sales'],['peer','employee','Sales']]){
  sql.prepare('INSERT INTO users(id,employee_id,name,role,team,joining_date,password_hash) VALUES(?,?,?,?,?,?,?)').run(id,id,id,role,team,'2020-01-01','hash');
  sql.prepare('INSERT INTO sessions(id,user_id,expires_at,last_activity_at) VALUES(?,?,?,?)').run(id,id,Date.now()+3600000,Date.now());
 }
 sql.prepare('INSERT INTO crm_commission_agents(id,agent_code,name,password_hash,must_change_password,created_at,updated_at) VALUES(?,?,?,?,0,?,?)').run('agent','A-1','Agent','hash',1,1);
 sql.prepare('INSERT INTO crm_commission_sessions(id,agent_id,expires_at,created_at) VALUES(?,?,?,?)').run(await hashRecoveryCode('agent-token'),'agent',Date.now()+3600000,Date.now());
 if(beforeMigration)await beforeMigration(sql);
 migration(sql,latest);
 const db={prepare(statement){let args=[];return {bind(...ps){args=ps;return this;},async first(){return sql.prepare(statement).get(...args)??null;},async all(){return {success:true,results:sql.prepare(statement).all(...args)};},async run(){return {success:true,meta:{changes:sql.prepare(statement).run(...args).changes}};}}},async batch(items){sql.exec('BEGIN');try{const out=[];for(const i of items)out.push(await i.run());sql.exec('COMMIT');return out;}catch(e){sql.exec('ROLLBACK');throw e;}}};
 const api=(user,action,body={},method='POST')=>notificationApi(method,'/api/notifications/staff/'+action,body,{token:user},db,vapid);
 const agent=(action,body={},method='POST')=>notificationApi(method,'/api/crm/notifications/'+action,body,{commissionToken:'agent-token'},db,vapid);
 const punch=(actor,action,id)=>sql.prepare('INSERT INTO audit_logs(id,user_id,user_name,action,resource_type,resource_id,details,timestamp) VALUES(?,?,?,?,?,?,?,?)').run(crypto.randomUUID(),actor,actor,action,'attendance',id,JSON.stringify({in_time:'10:01',out_time:'18:31'}),Date.now());
 const subscribe=async(user,sub)=>{assert.equal((await api(user,'preferences',{push_enabled:true})).status,200);assert.equal((await api(user,'subscribe',{subscription:sub})).status,200);};
 return {sql,db,api,agent,punch,subscribe};
}
test('migration 0022 preserves legacy preferences, queued deliveries and foreign keys',async()=>{
 const sub=await subscription('legacy');
 const {sql}=await setup(sql=>{
  sql.prepare("INSERT INTO amb_notification_preferences(owner_type,owner_id,push_enabled,sound_enabled) VALUES('manager','boss',1,1)").run();
  sql.prepare("INSERT INTO amb_notifications(id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at) VALUES('old','manager','boss','task','old title','old body','/?hub=campus','old-key',?)").run(Date.now());
  sql.prepare("INSERT INTO amb_push_subscriptions(id,owner_type,owner_id,endpoint,p256dh,auth,created_at,updated_at) VALUES('old-sub','manager','boss',?,?,?,1,1)").run(sub.endpoint,sub.p256dh,sub.auth);
  sql.exec("INSERT INTO amb_notification_deliveries(notification_id,subscription_id,status,attempts) VALUES('old','old-sub','retry',2)");
 });
 assert.equal(sql.prepare("SELECT sound_enabled FROM amb_notification_preferences WHERE owner_id='boss'").get().sound_enabled,1);
 assert.equal(sql.prepare("SELECT title FROM amb_notifications WHERE id='old'").get().title,'old title');
 assert.equal(sql.prepare("SELECT attempts FROM amb_notification_deliveries WHERE notification_id='old'").get().attempts,2);
 assert.equal(sql.prepare('PRAGMA foreign_key_check').all().length,0);
 sql.exec("DELETE FROM amb_push_subscriptions WHERE id='old-sub'");
 assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM amb_notification_deliveries").get().n,0);
 sql.close();
});
test('attendance routes to Super Admin, HR and own-team manager, deduplicates, respects opt-outs; manual corrections do not notify',async()=>{
 const {sql,api,punch,subscribe}=await setup();
 await subscribe('boss',await subscription('boss'));await subscribe('hr',await subscription('hr'));await subscribe('mgr',await subscription('mgr'));await subscribe('other',await subscription('other'));
 punch('emp','PUNCH_IN','record1');punch('emp','PUNCH_IN','record1');punch('emp','PUNCH_OUT','record1');punch('emp','RECALCULATE_ATTENDANCE_SCHEDULE','record1');
 const counts=sql.prepare("SELECT owner_id,count(*) AS n FROM amb_notifications WHERE category='attendance' GROUP BY owner_id ORDER BY owner_id").all().map(x=>[x.owner_id,x.n]);
 assert.deepEqual(counts,[['boss',2],['hr',2],['mgr',2]]);
 assert.equal(sql.prepare("SELECT count(*) AS n FROM amb_notification_deliveries").get().n,6);
 await api('hr','preferences',{attendance_enabled:false});
 punch('emp','PUNCH_IN','record2');
 assert.equal(sql.prepare("SELECT count(*) AS n FROM amb_notifications WHERE owner_id='hr'").get().n,2);
 assert.equal((await api('emp','state',{},'GET')).data.notifications.length,0);
 sql.prepare("UPDATE users SET team='Ops' WHERE id='mgr'").run();
 assert.equal((await api('mgr','state',{},'GET')).data.notifications.length,0);
 sql.close();
});
test('commission routes create assignment and review notifications while Campus Hub is disabled; deadline reminders are idempotent',async()=>{
 const {sql,db,agent}=await setup();
 await agent('preferences',{push_enabled:true,sound_enabled:true});const sub=await subscription('agent');
 assert.equal((await agent('subscribe',{subscription:sub})).status,200);
 const assigned=await handleCrmRequest('POST','/api/crm/tasks',{agent_id:'agent',title:'Confidential assignment',due_date:day(1)},{officeToken:'boss'},db);
 assert.equal(assigned.status,200,JSON.stringify(assigned.data));
 const id=sql.prepare('SELECT id FROM crm_agent_tasks').get().id;
 let state=await agent('state',{},'GET');
 assert.equal(state.data.notifications[0].title,'New AGN task assigned');assert.ok(!state.data.notifications[0].body.includes('Confidential'));
 const epoch=Date.parse(day()+'T01:00:00Z');
 await scheduledNotificationJobs(db,epoch);await scheduledNotificationJobs(db,epoch);
 assert.equal(sql.prepare("SELECT count(*) AS n FROM amb_notifications WHERE owner_type='agent' AND category='deadline'").get().n,1);
 assert.equal((await handleCrmRequest('PUT','/api/crm/tasks/update',{id,status:'submitted',proof_url:'https://example.com/proof'},{commissionToken:'agent-token'},db)).status,200);
 assert.equal((await handleCrmRequest('PUT','/api/crm/tasks/update',{id,status:'approved'},{officeToken:'boss'},db)).status,200);
 state=await agent('state',{},'GET');assert.ok(state.data.notifications.some(n=>n.category==='review'&&n.title==='AGN task approved'));
 assert.equal((await notificationApi('GET','/api/crm/notifications/state',{}, {token:'boss'},db,vapid)).status,401);
 sql.close();
});
test('staff requests and decisions create scoped inbox entries without copying sensitive explanations',async()=>{
 const {sql,db,api}=await setup();
 await api('emp','preferences',{push_enabled:true});
 const dayFuture=day(3);
 const remote=await handleApiRequest('POST','/api/remote-work',{}, {request_date:dayFuture,reason:'private reason'},{token:'emp'},db);
 assert.equal(remote.status,200,JSON.stringify(remote.data));
 const id=sql.prepare('SELECT id FROM remote_requests').get().id;
 assert.deepEqual(sql.prepare("SELECT owner_id FROM amb_notifications WHERE category='request' ORDER BY owner_id").all().map(r=>r.owner_id),['boss','hr','mgr']);
 assert.equal((await handleApiRequest('PUT','/api/remote-work/'+id+'/action',{}, {status:'approved'},{token:'boss'},db)).status,200);
 const inbox=await api('emp','state',{},'GET');
 assert.equal(inbox.data.notifications[0].category,'decision');
 assert.ok(!JSON.stringify(inbox.data.notifications).includes('private reason'));
 sql.close();
});
test('real encrypted delivery works for general staff with hub off, honors preference/role changes and endpoint reassignment',async()=>{
 const {sql,db,api,agent,punch,subscribe}=await setup();
 const sub=await subscription('shared-device');
 await subscribe('boss',sub);
 await api('boss','preferences',{sound_enabled:false});
 punch('emp','PUNCH_IN','r1');
 let capture=[];
 const send=async(url,options)=>{capture.push({url,options});return {status:201};};
 const result=await deliverPendingPush(db,vapid,60,send);
 assert.equal(result.sent,1);assert.equal(capture.length,1);
 assert.equal(sql.prepare("SELECT status FROM amb_notification_deliveries").get().status,'sent');
 punch('emp','PUNCH_OUT','r1');
 await api('boss','preferences',{attendance_enabled:false});
 assert.equal((await deliverPendingPush(db,vapid,60,send)).sent,0);
 // New account on same browser cannot inherit the former owner's queued data.
 await agent('preferences',{push_enabled:true});await agent('subscribe',{subscription:sub});
 assert.equal(sql.prepare('SELECT owner_type FROM amb_push_subscriptions WHERE endpoint=?').get(sub.endpoint).owner_type,'agent');
 assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM amb_notification_deliveries").get().n,0);
 assert.equal((await api('boss','device',{endpoint:sub.endpoint})).data.subscribed,false);
 await queueNotification(db,'agent','agent','task','agent-test','New task','Open Boss');
 assert.equal((await deliverPendingPush(db,vapid,60,send)).sent,1);
 await agent('unsubscribe',{endpoint:sub.endpoint});
 assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM amb_push_subscriptions").get().n,0);
 assert.equal(shouldFlushPush('POST','/api/attendance/punch-in'),true);
 assert.equal(shouldFlushPush('PUT','/api/crm/tasks/update'),true);
 assert.equal(shouldFlushPush('GET','/api/notifications/staff/state'),false);
 sql.close();
});
test('service worker displays silent popup when sound off and routes clicks only to Boss',async()=>{
 const listeners={},shown=[],opened=[];
 const self={location:{origin:'https://boss.example'},addEventListener(type,fn){listeners[type]=fn;},registration:{async showNotification(title,options){shown.push({title,options});}},clients:{async matchAll(){return[];},async openWindow(url){opened.push(url);}}};
 vm.runInNewContext(fs.readFileSync(new URL('../public/ambassador-push-sw.js',import.meta.url),'utf8'),{self,URL,Set,String});
 const drive=async(type,event)=>{let p;listeners[type]({...event,waitUntil(wait){p=wait;}});await p;};
 await drive('push',{data:{json:()=>({title:'Task',body:'Check Boss',url:'/commission',silent:true,tag:'a'})}});
 assert.equal(shown[0].options.silent,true);assert.equal(shown[0].options.data.url,'/commission');
 await drive('push',{data:{json:()=>({url:'https://evil.example',silent:false})}});
 assert.equal(shown[1].options.silent,undefined);assert.equal(shown[1].options.data.url,'/');
 await drive('notificationclick',{notification:{close(){},data:{url:'/?hub=attendance'}}});
 assert.equal(opened[0],'https://boss.example/?hub=attendance');
});

test('Worker sends actual successful punch IN/OUT events immediately through waitUntil; failed punch does not send',async()=>{
 const {sql,db,subscribe}=await setup();
 await subscribe('boss',await subscription('worker-boss'));
 await subscribe('hr',await subscription('worker-hr'));
 await subscribe('mgr',await subscription('worker-mgr'));
 await subscribe('other',await subscription('worker-other'));
 const settings=sql.prepare("SELECT office_latitude,office_longitude FROM office_settings WHERE id='default'").get();
 const sends=[],oldFetch=globalThis.fetch;
 globalThis.fetch=async (url,options)=>{sends.push({url,options});return new Response(null,{status:201});};
 try {
  async function punch(action,valid=true){
   const pending=[];
   const rsp=await worker.fetch(new Request('https://boss.example/api/attendance/punch-'+action,{method:'POST',
     headers:{Cookie:'boss_session=emp','Content-Type':'application/json'},
     body:JSON.stringify({work_mode:'office',latitude:valid?settings.office_latitude:0,longitude:valid?settings.office_longitude:0,accuracy:5})}),
     {DB:db,...vapid},{waitUntil(p){pending.push(p);}});
   const data=await rsp.json();
   await Promise.all(pending);
   return {status:rsp.status,data,pending:pending.length};
  }
  const invalid=await punch('in',false);assert.equal(invalid.status,400);assert.equal(invalid.pending,0);assert.equal(sends.length,0);
  const inResult=await punch('in');assert.equal(inResult.status,200,JSON.stringify(inResult.data));assert.equal(inResult.pending,1);assert.equal(sends.length,3);
  const duplicate=await punch('in');assert.equal(duplicate.status,400);assert.equal(sends.length,3);
  const outResult=await punch('out');assert.equal(outResult.status,200,JSON.stringify(outResult.data));assert.equal(outResult.pending,1);assert.equal(sends.length,6);
  assert.ok(sends.every(s=>!String(s.url).endsWith('worker-other')));
 } finally {globalThis.fetch=oldFetch;sql.close();}
});
