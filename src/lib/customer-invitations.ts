import {CloudError,provider,organisationId} from "./cloud";
import {serviceKey} from "./intel/spider";
type Call=typeof provider;
export const invitationsEnabled=(env:Record<string,string|undefined>=process.env)=>env.VISTA_CUSTOMER_INVITATIONS_ENABLED==="1";
export function invitationEmail(value:unknown){
 const email=typeof value==="string"?value.trim().toLowerCase():"";
 if(email.length>254||!/^[a-z0-9.!#$%&\x27*+\/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email))throw new CloudError("Enter a valid customer email.");
 return email;
}
function key(){const value=serviceKey();if(!value)throw new CloudError("Customer provisioning is not configured.",503);return value;}
export async function canCreateInvitedAccount(email:string,call:Call=provider,env:Record<string,string|undefined>=process.env){
 if(!invitationsEnabled(env))return false;
 const rows=await call("/rest/v1/vista_customer_invitations?select=email&email=eq."+encodeURIComponent(invitationEmail(email))+"&revoked_at=is.null&claimed_at=is.null&expires_at=gt."+encodeURIComponent(new Date().toISOString())+"&limit=1",{},key());
 return Array.isArray(rows)&&rows.length===1;
}
export async function claimInvitedAccount(userId:string,call:Call=provider,env:Record<string,string|undefined>=process.env){
 if(!invitationsEnabled(env))return false;
 const id=await call("/rest/v1/rpc/vista_claim_customer_invitation",{method:"POST",body:JSON.stringify({p_user:organisationId(userId)})},key());
 return typeof id==="string"&&Boolean(organisationId(id));
}
export async function registerInvitation(input:unknown,actor:string,call:Call=provider){
 if(!invitationsEnabled())throw new CloudError("Customer invitations are disabled.",503);
 if(!input||typeof input!=="object")throw new CloudError("Invalid invitation.");
 const v=input as Record<string,unknown>,email=invitationEmail(v.email);
 if(v.action==="revoke"){
  const rows=await call("/rest/v1/vista_customer_invitations?email=eq."+encodeURIComponent(email)+"&claimed_at=is.null&revoked_at=is.null",{method:"PATCH",headers:{Prefer:"return=representation"},body:JSON.stringify({revoked_at:new Date().toISOString()})},key());
  if(!Array.isArray(rows)||rows.length!==1)throw new CloudError("No pending invitation can be revoked.",409);
  return {revoked:true};
 }
 if(v.action!=="create"||v.confirm!==true)throw new CloudError("Confirm the invitation before creating access.");
 const name=typeof v.name==="string"?v.name.trim():"";
 if(!name||name.length>160)throw new CloudError("Enter a valid organisation name.");
 // No upsert: existing, expired, revoked or claimed invitations cannot be silently replaced.
 const created=await call("/rest/v1/vista_customer_invitations",{method:"POST",headers:{Prefer:"return=representation"},body:JSON.stringify({email,organisation_name:name,invited_by:organisationId(actor)})},key());
 if(!Array.isArray(created)||created.length!==1||created[0].email!==email)throw new CloudError("Invitation could not be confirmed.",502);
 return {created:true,loginUrl:"https://vista.ambidexters.com/login",expiresInDays:7};
}
