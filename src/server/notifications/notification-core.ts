import type { D1DatabaseLike } from '../db/types.ts';
import { hashRecoveryCode } from '../auth/recovery.ts';
import { getUserFromSession } from '../routes/api-handler.ts';
import { validVapid, validateSubscription, sendWebPush, type PushSecrets } from './web-push.ts';

export type OwnerType='ambassador'|'manager'|'agent';
type RecordValue=Record<string,unknown>;
type Reply={status:number;data?:unknown};
const fail=(status:number,error:string):Reply=>({status,data:{error}});
const ok=(data:unknown):Reply=>({status:200,data});
const rows=async <T>(db:D1DatabaseLike,sql:string,...params:unknown[]):Promise<T[]> => (await db.prepare(sql).bind(...params).all<T>()).results||[];
const now=()=>Date.now();
const basePrefs={daily_reminder:0,push_enabled:0,sound_enabled:0,task_enabled:1,deadline_enabled:1,review_enabled:1,attendance_enabled:1,request_enabled:1,decision_enabled:1};
const categoryKey={task:'task_enabled',deadline:'deadline_enabled',review:'review_enabled',daily:'daily_reminder',attendance:'attendance_enabled',request:'request_enabled',decision:'decision_enabled',test:null} as const;
type Category=keyof typeof categoryKey;
const safeTitle=(s:string)=>s.slice(0,100);
const safeBody=(s:string)=>s.slice(0,220);
const targetFor=(kind:OwnerType)=>kind==='ambassador'?'/ambassadors':kind==='agent'?'/commission':'/?hub=campus';
export const dhakaDate=(epoch:number)=>new Date(epoch+6*3600_000).toISOString().slice(0,10);
export const tomorrowDhaka=(epoch:number)=>dhakaDate(epoch+86_400_000);

