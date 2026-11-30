import {NextResponse} from "next/server";
import {authenticated,CloudError,membership,organisationId,readJson,requireSameOrigin} from "@/lib/cloud";
import {requireProviderOwner} from "@/lib/external-integrations";
import {requestLimit} from "@/lib/rate-limit";
import {registerInvitation} from "@/lib/customer-invitations";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export async function POST(request:Request){
 const headers={"Cache-Control":"no-store"};
 try{
  requireSameOrigin(request);const {token,user}=await authenticated(request);
  const body=await readJson(request,2048),org=organisationId(body?.organisationId);
  const role=await membership(token,user.id,org);
  requireProviderOwner(org,role,process.env.VISTA_PROVIDER_ORGANISATION_ID);
  const limit=await requestLimit(request,"customer-invitations",10,3600);
  if(!limit.allowed)throw new CloudError("Invitation limit reached.",429);
  return NextResponse.json(await registerInvitation(body,user.id),{headers});
 }catch(e){return NextResponse.json({error:e instanceof CloudError?e.message:"Invitation could not be saved."},{status:e instanceof CloudError?e.status:502,headers});}
}
