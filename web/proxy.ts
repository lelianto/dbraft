import { NextRequest, NextResponse } from "next/server";
import {dbraftEnv} from "./lib/env";
import {databaseBrands, databaseLogoPath} from "./lib/database-brands";
import {contextPreview} from "./lib/project-links";
import {googleSubject} from "./lib/google-workspace-auth";
import {googleWorkspaces} from "./lib/workspace-context";
// Static project information with no workspace data. Public even when the landing page is off.
const publicPaths = new Set(["/changelog", "/llms.txt", "/brand/dbraft-logo.svg", "/brand/dbraft-logo-dark.svg",
 "/brand/dbraft-preview.png", "/.well-known/agent-card.json", "/.well-known/dbraft.json", "/.well-known/mcp.json", "/.well-known/security.txt"]);
const publicLandingPaths = new Set(["/", contextPreview, ...databaseBrands.map(({file}) => databaseLogoPath(file))]);
async function equal(a:string,b:string){
 const enc=new TextEncoder();
 const [x,y]=await Promise.all([crypto.subtle.digest("SHA-256",enc.encode(a)),crypto.subtle.digest("SHA-256",enc.encode(b))]);
 let diff=0;const u=new Uint8Array(x),v=new Uint8Array(y);
 for(let i=0;i<u.length;i++)diff|=u[i]^v[i];
 return diff===0;
}
export async function proxy(req:NextRequest){
 if(["GET","HEAD"].includes(req.method) && req.nextUrl.pathname==="/api/health")
  return NextResponse.next({headers:{"Cache-Control":"no-store"}});
 if(["GET","HEAD"].includes(req.method) && publicPaths.has(req.nextUrl.pathname))return NextResponse.next();
 if(["GET","HEAD"].includes(req.method) && req.nextUrl.pathname==="/.well-known/llms.txt")
  return NextResponse.redirect(new URL("/llms.txt",req.url),308);
 if(req.method==="POST" && req.nextUrl.pathname==="/api/a2a")return NextResponse.next();
 if(dbraftEnv("PUBLIC_LANDING")==="1" && ["GET","HEAD"].includes(req.method) &&
    publicLandingPaths.has(req.nextUrl.pathname))return NextResponse.next();
 if(googleWorkspaces()){
  if(req.nextUrl.pathname.startsWith("/api/delivery/")) return new NextResponse(null,{status:404});
  if(await googleSubject(req.headers))return NextResponse.next({headers:{"Cache-Control":"private, no-store"}});
  return new NextResponse("Google authentication required",{status:401,headers:{"Cache-Control":"no-store"}});
 }
 if(req.method==="POST" && /^\/api\/delivery\/managed-[a-f0-9-]{36}$/.test(req.nextUrl.pathname))return NextResponse.next();
 const password=dbraftEnv("DASHBOARD_PASSWORD", "DASHBOARD_PASSWORD");
 if(!password || password.length<32)return new NextResponse("Dashboard not configured",{status:503});
 const expected="Basic "+btoa("admin:"+password);
 if(!await equal(req.headers.get("authorization")||"",expected))
 return new NextResponse("Authentication required",{status:401,headers:{"WWW-Authenticate":'Basic realm="DBRaft"',"Cache-Control":"no-store"}});
 return NextResponse.next();
}
export const config={matcher:["/((?!_next/static|_next/image|favicon.ico).*)"]};