async function pref(db:D1DatabaseLike,kind:OwnerType,id:string):Promise<typeof basePrefs> {
  const found=await db.prepare('SELECT * FROM amb_notification_preferences WHERE owner_type=? AND owner_id=?').bind(kind,id).first<RecordValue>();
  return {...basePrefs,...(found||{})};
}
export async function queueNotification(db:D1DatabaseLike,kind:OwnerType,id:string,category:Category,subjectId:string,title:string,body:string,targetUrl=targetFor(kind)):Promise<void> {
  if(targetUrl==='/ambassadors'||targetUrl==='/?hub=campus'){
    const setting=await db.prepare("SELECT enabled FROM amb_module_settings WHERE id='default'").first<{enabled:number}>();
    if(!Number(setting?.enabled))return;
  }
  const preference=await pref(db,kind,id);
  const keyName=categoryKey[category];
  if(keyName&&!Number(preference[keyName]))return;
  const key=`${category}:${subjectId}:${kind}:${id}`;
  await db.prepare(`INSERT OR IGNORE INTO amb_notifications
    (id,owner_type,owner_id,category,title,body,target_url,dedupe_key,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(crypto.randomUUID(),kind,id,category,safeTitle(title),safeBody(body),targetUrl,key,now()).run();
  // Migration 0022 queues per-device deliveries atomically on insert.
}
export async function queueManagers(db:D1DatabaseLike,category:Category,subject:string,title:string,body:string):Promise<void>{
  const managers=await rows<{id:string}>(db,`SELECT m.user_id AS id FROM amb_program_managers m JOIN users u ON u.id=m.user_id WHERE u.status='active' AND u.role IN ('hr_admin','team_manager') UNION SELECT id FROM users WHERE role='super_admin' AND status='active'`);
  for(const mgr of managers)await queueNotification(db,'manager',mgr.id,category,subject,title,body);
}
export async function queueAmbassadors(db:D1DatabaseLike,ids:string[],category:Category,subject:string,title:string,body:string):Promise<void>{
  for(const id of new Set(ids))await queueNotification(db,'ambassador',id,category,subject,title,body);
}

export function isNotificationPath(path:string){return /^\/api\/(ambassadors\/notifications\/(member|manager)|notifications\/staff|crm\/notifications)\//.test(path);}
export function shouldFlushPush(method:string,path:string){
  if(!['POST','PUT','PATCH','DELETE'].includes(method.toUpperCase()))return false;
  return /^\/api\/(attendance\/punch-(in|out)$|leaves\/requests(?:\/|$)|remote-work(?:\/|$)|corrections(?:\/|$)|ambassadors\/(admin\/|submit$)|crm\/tasks(?:\/|$))/.test(path)
    || (isNotificationPath(path)&&path.endsWith('/test'));
}

export async function notificationApi(method:string,path:string,body:RecordValue,ctx:{token?:string;ambassadorToken?:string;commissionToken?:string},db:D1DatabaseLike,secrets:PushSecrets):Promise<Reply> {
  method=method.toUpperCase();
  let owner:{kind:OwnerType;id:string}|null=null, prefix='',campusAccess=false,commissionAccess=false,attendanceAccess=false,requestAccess=false,teamManager=false;
  if(path.startsWith('/api/ambassadors/notifications/member/')){
    prefix='/api/ambassadors/notifications/member/';
    const enabled=await db.prepare("SELECT enabled FROM amb_module_settings WHERE id='default'").first<{enabled:number}>();
    if(!Number(enabled?.enabled))return fail(403,'Campus Hub is disabled.');
    if(ctx.ambassadorToken){
      const person=await db.prepare(`SELECT p.id FROM amb_sessions s JOIN amb_people p ON p.id=s.ambassador_id
        WHERE s.id=? AND s.expires_at>? AND p.status='active' AND p.must_change_password=0`).bind(await hashRecoveryCode(ctx.ambassadorToken),now()).first<{id:string}>();
      if(person)owner={kind:'ambassador',id:person.id};
    }
  }else if(path.startsWith('/api/crm/notifications/')){
    prefix='/api/crm/notifications/';
    if(ctx.commissionToken){
      const person=await db.prepare(`SELECT a.id FROM crm_commission_sessions s JOIN crm_commission_agents a ON a.id=s.agent_id
        WHERE s.id=? AND s.expires_at>? AND a.status='active' AND a.must_change_password=0`).bind(await hashRecoveryCode(ctx.commissionToken),now()).first<{id:string}>();
      if(person)owner={kind:'agent',id:person.id};
    }
  }else if(path.startsWith('/api/notifications/staff/')||path.startsWith('/api/ambassadors/notifications/manager/')){
    const legacy=path.startsWith('/api/ambassadors/notifications/manager/');
    prefix=legacy?'/api/ambassadors/notifications/manager/':'/api/notifications/staff/';
    const staff=await getUserFromSession(db,ctx.token);
    if(staff&&staff.status==='active'){
      const [enabled,delegated,crm]=await Promise.all([
        db.prepare("SELECT enabled FROM amb_module_settings WHERE id='default'").first<{enabled:number}>(),
        db.prepare('SELECT user_id FROM amb_program_managers WHERE user_id=?').bind(staff.id).first(),
        db.prepare('SELECT can_manage_agents FROM crm_delegations WHERE user_id=?').bind(staff.id).first<{can_manage_agents:number}>(),
      ]);
      campusAccess=Boolean(Number(enabled?.enabled)&&(staff.role==='super_admin'||(delegated&&['hr_admin','team_manager'].includes(staff.role))));
      commissionAccess=['super_admin','hr_admin'].includes(staff.role)||(staff.role==='team_manager'&&Number(crm?.can_manage_agents)===1);
      attendanceAccess=['super_admin','hr_admin','team_manager'].includes(staff.role);
      teamManager=staff.role==='team_manager';
      requestAccess=['super_admin','hr_admin','team_manager'].includes(staff.role);
      if(!legacy||campusAccess)owner={kind:'manager',id:staff.id};
    }
  }else return fail(404,'Unknown notifications endpoint.');
  if(!owner)return fail(401,'Sign in with the appropriate authorised Boss account.');
  const action=path.slice(prefix.length);
  const categories=owner.kind==='manager'?[
    ...(attendanceAccess?['attendance']:[]),...(requestAccess?['request']:[]),'decision',
    ...((campusAccess||commissionAccess)?['task','review']:[]),...(campusAccess?['deadline','daily']:[])
  ]: ['task','deadline','review','daily'];
  // A legacy manager is stored under the same authenticated staff owner.
  // Restrict both inbox and delivery to still-authorised portal/event scope.
  const teamScope=teamManager?` AND EXISTS(SELECT 1 FROM users r JOIN users m ON m.id=amb_notifications.owner_id
    WHERE r.id=amb_notifications.subject_user_id AND COALESCE(r.team,'')<>'' AND r.team=m.team)`:'';
  const scope=owner.kind==='manager'?` AND (target_url='/' OR (target_url='/?hub=campus' AND ${campusAccess?1:0}=1) OR (target_url='/?hub=commission' AND ${commissionAccess?1:0}=1)
    OR (target_url='/?hub=attendance' AND ${attendanceAccess?1:0}=1${teamScope}) OR (target_url='/?hub=requests' AND (category='decision' OR (${requestAccess?1:0}=1${teamScope}))))`:'';
  if(action==='state'&&method==='GET'){
    const preferences=await pref(db,owner.kind,owner.id);
    const notifications=await rows<RecordValue>(db,`SELECT id,category,title,body,target_url,created_at,read_at
      FROM amb_notifications WHERE owner_type=? AND owner_id=?${scope} ORDER BY created_at DESC LIMIT 60`,owner.kind,owner.id);
    const unread=await db.prepare(`SELECT COUNT(*) AS n FROM amb_notifications WHERE owner_type=? AND owner_id=? AND read_at IS NULL${scope}`).bind(owner.kind,owner.id).first<{n:number}>();
    const devices=await db.prepare('SELECT COUNT(*) AS n FROM amb_push_subscriptions WHERE owner_type=? AND owner_id=?').bind(owner.kind,owner.id).first<{n:number}>();
    return ok({preferences,notifications,unread:Number(unread?.n||0),categories,devices:Number(devices?.n||0),push_available:validVapid(secrets),vapid_public_key:validVapid(secrets)?secrets.VAPID_PUBLIC_KEY:null});
  }
  if(action==='preferences'&&method==='POST'){
    const current=await pref(db,owner.kind,owner.id);
    const next:Record<string,number>={};
    for(const key of Object.keys(basePrefs) as (keyof typeof basePrefs)[])next[key]=typeof body[key]==='boolean'?(body[key]?1:0):Number(current[key]);
    await db.prepare(`INSERT INTO amb_notification_preferences (owner_type,owner_id,daily_reminder,push_enabled,sound_enabled,task_enabled,deadline_enabled,review_enabled,attendance_enabled,request_enabled,decision_enabled,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_type,owner_id) DO UPDATE SET
      daily_reminder=excluded.daily_reminder,push_enabled=excluded.push_enabled,sound_enabled=excluded.sound_enabled,
      task_enabled=excluded.task_enabled,deadline_enabled=excluded.deadline_enabled,review_enabled=excluded.review_enabled,attendance_enabled=excluded.attendance_enabled,request_enabled=excluded.request_enabled,decision_enabled=excluded.decision_enabled,updated_at=excluded.updated_at`)
      .bind(owner.kind,owner.id,next.daily_reminder,next.push_enabled,next.sound_enabled,next.task_enabled,next.deadline_enabled,next.review_enabled,next.attendance_enabled,next.request_enabled,next.decision_enabled,now()).run();
    if(!next.push_enabled){
      await db.prepare('DELETE FROM amb_push_subscriptions WHERE owner_type=? AND owner_id=?').bind(owner.kind,owner.id).run();
    }
    // A category opt-out also discards outstanding retries for that category.
    // Re-enabling the category is prospective, not an old-alert replay.
    const disabled=Object.entries(categoryKey).filter(([,key])=>key&&Number(next[key])===0).map(([category])=>category);
    if(disabled.length)await db.prepare(`DELETE FROM amb_notification_deliveries WHERE status IN ('pending','retry') AND notification_id IN
      (SELECT id FROM amb_notifications WHERE owner_type=? AND owner_id=? AND category IN (${disabled.map(()=>'?').join(',')}))`).bind(owner.kind,owner.id,...disabled).run();
    return ok({preferences:next});
  }
  if(action==='subscribe'&&method==='POST'){
    if(!validVapid(secrets))return fail(503,'Push notifications are not configured by the administrator.');
    const prefs=await pref(db,owner.kind,owner.id);
    if(!Number(prefs.push_enabled))return fail(403,'Enable push notifications in preferences first.');
    if(!validateSubscription(body.subscription))return fail(400,'Invalid or unsupported push subscription.');
    const sub=body.subscription as {endpoint:string;p256dh:string;auth:string};
    // A browser profile can belong to only one recipient at a time. Delete the
    // former owner's subscription (cascades queued deliveries) before reuse.
    await db.batch([
      db.prepare('DELETE FROM amb_push_subscriptions WHERE endpoint=? AND (owner_type<>? OR owner_id<>?)').bind(sub.endpoint,owner.kind,owner.id),
      db.prepare(`INSERT INTO amb_push_subscriptions(id,owner_type,owner_id,endpoint,p256dh,auth,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh,auth=excluded.auth,updated_at=excluded.updated_at
        WHERE owner_type=excluded.owner_type AND owner_id=excluded.owner_id`).bind(crypto.randomUUID(),owner.kind,owner.id,sub.endpoint,sub.p256dh,sub.auth,now(),now()),
    ]);
    return ok({success:true});
  }
  if(action==='device'&&method==='POST'){
    const endpoint=String(body.endpoint||'').slice(0,2100);
    const found=await db.prepare('SELECT id FROM amb_push_subscriptions WHERE owner_type=? AND owner_id=? AND endpoint=?').bind(owner.kind,owner.id,endpoint).first();
    return ok({subscribed:Boolean(found)});
  }
  if(action==='unsubscribe'&&method==='POST'){
    const endpoint=String(body.endpoint||'').slice(0,2100);
    const removed=await db.prepare('DELETE FROM amb_push_subscriptions WHERE owner_type=? AND owner_id=? AND endpoint=?').bind(owner.kind,owner.id,endpoint).run();
    return ok({success:true,removed:Number(removed.meta?.changes||0)===1});
  }
  if(action==='test'&&method==='POST'){
    const recent=await db.prepare(`SELECT id FROM amb_notifications WHERE owner_type=? AND owner_id=? AND category='test' AND created_at>? LIMIT 1`)
      .bind(owner.kind,owner.id,now()-60_000).first();
    if(recent)return fail(429,'Please wait one minute before sending another test.');
    await queueNotification(db,owner.kind,owner.id,'test',`test:${now()}`,'Boss test notification','Background notifications are working on this device.',owner.kind==='manager'?'/':targetFor(owner.kind));
    return ok({success:true});
  }
  if(action==='read'&&method==='POST'){
    const id=String(body.id||'');
    if(id.length>100)return fail(400,'Invalid notification');
    await db.prepare('UPDATE amb_notifications SET read_at=? WHERE id=? AND owner_type=? AND owner_id=? AND read_at IS NULL')
      .bind(now(),id,owner.kind,owner.id).run();
    return ok({success:true});
  }
  if(action==='read-all'&&method==='POST'){
    await db.prepare('UPDATE amb_notifications SET read_at=? WHERE owner_type=? AND owner_id=? AND read_at IS NULL').bind(now(),owner.kind,owner.id).run();
    return ok({success:true});
  }
  return fail(404,'Unknown notifications action.');
}

/** Runs at 07:00 and 19:00 Asia/Dhaka (01:00 and 13:00 UTC). Only opt-in daily reminders.
 * Deadline alerts run at 07:00 the day before due date. No client-side background timers.
 */
export async function scheduledNotificationJobs(db:D1DatabaseLike,epoch:number):Promise<{created:number}> {
  const active=await db.prepare("SELECT enabled FROM amb_module_settings WHERE id='default'").first<{enabled:number}>();
  const campusEnabled=Number(active?.enabled)===1;
  const day=dhakaDate(epoch),hour=new Date(epoch).getUTCHours(); let created=0;
  if(hour===1){
    // 90-day retention limits personal notification history and endpoint metadata.
    await db.prepare('DELETE FROM amb_notification_deliveries WHERE notification_id IN (SELECT id FROM amb_notifications WHERE created_at<?)').bind(epoch-90*86_400_000).run();
    await db.prepare('DELETE FROM amb_notifications WHERE created_at<?').bind(epoch-90*86_400_000).run();
  }
  if(hour===1&&campusEnabled){
    const due=await rows<{ambassador_id:string;assignment_id:string;title:string;due_date:string}>(db,`SELECT a.ambassador_id,a.id AS assignment_id,c.title,c.due_date FROM amb_assignments a
      JOIN amb_people p ON p.id=a.ambassador_id JOIN amb_campaigns c ON c.id=a.campaign_id
      LEFT JOIN amb_submissions s ON s.assignment_id=a.id
      WHERE c.due_date IN (?,?) AND c.status='active' AND p.status='active'
      AND (s.id IS NULL OR s.status='revision_requested') LIMIT 1500`,day,tomorrowDhaka(epoch));
    for(const t of due){await queueNotification(db,'ambassador',t.ambassador_id,'deadline',`due:${t.assignment_id}:${day}`,t.due_date===day?'AGN deadline today':'AGN deadline tomorrow','Open Boss to check your pending assignment.');created++;}
  }
  if(hour===13&&campusEnabled){
    const due=await rows<{id:string;n:number}>(db,`SELECT p.id,COUNT(*) AS n FROM amb_people p
      JOIN amb_assignments a ON a.ambassador_id=p.id JOIN amb_campaigns c ON c.id=a.campaign_id
      LEFT JOIN amb_submissions s ON s.assignment_id=a.id
      WHERE p.status='active' AND c.status='active' AND c.due_date>=? AND (s.id IS NULL OR s.status='revision_requested')
      GROUP BY p.id LIMIT 1500`,day);
    for(const p of due){await queueNotification(db,'ambassador',p.id,'daily',`daily:${day}`,'AGN daily reminder',`You have ${p.n} pending campaign task${Number(p.n)===1?'':'s'}.`);created++;}
    const count=await db.prepare("SELECT COUNT(*) AS n FROM amb_submissions WHERE status='submitted'").first<{n:number}>();
    if(Number(count?.n)){
      const managers=await rows<{id:string}>(db,"SELECT m.user_id AS id FROM amb_program_managers m JOIN users u ON u.id=m.user_id WHERE u.status='active' AND u.role IN ('hr_admin','team_manager') UNION SELECT id FROM users WHERE role='super_admin' AND status='active'");
      for(const mgr of managers){await queueNotification(db,'manager',mgr.id,'daily',`manager-daily:${day}`,'AGN approvals waiting',`${count!.n} submissions awaiting review.`);created++;}
    }
  }
  if(hour===1){
    const due=await rows<{id:string;agent_id:string;due_date:string}>(db,`SELECT t.id,t.agent_id,t.due_date FROM crm_agent_tasks t JOIN crm_commission_agents a ON a.id=t.agent_id
      WHERE t.due_date IN (?,?) AND t.status IN ('assigned','in_progress','revision_requested') AND a.status='active' LIMIT 1500`,day,tomorrowDhaka(epoch));
    for(const task of due){await queueNotification(db,'agent',task.agent_id,'deadline',`agent-due:${task.id}:${day}`,task.due_date===day?'AGN task deadline today':'AGN task deadline tomorrow','Open Boss to check your pending task.');created++;}
  }
  if(hour===13){
    const agents=await rows<{id:string;n:number}>(db,`SELECT a.id,COUNT(*) AS n FROM crm_agent_tasks t JOIN crm_commission_agents a ON a.id=t.agent_id
      WHERE t.status IN ('assigned','in_progress','revision_requested') AND a.status='active' AND (t.due_date IS NULL OR t.due_date>=?) GROUP BY a.id LIMIT 1500`,day);
    for(const agent of agents){await queueNotification(db,'agent',agent.id,'daily',`agent-daily:${day}`,'AGN daily task reminder',`You have ${agent.n} pending task(s).`);created++;}
  }
  return {created};
}

/** At-most-one concurrent claimed send per subscription, with limited retry. */
export async function deliverPendingPush(db:D1DatabaseLike,secrets:PushSecrets,limit=60,fetcher:typeof fetch=fetch):Promise<{sent:number;failed:number}> {
  if(!validVapid(secrets))return {sent:0,failed:0};
  const epoch=now();let sent=0,failed=0;
  await db.prepare("UPDATE amb_notification_deliveries SET status='retry' WHERE status='sending' AND next_attempt_at<?").bind(epoch).run();
  // Enforce current preferences AND ownership and role at delivery time.
  const allowed=`p.push_enabled=1 AND s.owner_type=n.owner_type AND s.owner_id=n.owner_id
    AND CASE n.category WHEN 'task' THEN p.task_enabled WHEN 'review' THEN p.review_enabled
      WHEN 'deadline' THEN p.deadline_enabled WHEN 'daily' THEN p.daily_reminder
      WHEN 'attendance' THEN p.attendance_enabled WHEN 'request' THEN p.request_enabled WHEN 'decision' THEN p.decision_enabled ELSE 1 END=1
    AND (
      (n.owner_type='ambassador' AND EXISTS(SELECT 1 FROM amb_module_settings WHERE id='default' AND enabled=1)
        AND EXISTS(SELECT 1 FROM amb_people ap WHERE ap.id=n.owner_id AND ap.status='active' AND ap.must_change_password=0))
      OR (n.owner_type='agent' AND EXISTS(SELECT 1 FROM crm_commission_agents a WHERE a.id=n.owner_id AND a.status='active' AND a.must_change_password=0))
      OR (n.owner_type='manager' AND EXISTS(SELECT 1 FROM users u WHERE u.id=n.owner_id AND u.status='active'
        AND (u.employment_end_date IS NULL OR u.employment_end_date>=date('now','+6 hours'))
        AND ((n.target_url='/?hub=attendance' AND (u.role IN ('super_admin','hr_admin') OR (u.role='team_manager' AND EXISTS(SELECT 1 FROM users r WHERE r.id=n.subject_user_id AND COALESCE(r.team,'')<>'' AND r.team=u.team))))
          OR (n.target_url='/?hub=requests' AND (n.category='decision' OR u.role IN ('super_admin','hr_admin') OR (u.role='team_manager' AND EXISTS(SELECT 1 FROM users r WHERE r.id=n.subject_user_id AND COALESCE(r.team,'')<>'' AND r.team=u.team))))
          OR (n.target_url='/?hub=commission' AND (u.role IN ('super_admin','hr_admin') OR (u.role='team_manager' AND EXISTS(SELECT 1 FROM crm_delegations cd WHERE cd.user_id=u.id AND cd.can_manage_agents=1))))
          OR (n.target_url='/?hub=campus' AND EXISTS(SELECT 1 FROM amb_module_settings WHERE id='default' AND enabled=1) AND (u.role='super_admin' OR (u.role IN ('hr_admin','team_manager') AND EXISTS(SELECT 1 FROM amb_program_managers m WHERE m.user_id=u.id))))
          OR n.target_url='/'))))`;
  const joins=`FROM amb_notification_deliveries d JOIN amb_notifications n ON n.id=d.notification_id
    JOIN amb_push_subscriptions s ON s.id=d.subscription_id
    JOIN amb_notification_preferences p ON p.owner_type=n.owner_type AND p.owner_id=n.owner_id`;
  const work=await rows<{notification_id:string;subscription_id:string;endpoint:string;p256dh:string;auth:string;title:string;body:string;target_url:string;sound_enabled:number}>(db,`
    SELECT d.notification_id,d.subscription_id,s.endpoint,s.p256dh,s.auth,n.title,n.body,n.target_url,p.sound_enabled ${joins}
    WHERE d.status IN ('pending','retry') AND d.next_attempt_at<=? AND n.created_at>? AND ${allowed}
    ORDER BY n.created_at LIMIT ?`,epoch,epoch-48*3600_000,Math.min(80,Math.max(1,limit)));
  const sendOne=async(item:typeof work[number])=>{
    const claimed=await db.prepare(`UPDATE amb_notification_deliveries SET status='sending',attempts=attempts+1,next_attempt_at=?
      WHERE notification_id=? AND subscription_id=? AND status IN ('pending','retry')
      AND EXISTS(SELECT 1 ${joins} WHERE d.notification_id=amb_notification_deliveries.notification_id AND d.subscription_id=amb_notification_deliveries.subscription_id AND ${allowed})`)
      .bind(epoch+10*60_000,item.notification_id,item.subscription_id).run();
    if(Number(claimed.meta?.changes)!==1)return;
    let status=0;
    const current=await db.prepare(`SELECT p.sound_enabled ${joins} WHERE d.notification_id=? AND d.subscription_id=? AND d.status='sending' AND ${allowed}`).bind(item.notification_id,item.subscription_id).first<{sound_enabled:number}>();
    if(!current)return;
    try {status=await sendWebPush({endpoint:item.endpoint,p256dh:item.p256dh,auth:item.auth},
      {title:item.title,body:item.body,url:item.target_url,tag:item.notification_id,silent:!Number(current.sound_enabled)},secrets,fetcher);}catch(e){console.warn('[AGN push] Delivery retryable error',e instanceof Error?e.message:'unknown');}
    if(status>=200&&status<300){
      sent++;await db.prepare("UPDATE amb_notification_deliveries SET status='sent' WHERE notification_id=? AND subscription_id=?")
        .bind(item.notification_id,item.subscription_id).run();
    }else if(status===404||status===410){
      failed++;await db.prepare('DELETE FROM amb_push_subscriptions WHERE id=?').bind(item.subscription_id).run();
    }else{
      failed++;await db.prepare(`UPDATE amb_notification_deliveries SET status=CASE WHEN attempts>=4 THEN 'failed' ELSE 'retry' END,next_attempt_at=?
        WHERE notification_id=? AND subscription_id=?`).bind(epoch+15*60_000,item.notification_id,item.subscription_id).run();
    }
  };
  // Bound parallel network calls to limit slow push provider round-trips.
  for(let index=0;index<work.length;index+=4)await Promise.all(work.slice(index,index+4).map(sendOne));
  return {sent,failed};
}
