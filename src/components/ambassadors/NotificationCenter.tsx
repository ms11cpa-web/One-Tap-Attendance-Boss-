import React, {useCallback,useEffect,useRef,useState} from 'react';
import {Bell, BellRing, Volume2, VolumeX, RefreshCw} from 'lucide-react';
import {apiRequest} from '../../api/client';

type Owner='manager'|'member'|'staff'|'agent';
type Category='task'|'deadline'|'review'|'daily'|'attendance'|'request'|'decision'|'test';
type Notice={id:string;category:Category;title:string;body:string;created_at:number;read_at:number|null;target_url:string};
type Pref={daily_reminder:number;push_enabled:number;sound_enabled:number;task_enabled:number;deadline_enabled:number;review_enabled:number;attendance_enabled:number;request_enabled:number;decision_enabled:number};
type Snapshot={preferences:Pref;notifications:Notice[];unread:number;push_available:boolean;vapid_public_key:string|null;categories:Category[];devices:number};
const prefsLabels:[Category,keyof Pref,string][]=[
  ['attendance','attendance_enabled','Employee punch IN / OUT'],
  ['request','request_enabled','New leave, remote-work and correction requests'],
  ['decision','decision_enabled','My request approvals and rejections'],
  ['task','task_enabled','Task assignments and submissions'],
  ['deadline','deadline_enabled','Upcoming task deadlines'],
  ['review','review_enabled','Task approvals and revision requests'],
  ['daily','daily_reminder','Daily 7 PM reminder for pending tasks or reviews'],
];
const safeTargets=new Set(['/','/ambassadors','/commission','/?hub=campus','/?hub=commission','/?hub=attendance','/?hub=requests']);
function decodeKey(key:string):Uint8Array {return Uint8Array.from(atob(key.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-key.length%4)%4)),c=>c.charCodeAt(0));}
async function tong(){
  try {
    const Ctx=window.AudioContext;if(!Ctx)return;
    const context=new Ctx();await context.resume();
    // Two struck-bell tones. Respect user's device volume and avoid digital clipping.
    const volume=Number(window.localStorage.getItem('boss_agn_chime_volume')||'2');
    if(volume===0){await context.close();return;}
    const peak=Math.min(0.28,volume===1?0.10:volume===2?0.20:0.28);
    [0,0.19].forEach((delay,i)=>{
      const t=context.currentTime+delay;
      const osc=context.createOscillator(),gain=context.createGain();
      osc.type='triangle';osc.frequency.setValueAtTime(i?1046:880,t);
      osc.frequency.exponentialRampToValueAtTime(i?784:659,t+0.25);
      gain.gain.setValueAtTime(0.001,t);
      gain.gain.exponentialRampToValueAtTime(peak,t+0.012);
      gain.gain.exponentialRampToValueAtTime(0.001,t+0.36);
      osc.connect(gain);gain.connect(context.destination);osc.start(t);osc.stop(t+0.38);
    });
    window.setTimeout(()=>void context.close(),900);
  }catch{ /* Device silent mode, browser sound policy and OS volume take precedence. */ }
}

