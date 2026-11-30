import {env} from 'cloudflare:workers';
import {getChatGPTUser} from '@/app/chatgpt-auth';
import {getAuthUser, isSuperAdminEmail} from '@/lib/auth-server';
import {z} from 'zod';
export function db(){if(!env.DB)throw new Error('Database unavailable');return env.DB}
export function bucket(){if(!env.BUCKET)throw new Error('Resume storage unavailable');return env.BUCKET}
export function json(data:unknown,status=200){return Response.json(data,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}})}
export async function user(){
  const appUser = await getAuthUser();
  if (appUser) {
    const isSuper = isSuperAdminEmail(appUser.email);
    return {
      userId: appUser.id,
      displayName: appUser.name,
      email: appUser.email,
      fullName: appUser.name,
      role: isSuper ? 'admin' : appUser.role
    };
  }
  const u=await getChatGPTUser();
  if(!u)throw new ApiError('Please sign in to continue.',401);
  const dbUser = await db().prepare('SELECT role FROM users WHERE id = ? OR email = ?').bind(u.userId, u.email).first<{ role: string }>();
  const isSuper = isSuperAdminEmail(u.email);
  const verifiedRole: 'admin' | 'recruiter' | 'candidate' = isSuper ? 'admin' : (dbUser?.role === 'admin' ? 'admin' : (dbUser?.role === 'recruiter' ? 'recruiter' : 'candidate'));
  return { ...u, role: verifiedRole };
}
export class ApiError extends Error{constructor(message:string,public status=400){super(message)}}
export function sameOrigin(r: Request) {
  const origin = r.headers.get('origin');
  const secFetchSite = r.headers.get('sec-fetch-site');

  // If no Origin header is present (same-origin navigation or internal clients)
  if (!origin) {
    if (secFetchSite === 'cross-site') {
      throw new ApiError('Cross-site request is not permitted.', 403);
    }
    return;
  }

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    throw new ApiError('Invalid request origin.', 400);
  }

  // 1. Exact match with internal request URL origin
  try {
    const reqUrl = new URL(r.url);
    if (originUrl.origin === reqUrl.origin) return;
  } catch {}

  // 2. Check Host and X-Forwarded-Host headers (vital behind reverse proxies like Nginx/Docker)
  const forwardedHost = r.headers.get('x-forwarded-host');
  const hostHeader = r.headers.get('host');
  const candidateHosts = [
    ...(forwardedHost ? forwardedHost.split(',').map(h => h.trim().toLowerCase()) : []),
    ...(hostHeader ? hostHeader.split(',').map(h => h.trim().toLowerCase()) : [])
  ];

  const originHost = originUrl.host.toLowerCase();
  const originHostname = originUrl.hostname.toLowerCase();

  for (const candidate of candidateHosts) {
    if (candidate === originHost || candidate === originHostname) {
      return;
    }
  }

  // 3. Localhost / Loopback equivalence (e.g. localhost:5173 vs 127.0.0.1:5173)
  const isOriginLocal = originHostname === 'localhost' || originHostname === '127.0.0.1' || originHostname === '0.0.0.0';
  let isReqLocal = false;
  try {
    const reqHostname = new URL(r.url).hostname.toLowerCase();
    isReqLocal = reqHostname === 'localhost' || reqHostname === '127.0.0.1' || reqHostname === '0.0.0.0';
  } catch {}

  if (!isReqLocal) {
    isReqLocal = candidateHosts.some(h =>
      h.startsWith('localhost') || h.startsWith('127.0.0.1') || h.startsWith('0.0.0.0')
    );
  }

  if (isOriginLocal && (isReqLocal || candidateHosts.length === 0)) {
    return;
  }

  // 4. Configured production domains
  const allowedDomains = [
    'hireeaseservices.in',
    'www.hireeaseservices.in',
    'hireease.com',
    'www.hireease.com'
  ];

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL;
  if (appUrl) {
    try {
      allowedDomains.push(new URL(appUrl).hostname.toLowerCase());
    } catch {}
  }

  if (allowedDomains.some(d => originHostname === d || originHostname.endsWith(`.${d}`))) {
    return;
  }

  // Otherwise, reject unauthorized cross-origin request
  throw new ApiError('Request origin is not permitted.', 403);
}
export async function body(r:Request){sameOrigin(r);if(!r.headers.get('content-type')?.includes('application/json'))throw new ApiError('Send a JSON request.',415);const t=await r.text();if(t.length>40000)throw new ApiError('This request is too large.',413);try{return JSON.parse(t)}catch{throw new ApiError('Invalid request.')}}
export async function staffUser(){
  const u=await user();
  if (u.role === 'admin' || u.role === 'recruiter' || isSuperAdminEmail(u.email)) return u;
  const s=await db().prepare('SELECT user_id FROM staff WHERE user_id = ? OR id = ?').bind(u.userId,'owner').first<{user_id:string}>();
  if(!s)throw new ApiError('Recruiter access is required.',403);
  return u;
}
export async function isStaff(id:string){
  const u = await db().prepare('SELECT email, role FROM users WHERE id = ?').bind(id).first<{email?: string; role:string}>();
  if (u?.role === 'admin' || u?.role === 'recruiter' || (u?.email && isSuperAdminEmail(u.email))) return true;
  const s=await db().prepare('SELECT user_id FROM staff WHERE user_id = ? OR id = ?').bind(id,'owner').first<{user_id:string}>();
  return !!s;
}
export function fail(e:unknown){if(e instanceof ApiError)return json({error:e.message},e.status);if(e instanceof z.ZodError)return json({error:e.issues[0]?.message||'Please check the information you entered.'},400);console.error('HireEase request failed',e instanceof Error?e.message:'Storage error');return json({error:'This service is temporarily unavailable. Please try again.'},503)}
export const profileSchema=z.object({name:z.string().trim().min(2,'Enter your full name.').max(120),address:z.string().trim().min(3,'Enter your address.').max(500),city:z.string().trim().min(2,'Enter your city.').max(120),country:z.string().trim().min(2,'Enter your country.').max(120),education:z.string().trim().min(2,'Enter your education.').max(200),institution:z.string().trim().min(2,'Enter your institution.').max(200),graduationYear:z.string().regex(/^(19|20|21)\d{2}$/,'Enter a four-digit graduation year.'),skills:z.array(z.string().trim().min(2).max(100)).min(1,'Add at least one skill.').max(30),experience:z.string().trim().min(10,'Tell us a little about your experience.').max(5000),consent:z.literal(true,{errorMap:()=>({message:'Please agree to profile processing.'})})});

