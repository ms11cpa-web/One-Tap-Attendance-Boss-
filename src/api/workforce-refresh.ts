import { useSyncExternalStore } from 'react';

// No employee or session data is stored here; this is only an invalidation signal.
const signalKey='boss-workforce-update';
let revision=0;
const listeners=new Set<()=>void>();
const subscribe=(fn:()=>void)=>{listeners.add(fn);return ()=>{listeners.delete(fn);};};
const snapshot=()=>revision;

export function notifyWorkforceChanged(broadcast=true){
  revision++;
  for(const listener of listeners)listener();
  if(broadcast&&typeof window!=='undefined'){
    try{window.localStorage.setItem(signalKey,`${Date.now()}:${Math.random()}`);}catch{/* storage blocked */}
  }
}
if(typeof window!=='undefined')window.addEventListener('storage',event=>{
  if(event.key===signalKey)notifyWorkforceChanged(false);
});
export function useWorkforceRevision(){return useSyncExternalStore(subscribe,snapshot,snapshot);}
export function changesWorkforce(endpoint:string,method:string){
  if(!['POST','PUT','PATCH','DELETE'].includes(method.toUpperCase()))return false;
  const path=endpoint.split('?')[0];
  return /^\/api\/(employees(?:\/|$)|settings(?:\/|$)|holidays(?:\/|$)|attendance\/punch-(?:in|out)$|admin\/attendance(?:\/|$)|leaves\/requests(?:\/|$)|remote-work(?:\/|$)|corrections(?:\/|$)|overtime(?:\/|$))/.test(path);
}
