import {NextResponse} from "next/server";
import {CloudError} from "@/lib/cloud";
import {sandboxConfig,verifiedTestEvent} from "@/lib/stripe-sandbox";
export const runtime="nodejs";
export const dynamic="force-dynamic";
// Verification-only sandbox endpoint. No subscription fulfillment, database writes or entitlement changes.
export async function POST(request:Request){
 const headers={"Cache-Control":"no-store"};
 try{
  sandboxConfig();
  const max=512000,reader=request.body?.getReader();
  if(!reader||Number(request.headers.get("content-length"))>max)throw new CloudError("Invalid webhook body.",413);
  const chunks:Uint8Array[]=[];let size=0;
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>max){await reader.cancel();throw new CloudError("Webhook body too large.",413);}chunks.push(value);}
  const event=verifiedTestEvent(Buffer.concat(chunks),request.headers.get("stripe-signature"));
  console.info(JSON.stringify({event:"vista.stripe.sandbox",stripeEventId:event.id,type:event.type}));
  return NextResponse.json({received:true,testMode:true,fulfillment:false},{headers});
 }catch(e){return NextResponse.json({error:e instanceof CloudError?e.message:"Webhook unavailable."},{status:e instanceof CloudError?e.status:502,headers});}
}
