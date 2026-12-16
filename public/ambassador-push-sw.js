/* Imported by the existing Workbox service worker. One PWA registration only. */
const bossPushTargets=new Set(['/','/ambassadors','/commission','/?hub=campus','/?hub=commission','/?hub=attendance','/?hub=requests']);
function bossPushTarget(value){return bossPushTargets.has(value)?value:'/';}
self.addEventListener('push',function(event){
  event.waitUntil((async function(){
    let message={};try{message=event.data?event.data.json():{};}catch{return;}
    const title=String(message.title||'Boss notification').slice(0,100);
    const body=String(message.body||'You have an update in Boss.').slice(0,220);
    const target=bossPushTarget(String(message.url||'/'));
    const options={body,icon:'/pwa-192x192.png',badge:'/pwa-192x192.png',
      tag:String(message.tag||'boss-update').slice(0,100),data:{url:target}};
    // Do not force a device to sound; off requests silence on browsers
    // supporting silent. On uses the OS's normal notification settings.
    if(message.silent===true)options.silent=true;
    await self.registration.showNotification(title,options);
    const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
    for(const win of windows)win.postMessage({type:'BOSS_NOTIFICATION'});
  })());
});
self.addEventListener('notificationclick',function(event){
  event.notification.close();
  event.waitUntil((async function(){
    const dest=bossPushTarget(event.notification.data?.url);
    const url=new URL(dest,self.location.origin);
    const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
    for(const win of windows){
      const current=new URL(win.url);
      if(current.origin===url.origin&&current.pathname===url.pathname){
        await win.focus();if('navigate' in win)await win.navigate(url.href);return;
      }
    }
    await self.clients.openWindow(url.href);
  })());
});
