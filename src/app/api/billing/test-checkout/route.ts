import {NextResponse} from "next/server";
import {authenticated,CloudError,membership,organisationId,readJson,requireSameOrigin} from "@/lib/cloud";
import {requireProviderOwner} from "@/lib/external-integrations";
import {requestLimit} from "@/lib/rate-limit";
import {createSandboxCheckout,sandboxConfig} from "@/lib/stripe-sandbox";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export async function POST(request:Request){
 const headers={"Cache-Control":"no-store"};
 try{
  requireSameOrigin(request);sandboxConfig();
  const {token,user}=await authenticated(request);const body=await readJson(request,2048);
  const org=organisationId(body?.organisationId);const role=await membership(token,user.id,org);
  requireProviderOwner(org,role,process.env.VISTA_PROVIDER_ORGANISATION_ID);
  const limit=await requestLimit(request,"stripe-test-checkout",5,600);
  if(!limit.allowed)return NextResponse.json({error:"Test checkout limit reached."},{status:429,headers:{...headers,"Retry-After":String(limit.retryAfter)}});
  return NextResponse.json(await createSandboxCheckout(org,body),{headers});
 }catch(e){return NextResponse.json({error:e instanceof CloudError?e.message:"Test checkout is unavailable."},{status:e instanceof CloudError?e.status:502,headers});}
}
