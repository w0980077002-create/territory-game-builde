// Authenticated adapter. No automatic invoice open or client-side reward.
import {supabase} from './supabase';
const uuid=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x);
async function call(body:Record<string,unknown>){
 const {data,error}=await supabase.functions.invoke('territory-stars',{body});
 if(error||!object(data))throw new Error('style_unavailable');
 return data;
}
// The free workshop can run independently of the payment router. Direct RPC
// responses are NEVER sufficient to advertise a paid item as purchasable.
async function freeRpc(name:string,args:Record<string,unknown>={}){
 const {data,error}=await supabase.rpc(name,args);
 if(error||!object(data))throw new Error('style_unavailable');
 return {...data,sales_enabled:false};
}
export async function fetchClanStyleCatalog(){
 try{return await call({action:'clan_style_catalog'});}
 catch{return freeRpc('territory_clan_style_snapshot_v1');}
}
export async function requestClanStyleInvoice(clanId:string,sku:string,operationId:string){
 if(!uuid.test(clanId)||!uuid.test(operationId)||!['crest_royal','banner_sun','capital_citadel'].includes(sku))throw new Error('invalid_style_order');
 const data=await call({action:'clan_style_invoice',clanId,sku,operationId});
 if(data.operationId!==operationId||typeof data.orderId!=='string'||!uuid.test(data.orderId)
 ||typeof data.invoiceLink!=='string'||!/^https:\/\/t\.me\/\$[A-Za-z0-9_-]+$/.test(data.invoiceLink))throw new Error('invalid_style_invoice');
 return {orderId:data.orderId,invoiceLink:data.invoiceLink};
}
export async function fetchClanStyleStatus(orderId:string){
 if(!uuid.test(orderId))throw new Error('invalid_style_order');
 const data=await call({action:'clan_style_status',orderId});
 const state=data.state;
 if(state==='pending'||state==='paid'||state==='review'||state==='refunded'||state==='expired'||state==='unknown')return state;
 throw new Error('invalid_style_status');
}

export async function selectClanStyle(clanId:string,slot:'crest'|'banner'|'capital',sku:string|null,revision:number,operationId:string){
 if(!uuid.test(clanId)||!uuid.test(operationId)||!Number.isSafeInteger(revision)||revision<0)throw new Error('invalid_style_selection');
 try{return await call({action:'clan_style_select',clanId,slot,sku,revision,operationId});}
 catch{return freeRpc('territory_clan_style_select_v1',{p_clan:clanId,p_operation:operationId,p_slot:slot,p_sku:sku,p_revision:revision});}
}
