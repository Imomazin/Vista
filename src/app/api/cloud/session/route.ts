import {requestLimit} from '@/lib/rate-limit';
import {canCreateInvitedAccount,claimInvitedAccount} from '@/lib/customer-invitations';
import {NextResponse} from 'next/server';
import {cloudConfig,CloudError,requireSameOrigin,readJson,provider,authenticated,sessionCookie} from '@/lib/cloud';
export const dynamic='force-dynamic';
function error(e:unknown){return NextResponse.json({error:e instanceof CloudError?e.message:'Cloud service unavailable.'},{status:e instanceof CloudError?e.status:503,headers:{'Cache-Control':'no-store'}});}
async function requireOrganisationMembership(token:string,userId:unknown){
 if(typeof userId!=='string'||!userId)throw new CloudError('A verified account is required.',401);
 const memberships=await provider('/rest/v1/vista_memberships?select=organisation_id&user_id=eq.'+encodeURIComponent(userId),{},token);
 if((!Array.isArray(memberships)||!memberships.length)&&!(await claimInvitedAccount(userId)))throw new CloudError('This account has no VisTa organisation membership.',403);
}
function signedIn(token:string,maxAge=3600){
 const response=NextResponse.json({signedIn:true},{headers:{'Cache-Control':'no-store'}});
 response.cookies.set(sessionCookie,token,{httpOnly:true,secure:true,sameSite:'strict',path:'/',maxAge});
 return response;
}

export async function GET(request:Request){try{if(!cloudConfig())return NextResponse.json({configured:false,authenticated:false},{headers:{'Cache-Control':'no-store'}});const {token,user}=await authenticated(request);const memberships=await provider('/rest/v1/vista_memberships?select=organisation_id,role,vista_organisations(name)',{},token);return NextResponse.json({configured:true,authenticated:true,email:user.email,memberships},{headers:{'Cache-Control':'no-store'}});}catch(e){if(e instanceof CloudError&&e.status===401)return NextResponse.json({configured:true,authenticated:false},{headers:{'Cache-Control':'no-store'}});return error(e);}}
export async function POST(request:Request){try{requireSameOrigin(request);const body=await readJson(request,4800);if(body.action==='logout'){const response=NextResponse.json({signedOut:true});response.cookies.set(sessionCookie,'',{httpOnly:true,secure:true,sameSite:'strict',path:'/',maxAge:0});return response;}
 const limit=await requestLimit(request,'sign-in',8,600);if(!limit.allowed)throw new CloudError('Sign-in request limit reached. Try again later.',429);
 if(body.action==='accept-link'){
  if(typeof body.accessToken!=='string'||body.accessToken.length<100||body.accessToken.length>4000)throw new CloudError('The email sign-in link is invalid or expired.',401);
  const token=body.accessToken;
  const user=await provider('/auth/v1/user',{},token);
  if(typeof user?.id!=='string'||!user.email_confirmed_at)throw new CloudError('This email address has not been verified.',401);
  await requireOrganisationMembership(token,user.id);
  return signedIn(token);
 }
 if(typeof body.email!=='string'||body.email.length>254||!/^\S+@\S+\.\S+$/.test(body.email))throw new CloudError('Enter a valid email address.');
 if(body.action==='request-code'){const redirect=new URL('/auth/callback',request.url);await provider('/auth/v1/otp?redirect_to='+encodeURIComponent(redirect.href),{method:'POST',body:JSON.stringify({email:body.email,create_user:await canCreateInvitedAccount(body.email)})});return NextResponse.json({message:'If this account is eligible, a sign-in email has been sent. Open its secure link, or enter its six-digit code if one is shown.'});}
 if(body.action!=='verify'||typeof body.code!=='string'||!/^\d{6,10}$/.test(body.code))throw new CloudError('Enter the sign-in code.');
 const session=await provider('/auth/v1/verify',{method:'POST',body:JSON.stringify({email:body.email,token:body.code,type:'email'})});
 if(typeof session?.access_token!=='string'||session.access_token.length<100||session.access_token.length>4000||!session?.user?.email_confirmed_at)throw new CloudError('Sign-in could not be verified.',401);
 await requireOrganisationMembership(session.access_token,session.user.id);
 return signedIn(session.access_token,Math.max(1,Math.min(3600,Number(session.expires_in)||3600)));
 }catch(e){return error(e);}}
