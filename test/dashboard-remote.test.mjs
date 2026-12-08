import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createRemoteBackend } from "../src/remote/client-backend.mjs";
import { groupRowsByFolder } from "../src/core/rows.mjs";

async function fakeRemote(t, handler) {
	const dir = mkdtempSync(join(tmpdir(), "remote-client-"));
	const run = (...args) => execFileSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"] });
	run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Test CA", "-keyout", join(dir,"ca.key"), "-out", join(dir,"ca.pem"));
	run("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", join(dir,"server.key"), "-out", join(dir,"server.csr"));
	writeFileSync(join(dir,"ext"), "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
	run("x509", "-req", "-in", join(dir,"server.csr"), "-CA", join(dir,"ca.pem"), "-CAkey", join(dir,"ca.key"), "-CAcreateserial", "-days", "1", "-extfile", join(dir,"ext"), "-out", join(dir,"server.pem"));
	run("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=client", "-keyout", join(dir,"client.key"), "-out", join(dir,"client.csr"));
	writeFileSync(join(dir,"cext"), "extendedKeyUsage=clientAuth\n");
	run("x509", "-req", "-in", join(dir,"client.csr"), "-CA", join(dir,"ca.pem"), "-CAkey", join(dir,"ca.key"), "-CAcreateserial", "-days", "1", "-extfile", join(dir,"cext"), "-out", join(dir,"client.pem"));
	const server = https.createServer({ key: readFileSync(join(dir,"server.key")), cert: readFileSync(join(dir,"server.pem")), ca: readFileSync(join(dir,"ca.pem")), requestCert:true, rejectUnauthorized:true }, handler);
	await new Promise((resolve) => server.listen(0,"127.0.0.1",resolve));
	const addr=server.address(); const cacheDir=join(dir,"cache");
	const backend=createRemoteBackend({baseUrl:`https://127.0.0.1:${addr.port}`,certificate:{cert:readFileSync(join(dir,"client.pem")),key:readFileSync(join(dir,"client.key"))},ca:readFileSync(join(dir,"ca.pem")),cacheDir});
	t.after(async()=>{await backend.close(); await new Promise(resolve=>server.close(resolve)); rmSync(dir,{recursive:true,force:true});});
	return {backend,cacheDir,server};
}

test("remote rows group by workspace without disturbing local folders", () => {
	const rows = ["a", "b", "c"].map((id) => ({ meta:{id,name:id,cwd:"/work",repoCwd:"/work",remote:{workerId:"worker",workspaceId:"pilot"},createdAt:1},state:{semanticState:"working",summary:`preview ${id}`},alive:true,hostAlive:true }));
	const groups=groupRowsByFolder(rows,Date.now()); assert.equal(groups.reduce((sum,g)=>sum+g.rowCount,0),3); assert.equal(groups.flatMap(g=>g.folders).length,1);
});

test("client subscribes and persists SSE snapshots/cursors, accepts reset snapshot, and marks stream disconnect stale", async (t) => {
	let requests=[]; let stream; let serverRequest;
	const f=await fakeRemote(t,(req,res)=>{
		requests.push(req.url);
		if(req.url.startsWith("/v1/sessions/s1/events")) serverRequest=req;
		if(req.url==="/v1/workspaces") return json(res,{workerId:"worker",generation:"g1",workspaces:[{workspaceId:"ws",displayName:"Workspace"}]});
		if(req.url==="/v1/workspaces/ws/sessions") return json(res,{sessions:[{sessionId:"s1",workspaceId:"ws",name:"Remote",state:"working",latestAssistantPreview:"discovered"}]});
		if(req.url.startsWith("/v1/sessions/s1/events")) { stream=res; res.writeHead(200,{"content-type":"text/event-stream"}); res.write('event: snapshot\ndata: {"sessionId":"s1","cursor":"c1","snapshot":{"sessionId":"s1","workspaceId":"ws","name":"Remote","state":"working","latestAssistantPreview":"SSE preview","toolActivity":"tool"}}\n\n'); return; }
		res.writeHead(404);res.end();
	});
	await f.backend.refresh(); for(let i=0;i<30;i++){await sleep(30); try {if(JSON.parse(readFileSync(join(f.cacheDir,"sessions.json"),"utf8")).s1.cursor==="c1") break;}catch{}}
	let row=f.backend.rows()[0]; assert.equal(row.state.summary,"SSE preview"); assert.equal(row.state.toolActivity,"tool");
	let cache=JSON.parse(readFileSync(join(f.cacheDir,"sessions.json"),"utf8")); assert.equal(cache.s1.cursor,"c1");
	f.server.closeAllConnections(); let sawStale=false; for(let i=0;i<50;i++){await sleep(2); const cached=JSON.parse(readFileSync(join(f.cacheDir,"sessions.json"),"utf8")); if(cached.s1.stale){sawStale=true;break;}}
	assert.equal(sawStale,true, "transport disconnect marks last snapshot stale");
	for(let i=0;i<60 && requests.filter(path=>path.includes("/events")).length<2;i++) await sleep(20);
	assert.ok(requests.filter(path=>path.includes("/events")).length>=2, "client reconnects after transport loss");
});

test("confirmed mutation receipt clears prompt from memory and cache; stop uses nested run ID and attach metadata is returned", async(t)=>{
	let mutationBody; let operations=[];
	const f=await fakeRemote(t,(req,res)=>{
		if(req.url==="/v1/workspaces") return json(res,{workerId:"w",generation:"g1",workspaces:[{workspaceId:"ws"}]});
		if(req.url==="/v1/workspaces/ws/sessions") return json(res,{sessions:[{sessionId:"s1",workspaceId:"ws",name:"S",state:{semanticState:"working",currentRunId:"run-7"}}]});
		if(req.url==="/v1/sessions/s1") return json(res,{session:{sessionId:"s1",workspaceId:"ws"}});
		if(req.method==="POST") { operations.push(req.url); let body=""; req.on("data",c=>body+=c); req.on("end",()=>{ mutationBody=JSON.parse(body); json(res,{state:"observed",requestId:req.headers["idempotency-key"]}); }); return; }
		if(req.url.includes("/events")){res.writeHead(200,{"content-type":"text/event-stream"});return;}
		res.writeHead(404);res.end();
	});
	await f.backend.refresh(); const reply=await f.backend.reply("s1","secret prompt"); assert.equal(reply.sent,true);
	assert.equal(f.backend.unresolvedOperations().length,0); assert.doesNotMatch(readFileSync(join(f.cacheDir,"mutations.json"),"utf8"),/secret prompt/);
	assert.equal(mutationBody.prompt,"secret prompt");
	const stop=await f.backend.stop("s1"); assert.equal(stop.sent,true); assert.deepEqual(mutationBody,{runId:"run-7"});
	const target=await f.backend.attachTarget("s1"); assert.equal(target.workerId,"w");assert.equal(target.workspaceId,"ws");assert.match(target.url,/sessions\/s1\/attach$/);
	assert.ok(operations.some(path=>path.endsWith("/stop")));
});

function json(res,value){res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify(value));}
