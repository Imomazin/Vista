/** Test-only Stripe transport. Live keys and live events are rejected independently of flags. */
import {createHmac,timingSafeEqual} from "node:crypto";
import {CloudError} from "./cloud";
import {vistaPlans,planTotal} from "./pricing-plans";
type Env=Record<string,string|undefined>;
const origin="https://vista.ambidexters.com";
export function sandboxConfig(env:Env=process.env){
 if(env.VISTA_STRIPE_TEST_ENABLED!=="1")throw new CloudError("Stripe sandbox is disabled.",503);
 const key=env.VISTA_STRIPE_TEST_SECRET_KEY||"",webhook=env.VISTA_STRIPE_TEST_WEBHOOK_SECRET||"";
 if(!/^(?:sk|rk)_test_[A-Za-z0-9_]+$/.test(key)||!/^whsec_[A-Za-z0-9_]+$/.test(webhook))throw new CloudError("Stripe test credentials are not configured.",503);
 return {key,webhook};
}
export function checkoutInput(input:unknown){
 if(!input||typeof input!=="object")throw new CloudError("Invalid checkout request.");
 const v=input as Record<string,unknown>,plan=vistaPlans.find(p=>p.id===v.plan),annual=v.cycle==="annual";
 if(!plan||(v.cycle!=="annual"&&v.cycle!=="monthly")||typeof v.attempt!=="string"||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v.attempt))throw new CloudError("Select a valid test plan and billing interval.");
 return {plan,annual,attempt:v.attempt};
}
export async function createSandboxCheckout(org:string,input:unknown,env:Env=process.env,fetcher:typeof fetch=fetch){
 const cfg=sandboxConfig(env),{plan,annual,attempt}=checkoutInput(input);
 const params=new URLSearchParams({
 mode:"subscription",success_url:origin+"/?stripe_test=returned",cancel_url:origin+"/?stripe_test=cancelled",
 client_reference_id:org,"metadata[vista_environment]":"sandbox","metadata[vista_plan]":plan.id,
 "subscription_data[metadata][vista_environment]":"sandbox",
 "line_items[0][quantity]":"1","line_items[0][price_data][currency]":"gbp",
 "line_items[0][price_data][product_data][name]":"VisTa "+plan.name.replace("VisTa ","")+" (TEST ONLY)",
 "line_items[0][price_data][unit_amount]":String(planTotal(plan,annual)*100),
 "line_items[0][price_data][recurring][interval]":annual?"year":"month",
 "payment_method_types[0]":"card"
 });
 try{
  const response=await fetcher("https://api.stripe.com/v1/checkout/sessions",{method:"POST",headers:{Authorization:"Bearer "+cfg.key,"Content-Type":"application/x-www-form-urlencoded","Idempotency-Key":"vista-test:"+org+":"+attempt},body:params,cache:"no-store",redirect:"error",signal:AbortSignal.timeout(12000)});
  if(!response.ok)throw Error();
  const result=await response.json();
  if(result.livemode!==false||typeof result.id!=="string"||!result.id.startsWith("cs_test_")||typeof result.url!=="string")throw Error();
  const url=new URL(result.url);
  if(url.protocol!=="https:"||url.hostname!=="checkout.stripe.com"||url.username||url.password||url.port)throw Error();
  return {url:url.href,testMode:true as const};
 }catch{throw new CloudError("Stripe sandbox could not create a test checkout.",502);}
}
export function verifiedTestEvent(body:Buffer,signature:string|null,env:Env=process.env,now=Date.now()){
 const {webhook}=sandboxConfig(env);
 if(!signature||signature.length>4096||body.length>512000)throw new CloudError("Invalid webhook signature.",400);
 const parts=signature.split(",").map(s=>s.trim()),times=parts.filter(s=>s.startsWith("t="));
 const timestamp=times[0]?.slice(2);
 if(times.length!==1||!timestamp||!/^\d{1,12}$/.test(timestamp)||Math.abs(Math.floor(now/1000)-Number(timestamp))>300)throw new CloudError("Invalid webhook signature.",400);
 const expected=createHmac("sha256",webhook).update(timestamp+".").update(body).digest();
 const valid=parts.filter(s=>/^v1=[a-f0-9]{64}$/i.test(s)).some(s=>timingSafeEqual(expected,Buffer.from(s.slice(3),"hex")));
 if(!valid)throw new CloudError("Invalid webhook signature.",400);
 let event;try{event=JSON.parse(body.toString("utf8"));}catch{throw new CloudError("Invalid webhook event.",400);}
 if(!event||event.livemode!==false||typeof event.id!=="string"||!/^evt_[A-Za-z0-9_]{1,128}$/.test(event.id)||typeof event.type!=="string"||!/^[a-z_.]{1,128}$/.test(event.type))throw new CloudError("Only signed test events are accepted.",400);
 return {id:event.id,type:event.type};
}
