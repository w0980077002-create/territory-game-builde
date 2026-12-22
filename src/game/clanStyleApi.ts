// Prepared adapter only; not imported in live ClanScreen. No automatic invoice open or reward.
import {supabase} from './supabase';
const uuid=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x);
async function call(body:Record<string,unknown>){
 const {data,error}=await supabase.functions.invoke('territory-stars',{body});
 if(error||!object(data))throw new Error('style_unavailable');
 return data;
}
export const fetchClanStyleCatalog=()=>call({action:'clan_style_catalog'});
export async function requestClanStyleInvoice(sku:string,operationId:string){
 if(!uuid.test(operationId)||!['crest_royal','banner_sun','capital_citadel'].includes(sku))throw new Error('invalid_style_order');
 const data=await call({action:'clan_style_invoice',sku,operationId});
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
