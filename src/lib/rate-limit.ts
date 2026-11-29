import {createHmac,randomBytes} from 'node:crypto';
import {CloudError,cloudConfig} from './cloud';
const localSecret=randomBytes(32).toString('hex');
const counters=new Map<string,{count:number;until:number}>();
export function localLimit(key:string,limit:number,windowMs:number,now=Date.now()){
 for(const [k,v] of counters)if(v.until<=now)counters.delete(k);
 const old=counters.get(key);if(!old&&counters.size>=5000)throw new CloudError('Request capacity reached. Try again later.',429);
 const entry=old||{count:0,until:now+windowMs};entry.count++;counters.set(key,entry);return {allowed:entry.count<=limit,retryAfter:Math.max(1,Math.ceil((entry.until-now)/1000)),mode:'process-local' as const};
}
export function redisConfig(){const url=process.env.VISTA_RATE_LIMIT_URL,token=process.env.VISTA_RATE_LIMIT_TOKEN,salt=process.env.VISTA_RATE_LIMIT_SALT;if(!url&&!token&&!salt)return null;if(!url||!token||!salt||salt.length<32)throw new CloudError('Request protection configuration is incomplete.',503);const u=new URL(url);if(u.protocol!=='https:'||!u.hostname.endsWith('.upstash.io')||u.username||u.password||u.port||u.pathname!=='/'||u.search||u.hash)throw new CloudError('Request protection configuration needs review.',503);return {url:u.origin,token,salt};}
/** Native database counters, deliberately enabled only after the migration and service key are verified. */
async function nativeLimit(request:Request,scope:string,limit:number,windowSeconds:number,fetcher:typeof fetch){
 const config=cloudConfig();
 const service=process.env.VISTA_SUPABASE_SERVICE_ROLE_KEY||process.env.VISTA_JOB_WORKER_KEY;
 const salt=process.env.VISTA_RATE_LIMIT_SALT;
 if(!config||!service||(salt!==undefined&&salt.length<32))throw new CloudError('Request protection configuration is incomplete.',503);
 // Separate a purpose-specific hashing key from the credential; never store the raw address or credential.
 const hashKey=salt||createHmac('sha256',service).update('vista/rate-limit/key/v1').digest();
 const digest=createHmac('sha256',hashKey).update(scope+'\0'+(request.headers.get('x-real-ip')||'shared-unknown-client')).digest('hex');
 try{
  const response=await fetcher(config.url+'/rest/v1/rpc/vista_take_request_limit',{method:'POST',headers:{apikey:config.key,Authorization:'Bearer '+service,'Content-Type':'application/json'},body:JSON.stringify({p_key:digest,p_window_seconds:windowSeconds}),signal:AbortSignal.timeout(5000),cache:'no-store'});
  if(!response.ok)throw Error();
  const rows=await response.json();
  const row=Array.isArray(rows)&&rows.length===1?rows[0]:null;
  if(!row||!Number.isSafeInteger(row.hits)||row.hits<1||!Number.isSafeInteger(row.retry_after)||row.retry_after<1||row.retry_after>windowSeconds)throw Error();
  return {allowed:row.hits<=limit,retryAfter:row.retry_after,mode:'durable' as const};
 }catch{throw new CloudError('Request protection is temporarily unavailable. Try again later.',503);}
}
/** One atomic counter + expiry. No raw IP or email stored in the provider. */
export async function requestLimit(request:Request,scope:string,limit=10,windowSeconds=600,fetcher:typeof fetch=fetch){
 if(process.env.VISTA_RATE_LIMIT_MODE==='supabase')return nativeLimit(request,scope,limit,windowSeconds,fetcher);
 const config=redisConfig();const ip=request.headers.get('x-real-ip')||'shared-unknown-client';const digest=createHmac('sha256',config?.salt||localSecret).update(scope+'\0'+ip).digest('hex');const key='vista:limit:'+scope+':'+digest;
 if(!config){if(process.env.VISTA_REQUIRE_DURABLE_LIMITS==='1')throw new CloudError('Durable request protection is not configured.',503);return localLimit(key,limit,windowSeconds*1000);}
 const script="local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]); end; return {n,redis.call('TTL',KEYS[1])}";
 try{const response=await fetcher(config.url,{method:'POST',headers:{Authorization:'Bearer '+config.token,'Content-Type':'application/json'},body:JSON.stringify(['EVAL',script,'1',key,String(windowSeconds)]),signal:AbortSignal.timeout(3000),cache:'no-store'});if(!response.ok)throw Error();const data=await response.json();if(data.error||!Array.isArray(data.result)||!data.result.every((n:unknown)=>typeof n==='number')||data.result[1]<0)throw Error();return {allowed:data.result[0]<=limit,retryAfter:Math.max(1,data.result[1]),mode:'durable' as const};}catch{throw new CloudError('Request protection is temporarily unavailable. Try again later.',503);}
}
