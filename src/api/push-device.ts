/** Only the local browser's endpoint; no private keys or account data. */
export async function currentPushEndpoint():Promise<string|undefined>{
  try{
    if(!('serviceWorker' in navigator))return undefined;
    const registration=await navigator.serviceWorker.getRegistration();
    return (await registration?.pushManager?.getSubscription())?.endpoint;
  }catch{return undefined;}
}