export const NotificationCenter:React.FC<{owner:Owner;dark?:boolean}>=({owner,dark=false})=>{
  const base=owner==='staff'?'/api/notifications/staff/':owner==='agent'?'/api/crm/notifications/':`/api/ambassadors/notifications/${owner}/`;
  const [data,setData]=useState<Snapshot|null>(null),[open,setOpen]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
  const [deviceActive,setDeviceActive]=useState(false);
  const previous=useRef<string|null>(null),settings=useRef<Pref|null>(null),localDevice=useRef(false);
  const [chimeVolume,setChimeVolume]=useState(()=>{try{return Number(window.localStorage.getItem('boss_agn_chime_volume')||'2');}catch{return 2;}});
  const refresh=useCallback(async()=>{
    try{
      const next=await apiRequest<Snapshot>(base+'state');
      const latest=next.notifications[0]?.id||'';
      // The OS plays the push sound; don't play a second in-app chime.
      if(previous.current!==null&&latest&&latest!==previous.current&&Number(settings.current?.sound_enabled)&&
        !(localDevice.current&&Number(next.preferences.push_enabled))&&document.visibilityState==='visible')void tong();
      previous.current=latest;settings.current=next.preferences;setData(next);
      if(!next.preferences.push_enabled){localDevice.current=false;setDeviceActive(false);}
    }catch(e){setMessage(e instanceof Error?e.message:'Unable to load notifications.');}
  },[base]);
  const checkDevice=useCallback(async()=>{
    try{
      const registration='serviceWorker' in navigator?await navigator.serviceWorker.getRegistration():undefined;
      const sub=await registration?.pushManager?.getSubscription();
      const result=sub&&typeof Notification!=='undefined'&&Notification.permission==='granted'
        ?await apiRequest<{subscribed:boolean}>(base+'device',{method:'POST',body:JSON.stringify({endpoint:sub.endpoint})}):{subscribed:false};
      localDevice.current=result.subscribed;setDeviceActive(result.subscribed);
    }catch{localDevice.current=false;setDeviceActive(false);}
  },[base]);
  useEffect(()=>{
    previous.current=null;void refresh();void checkDevice();
    const visibleRefresh=()=>{if(document.visibilityState==='visible')void refresh();};
    const pushed=(event:MessageEvent)=>{if(event.data?.type==='BOSS_NOTIFICATION')void refresh();};
    const timer=window.setInterval(visibleRefresh,60000);
    window.addEventListener('focus',visibleRefresh);document.addEventListener('visibilitychange',visibleRefresh);
    navigator.serviceWorker?.addEventListener('message',pushed);
    return()=>{window.clearInterval(timer);window.removeEventListener('focus',visibleRefresh);document.removeEventListener('visibilitychange',visibleRefresh);navigator.serviceWorker?.removeEventListener('message',pushed);};
  },[refresh,checkDevice]);
  const update=async(change:Partial<Pref>)=>{
    if(!data)return;
    setBusy(true);setMessage('');
    try{
      const result=await apiRequest<{preferences:Pref}>(base+'preferences',{method:'POST',body:JSON.stringify(Object.fromEntries(Object.entries(change).map(([key,value])=>[key,Boolean(value)])))});
      setData(prev=>prev?{...prev,preferences:result.preferences}:prev);settings.current=result.preferences;
      if(change.sound_enabled===1)await tong();
      if(change.push_enabled===0){localDevice.current=false;setDeviceActive(false);}
      await refresh();
    }catch(e){setMessage(e instanceof Error?e.message:'Could not save notification preferences.');}
    finally{setBusy(false);}
  };
  const enablePush=async()=>{
    if(!data?.vapid_public_key)return;
    setBusy(true);setMessage('');
    try{
      if(!('serviceWorker' in navigator)||!('PushManager' in window)||!('Notification' in window))throw new Error('This browser does not support background push. On iPhone, install Boss on the Home Screen first.');
      // Request permission directly in the click handler, never automatically.
      const permission=await Notification.requestPermission();
      if(permission!=='granted')throw new Error('Notifications are blocked. Enable Boss in your browser or device notification settings.');
      const registration=await Promise.race([navigator.serviceWorker.ready,new Promise<never>((_,reject)=>window.setTimeout(()=>reject(new Error('Boss is still updating. Reload and try again.')),10000))]);
      let subscription=await registration.pushManager.getSubscription();
      const key=decodeKey(data.vapid_public_key);
      if(subscription?.options.applicationServerKey){
        const existing=new Uint8Array(subscription.options.applicationServerKey);
        if(existing.length!==key.length||existing.some((v,i)=>v!==key[i])){await subscription.unsubscribe();subscription=null;}
      }
      if(!subscription)subscription=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key as unknown as BufferSource});
      const json=subscription.toJSON();
      await apiRequest(base+'preferences',{method:'POST',body:JSON.stringify({push_enabled:true})});
      await apiRequest(base+'subscribe',{method:'POST',body:JSON.stringify({subscription:{endpoint:subscription.endpoint,p256dh:json.keys?.p256dh,auth:json.keys?.auth}})});
      localDevice.current=true;setDeviceActive(true);
      setMessage('Background popups are enabled for this account on this device. You can close Boss and still receive them.');await refresh();
    }catch(e){
      // Never disable the account's other devices if subscribing here fails.
      setMessage(e instanceof Error?e.message:'Could not enable background notifications.');await refresh();await checkDevice();
    }finally{setBusy(false);}
  };
  const disableDevice=async()=>{
    setBusy(true);setMessage('');
    try{
      const reg=await navigator.serviceWorker?.getRegistration();
      const sub=await reg?.pushManager?.getSubscription();
      if(sub){
        const removed=await apiRequest<{removed:boolean}>(base+'unsubscribe',{method:'POST',body:JSON.stringify({endpoint:sub.endpoint})});
        if(removed.removed)await sub.unsubscribe().catch(()=>false);
      }
      // Do not revoke the whole account or affect a different portal's device.
      localDevice.current=false;setDeviceActive(false);setMessage('Popups disabled on this device. Other devices are unchanged.');await refresh();
    }catch(e){setMessage(e instanceof Error?e.message:'Unable to disable this device.');}
    finally{setBusy(false);}
  };
  const read=async(id:string)=>{try{await apiRequest(base+'read',{method:'POST',body:JSON.stringify({id})});await refresh();}catch(e){setMessage(e instanceof Error?e.message:'Could not mark notification read.');}};
  const surface=dark?'bg-slate-900 border-slate-700 text-slate-100':'bg-white border-slate-200 text-slate-900';
  return <section className={`border rounded-2xl p-3 sm:p-4 space-y-3 ${surface}`} aria-label="Boss notifications">
    <div className="flex flex-wrap gap-3 items-center justify-between">
      <button type="button" onClick={()=>{setOpen(o=>!o);void checkDevice();}} className="flex items-center gap-2 font-semibold text-sm">
        {data?.unread?<BellRing size={19} className="text-teal-500"/>:<Bell size={19}/>} Notifications {Boolean(data?.unread)&&<span className="rounded-full bg-teal-500 text-slate-950 text-xs px-2 py-0.5">{data?.unread}</span>}
      </button>
      <div className="flex items-center gap-2">
        <span className="text-xs opacity-70">{deviceActive&&data?.preferences.push_enabled?'Background popups on':'Background popups off'}</span>
        <button type="button" onClick={()=>void refresh()} aria-label="Refresh notifications" className="p-1"><RefreshCw size={16}/></button>
        <button type="button" onClick={()=>{setOpen(o=>!o);void checkDevice();}} className="text-xs underline">{open?'Close':'View & preferences'}</button>
      </div>
    </div>
    {open&&<div className="space-y-4">
      {data?<><div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-2">
        <h3 className="font-semibold text-sm">Background notifications</h3>
        <p className="text-xs opacity-80">{deviceActive&&data.preferences.push_enabled?'Enabled for this device.':'Enable once to receive popups even when Boss is closed.'} · {data.devices??0} registered device(s)</p>
        {data.push_available?<div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={()=>void (deviceActive?disableDevice():enablePush())} className="rounded-lg px-3 py-2 text-xs bg-teal-700 text-white font-semibold">{deviceActive?'Disable popups on this device':'Enable popups on this device'}</button>
          {Boolean(data.preferences.push_enabled)&&<button type="button" disabled={busy} onClick={()=>{if(window.confirm('Stop popups on every device registered to your account?'))void update({push_enabled:0});}} className="rounded-lg border px-3 py-2 text-xs">Disable all devices</button>}
          <button type="button" disabled={busy||!deviceActive||!data.preferences.push_enabled} onClick={async()=>{setBusy(true);try{await apiRequest(base+'test',{method:'POST',body:'{}'});setMessage('Test queued. Check this device’s notification tray.');await refresh();}catch(e){setMessage(e instanceof Error?e.message:'Test failed');}finally{setBusy(false);}}} className="rounded-lg border px-3 py-2 text-xs disabled:opacity-50">Send test notification</button>
        </div>:<p className="text-xs text-amber-700 dark:text-amber-300">The administrator must configure Web Push keys in Cloudflare first. In-app history still works.</p>}
        <label className="flex items-start gap-2 text-xs"><input type="checkbox" className="accent-teal-500 mt-1" disabled={busy} checked={Boolean(data.preferences.sound_enabled)} onChange={e=>void update({sound_enabled:e.target.checked?1:0})}/><span><strong>Notification sound</strong><span className="block opacity-70">Off requests silent background popups and disables the in-app chime. Device settings control the external system tone and volume.</span></span></label>
        <div className="flex flex-wrap gap-3 items-center">
          <label className="text-xs flex items-center gap-1">In-app chime volume <select className="rounded-md border dark:border-slate-600 bg-white dark:bg-slate-900 px-2 py-1" value={chimeVolume} onChange={e=>{const v=Number(e.target.value);setChimeVolume(v);try{window.localStorage.setItem('boss_agn_chime_volume',String(v));}catch{}}}><option value={0}>Off</option><option value={1}>Soft</option><option value={2}>Loud</option><option value={3}>Extra loud</option></select></label>
          <button type="button" onClick={()=>void tong()} className="text-xs flex gap-1 items-center underline">{data.preferences.sound_enabled?<Volume2 size={14}/>:<VolumeX size={14}/>} Test in-app chime</button>
        </div>
        <p className="text-xs opacity-70">On iPhone/iPad, add Boss to the Home Screen and open it there before enabling. Notifications use the browser and device settings, even when Boss is closed. Signing out on this device removes its subscription. Do Not Disturb and silent mode may suppress sound.</p>
      </div>
      <div><h3 className="font-semibold text-sm mb-2">Notify me about</h3><div className="grid gap-2 sm:grid-cols-2">
        {prefsLabels.filter(([category])=>data.categories?.includes(category)).map(([,key,label])=><label key={key} className="flex items-start gap-2 text-xs leading-5"><input type="checkbox" className="accent-teal-500 mt-1" disabled={busy} checked={Boolean(data.preferences[key])} onChange={e=>void update({[key]:e.target.checked?1:0})}/>{label}</label>)}
      </div></div>
      <div className="flex gap-2 items-center justify-between"><strong className="text-sm">Recent notifications</strong><button type="button" onClick={async()=>{try{await apiRequest(base+'read-all',{method:'POST',body:'{}'});await refresh();}catch(e){setMessage(e instanceof Error?e.message:'Could not mark notices read.');}}} className="underline text-xs">Mark all read</button></div>
      {data.notifications.length===0&&<p className="text-xs opacity-60">No notifications yet.</p>}
      <div className="max-h-80 overflow-y-auto space-y-2">{data.notifications.map(n=><div key={n.id} className={`border rounded-lg px-3 py-2 text-xs ${dark?'border-slate-700':'border-slate-200'} ${n.read_at?'opacity-70':''}`}>
        <div className="flex justify-between gap-2"><strong>{n.title}</strong><span className="opacity-60 whitespace-nowrap">{new Date(n.created_at).toLocaleString('en-GB',{timeZone:'Asia/Dhaka',dateStyle:'short',timeStyle:'short'})}</span></div>
        <p className="mt-1">{n.body}</p><div className="flex gap-3 mt-1">{!n.read_at&&<button type="button" className="text-teal-600 underline" onClick={()=>void read(n.id)}>Mark read</button>}{safeTargets.has(n.target_url)&&<a href={n.target_url} className="text-teal-600 underline">Open</a>}</div>
      </div>)}</div></>:<p className="text-xs opacity-70">Loading notification settings…</p>}
      {message&&<p role="status" className="text-xs font-semibold text-teal-700 dark:text-teal-300">{message}</p>}
    </div>}
  </section>;
};
