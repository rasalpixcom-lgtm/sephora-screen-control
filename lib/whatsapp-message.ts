import { activeClientId, activeClientName } from "./client-workspace";
import { clientIntegrations } from "./client-integrations";
import { renderWhatsAppAlertPdf } from "./whatsapp-alert-pdf";
import type { AlertMailRow } from "./alert-mail";
export type WhatsAppMessage={kind:"unavailable"|"recovery"|"test"|"manual";recipient:string;rows:AlertMailRow[];generatedAt:Date;referenceId:string};
export class WhatsAppSendError extends Error{constructor(public code:string,public uncertain=false){super(code);}}
export function whatsAppSender(credentials=clientIntegrations().whatsapp){
  const instance=credentials?.instanceId?.trim()||"";
  return {configured:/^instance\d{1,20}$/.test(instance)&&!!credentials?.token?.trim(),instance:/^instance\d{1,20}$/.test(instance)?instance:null};
}
const clean=(value:string)=>value.replace(/[\u0000-\u001f\u007f*_~`]/g," ").replace(/\s+/g," ").trim();
const time=(value:string)=>new Date(value).toLocaleString("en-GB",{timeZone:"Asia/Dubai",day:"2-digit",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit",hour12:false});
const maxChatLength = 3700;
export function whatsAppMessageText(message:WhatsAppMessage): string | null {
  const title=message.kind==="test"?"WhatsApp alerts test":message.kind==="recovery"?"Previews recovered":message.kind==="manual"?"Current unavailable previews · Manual report":"Previews unavailable";
  const header=`*${activeClientName()} Screen Control*\n${title}${message.kind==="test"?"":` · ${message.rows.length} ${message.rows.length===1?"screen":"screens"}`}\nUpdated ${time(message.generatedAt.toISOString())} GST (UTC+4)\n`;
  if(message.kind==="test")return header+"\nYour WhatsApp alert connection is working. This is a test message.";
  const duration=(row:AlertMailRow)=>Math.max(0,Math.floor(((row.resolvedAt?Date.parse(row.resolvedAt):message.generatedAt.getTime())-Date.parse(row.startedAt))/60000));
  const rows=[...message.rows].sort((a,b)=>duration(b)-duration(a)||a.screenName.localeCompare(b.screenName));
  const footer="\nPreview status measures image delivery, not physical player connectivity.";
  let text=header;
  for(const row of rows){
    const minutes=duration(row),elapsed=minutes<60?`${minutes}m`:`${Math.floor(minutes/60)}h ${minutes%60}m`;
    const entry=`\n*${clean(row.screenName)}*\n${clean([row.locationName,row.regionName,row.countryName].join(" / "))}\n${message.kind==="recovery"?"Outage lasted":"Unavailable for"}: ${elapsed}\nSince ${time(row.startedAt)}${row.resolvedAt&&message.kind==="recovery"?` · Recovered ${time(row.resolvedAt)}`:""}\n`;
    if(text.length+entry.length+footer.length>maxChatLength)return null;
    text+=entry;
  }
  return text+footer;
}
export function whatsAppDocumentCaption(message:WhatsAppMessage){
  const title={ test:"WhatsApp PDF test", manual:"Current unavailable previews - manual report", unavailable:"Preview unavailable", recovery:"Previews recovered" }[message.kind];
  const count=message.kind==="test"?"":` - ${message.rows.length} ${message.rows.length===1?"screen":"screens"}`;
  return `*${activeClientName()} Screen Control*\n${title}${count}\nGenerated ${time(message.generatedAt.toISOString())} GST (UTC+4)\n${message.kind==="test"?"Sample PDF attached. No real outage is reported.":"Full screen details are in the attached PDF."}`;
}
function failedToConnect(cause: unknown): boolean {
  const { code, syscall } = (cause as NodeJS.ErrnoException | null) ?? {};
  return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(code ?? "")
    || (syscall === "connect" && ["ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT"].includes(code ?? ""));
}
export async function sendWhatsAppMessage(message:WhatsAppMessage):Promise<{providerId:string|null}>{
  const credentials=clientIntegrations().whatsapp, sender=whatsAppSender(credentials);if(!sender.configured||!sender.instance)throw new WhatsAppSendError("configuration");
  const override=process.env.ULTRAMSG_TEST_ORIGIN;
  const origin=override&&/^http:\/\/127\.0\.0\.1:\d+$/.test(override)?override:"https://api.ultramsg.com";
  const chat=message.kind==="recovery"?whatsAppMessageText(message):null;
  const endpoint=chat!==null?"chat":"document";
  let fields:Record<string,string>;
  if(chat!==null)fields={body:chat};
  else{
    let bytes:Buffer;
    const test=message.kind==="test";
    const sample:AlertMailRow={screenName:"Sample preview - test only",locationName:"Example location",regionName:"Example region",countryName:"Example country",startedAt:new Date(message.generatedAt.getTime()-20*60000).toISOString(),lastCheckedAt:message.generatedAt.toISOString(),resolvedAt:null};
    try{bytes=await renderWhatsAppAlertPdf({kind:message.kind,rows:test?[sample]:message.rows,generatedAt:message.generatedAt});}
    catch{throw new WhatsAppSendError("pdf");}
    const stamp=new Date(message.generatedAt.getTime()+4*60*60000).toISOString().slice(0,16).replace("T","-").replace(":","");
    const label={ test:"whatsapp-test", manual:"preview-manual", unavailable:"preview-alert", recovery:"preview-recovery" }[message.kind];
    const reference=message.referenceId.replace(/[^a-zA-Z0-9]/g,"").slice(0,8)||"report";
    const clientName = activeClientName().normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").slice(0, 56).replace(/^-|-$/g, "") || activeClientId();
    fields={filename:`${clientName}-${label}-${stamp}-${reference}-GST.pdf`,document:bytes.toString("base64"),caption:whatsAppDocumentCaption(message)};
  }
  const body=new URLSearchParams({token:credentials!.token!.trim(),to:message.recipient,...fields,priority:"1",referenceId:message.referenceId});
  let response:Response;
  try{response=await fetch(`${origin}/${sender.instance}/messages/${endpoint}`,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body,redirect:"error",signal:AbortSignal.timeout(endpoint==="document"?30000:10000)});}
  catch(error){
    const cause = (error as Error | null)?.cause;
    // Node can group failed connections to multiple addresses. Retry only when every attempt failed before sending.
    const connectionFailed = cause instanceof AggregateError
      ? cause.errors.length > 0 && cause.errors.every(failedToConnect)
      : failedToConnect(cause);
    throw new WhatsAppSendError(connectionFailed?"connection":"uncertain",!connectionFailed);
  }
  if(!response.ok){await response.body?.cancel().catch(()=>{});throw new WhatsAppSendError(response.status>=500?"uncertain":"rejected",response.status>=500);}
  let result:{sent?:unknown;id?:unknown;error?:unknown};
  try{
    if(!response.body)throw new Error();
    const reader=response.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});let content="",bytes=0;
    try{for(;;){const chunk=await reader.read();if(chunk.done)break;bytes+=chunk.value.byteLength;if(bytes>65536){await reader.cancel();throw new Error();}content+=decoder.decode(chunk.value,{stream:true});}content+=decoder.decode();}
    finally{void reader.cancel().catch(()=>{});reader.releaseLock();}
    result=JSON.parse(content);if(!result||typeof result!=="object"||Array.isArray(result))throw new Error();
  }catch{throw new WhatsAppSendError("uncertain",true);}
  const sent = result.sent === true || result.sent === "true";
  // Contradictory acceptance and error signals may mean the message was delivered.
  if (sent && result.error) throw new WhatsAppSendError("uncertain", true);
  if(result.error||result.sent===false||result.sent==="false")throw new WhatsAppSendError("rejected");
  if(!sent)throw new WhatsAppSendError("uncertain",true);
  const id=typeof result.id==="string"||typeof result.id==="number"?String(result.id):null;
  if(id!==null&&(!id.isWellFormed()||/[\u0000-\u001f\u007f]/.test(id)))throw new WhatsAppSendError("uncertain",true);
  const providerId=id?.slice(0,100)??null;
  // Truncating an otherwise valid ID must preserve complete Unicode characters.
  return {providerId:providerId!==null&&!providerId.isWellFormed()?providerId.slice(0,-1):providerId};
}
