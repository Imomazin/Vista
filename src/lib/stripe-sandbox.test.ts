import test from "node:test";
import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import {sandboxConfig,checkoutInput,createSandboxCheckout,verifiedTestEvent} from "./stripe-sandbox";
const env={VISTA_STRIPE_TEST_ENABLED:"1",VISTA_STRIPE_TEST_SECRET_KEY:"sk_test_fixture",VISTA_STRIPE_TEST_WEBHOOK_SECRET:"whsec_fixture"};
const attempt="aabbccdd-1122-4333-8444-556677889900";
const org="aabbccdd-1122-4333-8444-556677889901";
test("Sandbox rejects disabled mode, live keys, and unrecognised plans",()=>{
 assert.throws(()=>sandboxConfig({}),/disabled/);
 assert.throws(()=>sandboxConfig({...env,VISTA_STRIPE_TEST_SECRET_KEY:"sk_live_fixture"}),/test credentials/);
 assert.throws(()=>checkoutInput({plan:"invalid",cycle:"monthly",attempt}),/valid test plan/);
 assert.throws(()=>checkoutInput({plan:"basic",cycle:"annual",attempt:"bad"}),/valid test plan/);
});
test("Sandbox creates only subscription checkout with server-controlled test price and stable idempotency",async()=>{
 const result=await createSandboxCheckout(org,{plan:"standard",cycle:"annual",attempt,amount:1},env,(async(url:unknown,init:RequestInit)=>{
  assert.equal(url,"https://api.stripe.com/v1/checkout/sessions");const h=new Headers(init.headers);assert.equal(h.get("authorization"),"Bearer sk_test_fixture");assert.equal(h.get("idempotency-key"),"vista-test:"+org+":"+attempt);
  const form=new URLSearchParams(String(init.body));assert.equal(form.get("mode"),"subscription");assert.equal(form.get("line_items[0][price_data][unit_amount]"),"142800");assert.equal(form.get("line_items[0][price_data][recurring][interval]"),"year");assert.equal(form.get("client_reference_id"),org);
  return Response.json({id:"cs_test_example",url:"https://checkout.stripe.com/c/pay/cs_test_example",livemode:false});
 }) as typeof fetch);
 assert.equal(result.testMode,true);
 for(const response of [{id:"cs_live_example",url:"https://checkout.stripe.com/c/pay/x",livemode:true},{id:"cs_test_example",url:"https://checkout.stripe.com.evil.example/x",livemode:false}]){
  await assert.rejects(createSandboxCheckout(org,{plan:"basic",cycle:"monthly",attempt},env,(async()=>Response.json(response)) as typeof fetch),/could not create/);
 }
});
test("Webhook accepts only signed fresh sandbox events; no fulfillment is inferred",()=>{
 const now=1700000000000,t=Math.floor(now/1000);
 const body=Buffer.from(JSON.stringify({id:"evt_fixture",type:"checkout.session.completed",livemode:false,data:{object:{}}}));
 const sign=(b:Buffer,time:number)=>"t="+time+",v1="+createHmac("sha256",env.VISTA_STRIPE_TEST_WEBHOOK_SECRET).update(time+".").update(b).digest("hex");
 assert.deepEqual(verifiedTestEvent(body,sign(body,t),env,now),{id:"evt_fixture",type:"checkout.session.completed"});
 assert.throws(()=>verifiedTestEvent(body,sign(body,t-301),env,now),/signature/);
 assert.throws(()=>verifiedTestEvent(Buffer.from("{}"),sign(body,t),env,now),/signature/);
 const live=Buffer.from(JSON.stringify({id:"evt_fixture",type:"checkout.session.completed",livemode:true}));
 assert.throws(()=>verifiedTestEvent(live,sign(live,t),env,now),/test events/);
});