export function parseSafeJsonArray(val: any): string[] {
  if (Array.isArray(val)) return val.map(String);
  if (!val) return [];
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map(String);
      } catch {}
    }
    return trimmed.split(',').map(s => s.trim()).filter(Boolean);
  }
  return [];
}

export function publicProfile(p: any) {
  if (!p) return null as any;
  const resumeKey = p.resume_key || p.resumeKey;
  const resumeUrl = p.resumeUrl || (resumeKey ? (resumeKey.startsWith('http') || resumeKey.startsWith('/') ? resumeKey : '/' + resumeKey) : null);
  return {
    userId: p.user_id || p.userId || '',
    email: p.email || '',
    name: p.name || 'Candidate',
    address: p.address || '',
    city: p.city || '',
    country: p.country || '',
    education: p.education || '',
    institution: p.institution || '',
    graduationYear: p.graduation_year || p.graduationYear || '',
    skills: parseSafeJsonArray(p.skills),
    experience: p.experience || '',
    resumeName: p.resume_name || p.resumeName || '',
    resumeUrl,
    hasResume: !!(resumeKey || resumeUrl || p.hasResume),
    updatedAt: p.updated_at || p.updatedAt || new Date().toISOString()
  };
}

export function jobRow(j: any) {
  return {
    id: j.id,
    title: j.title,
    company: j.company,
    category: j.category,
    location: j.location,
    type: j.type,
    experience: j.experience,
    compensation: j.compensation,
    description: j.description,
    skills: parseSafeJsonArray(j.skills),
    responsibilities: parseSafeJsonArray(j.responsibilities),
    isSample: false,
    status: j.status,
    createdAt: j.created_at || j.createdAt,
    externalUrl: j.external_url || j.externalUrl || null
  };
}

export const jobSchema=z.object({title:z.string().trim().min(3).max(150),company:z.string().trim().min(2).max(150),category:z.string().trim().min(2).max(100),location:z.string().trim().min(2).max(150),type:z.enum(['Contract','Full-time','Part-time','Freelance']),experience:z.string().trim().min(2).max(200),compensation:z.string().trim().min(2).max(200),description:z.string().trim().min(20).max(3000),skills:z.array(z.string().trim().min(2).max(100)).min(1).max(20),responsibilities:z.array(z.string().trim().min(5).max(500)).min(1).max(15),status:z.enum(['open','closed']).default('open')});
export function setupKey(){return (env as unknown as {ADMIN_SETUP_KEY?:string}).ADMIN_SETUP_KEY}
