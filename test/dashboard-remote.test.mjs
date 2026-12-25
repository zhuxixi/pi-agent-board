import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createRemoteBackend, formatStateChangeError } from "../src/remote/client-backend.mjs";
import { groupRowsByFolder, rowView } from "../src/core/rows.mjs";
import {
	buildLaunchFields,
	buildLaunchWorkspaceChoices,
	expandPathWithHome,
	formatDisplayPath,
	HOST_UNIFIED_LAUNCH_TARGET,
	LOCAL_LAUNCH_DISPLAY_NAME,
	LOCAL_LAUNCH_TARGET,
	resolveLaunchTarget,
	selectLaunchWorkspaceTarget,
} from "../src/ui/dashboard-decisions.mjs";

const harness = fileURLToPath(new URL("../test-support/dashboard-remote-harness.ts", import.meta.url));
async function fakeRemote(t, handler, backendOpts = {}) {
	const dir=mkdtempSync(join(tmpdir(),"remote-client-")); const run=(...args)=>execFileSync("openssl",args,{stdio:["ignore","ignore","pipe"]});
	run("req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=Test CA","-keyout",join(dir,"ca.key"),"-out",join(dir,"ca.pem"));
	run("req","-newkey","rsa:2048","-nodes","-subj","/CN=localhost","-keyout",join(dir,"server.key"),"-out",join(dir,"server.csr"));
	writeFileSync(join(dir,"ext"),"subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
	run("x509","-req","-in",join(dir,"server.csr"),"-CA",join(dir,"ca.pem"),"-CAkey",join(dir,"ca.key"),"-CAcreateserial","-days","1","-extfile",join(dir,"ext"),"-out",join(dir,"server.pem"));
	run("req","-newkey","rsa:2048","-nodes","-subj","/CN=client","-keyout",join(dir,"client.key"),"-out",join(dir,"client.csr"));
	writeFileSync(join(dir,"cext"),"extendedKeyUsage=clientAuth\n");run("x509","-req","-in",join(dir,"client.csr"),"-CA",join(dir,"ca.pem"),"-CAkey",join(dir,"ca.key"),"-CAcreateserial","-days","1","-extfile",join(dir,"cext"),"-out",join(dir,"client.pem"));
	const server=https.createServer({key:readFileSync(join(dir,"server.key")),cert:readFileSync(join(dir,"server.pem")),ca:readFileSync(join(dir,"ca.pem")),requestCert:true,rejectUnauthorized:true},handler); await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
	const cacheDir=join(dir,"cache"),port=server.address().port;const backend=createRemoteBackend({baseUrl:`https://127.0.0.1:${port}`,certificate:{cert:readFileSync(join(dir,"client.pem")),key:readFileSync(join(dir,"client.key"))},ca:readFileSync(join(dir,"ca.pem")),cacheDir,...backendOpts});
	t.after(async()=>{await backend.close();await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});});return{backend,cacheDir,server,connection:{baseUrl:`https://127.0.0.1:${port}`,certificate:{cert:readFileSync(join(dir,"client.pem"),"utf8"),key:readFileSync(join(dir,"client.key"),"utf8")},ca:readFileSync(join(dir,"ca.pem"),"utf8")}};
}
test("remote workspace grouping",()=>{const rows=["a","b","c"].map(id=>({meta:{id,name:id,cwd:"/work",repoCwd:"/work",remote:{workerId:"worker",workspaceId:"pilot"},createdAt:1},state:{semanticState:"working",summary:`preview ${id}`},alive:true,hostAlive:true}));const groups=groupRowsByFolder(rows,Date.now());assert.equal(groups.reduce((sum,g)=>sum+g.rowCount,0),3);assert.equal(groups.flatMap(g=>g.folders).length,1);});
test("SSE heartbeat after c1 does not advance cursor and replay/reset recover",async t=>{let eventCount=0,requests=[],streamResponse;const f=await fakeRemote(t,(req,res)=>{requests.push(req.url);if(req.url==="/v1/workspaces")return json(res,{workerId:"w",generation:"g1",workspaces:[{workspaceId:"ws"}]});if(req.url==="/v1/sessions?includeArchived=true")return json(res,{sessions:[{sessionId:"s1",workspaceId:"ws",name:"S",state:"working"}]});if(req.url.startsWith("/v1/sessions/s1/events")){eventCount++;if(eventCount===2||eventCount===4){res.writeHead(503);res.end();return;}res.writeHead(200,{"content-type":"text/event-stream"});streamResponse=res;if(eventCount===1)res.write('event: snapshot\ndata: {"cursor":"c1","snapshot":{"sessionId":"s1","workspaceId":"ws","state":"working"}}\n\n');else if(eventCount===3)res.write('event: session_updated\ndata: {"cursor":"c2","snapshot":{"sessionId":"s1","workspaceId":"ws","state":"working"}}\n\n');else res.write('event: snapshot\ndata: {"cursor":"c3","snapshot":{"sessionId":"s1","workspaceId":"ws","state":"working"}}\n\n');return;}res.writeHead(404);res.end();});await f.backend.refresh();await waitFor(()=>readCache(f.cacheDir).s1?.cursor==="c1");streamResponse.write(': heartbeat\n\n');assert.equal(readCache(f.cacheDir).s1.cursor,"c1","post-c1 heartbeat leaves cursor unchanged");streamResponse.destroy();await waitFor(()=>eventCount>=3);assert.ok(requests.some(path=>path.includes("after=c1")));await waitFor(()=>readCache(f.cacheDir).s1?.cursor==="c2");streamResponse.destroy();await waitFor(()=>eventCount>=5);assert.ok(requests.some(path=>path.includes("after=c2")));await waitFor(()=>readCache(f.cacheDir).s1?.cursor==="c3");});
test("503 response marks a freshly listed session stale",async t=>{let eventCount=0,rejectEvents;const eventsMayFail=new Promise(resolve=>{rejectEvents=resolve;});const f=await fakeRemote(t,async(req,res)=>{if(req.url==="/v1/workspaces")return json(res,{workerId:"w",generation:"g1",workspaces:[{workspaceId:"ws"}]});if(req.url==="/v1/sessions?includeArchived=true")return json(res,{sessions:[{sessionId:"s1",workspaceId:"ws",name:"S",state:"working"}]});if(req.url.startsWith("/v1/sessions/s1/events")){eventCount++;await eventsMayFail;res.writeHead(503);res.end();return;}res.writeHead(404);res.end();});await f.backend.refresh();await waitFor(()=>eventCount>=1);assert.equal(f.backend.rows().find(row=>row.meta.id==="s1").stale,false,"session is fresh before the 503");assert.equal(readCache(f.cacheDir).s1.stale,false);rejectEvents();await waitFor(()=>readCache(f.cacheDir).s1?.stale===true);assert.equal(f.backend.rows().find(row=>row.meta.id==="s1").stale,true,"the 503 transitions fresh to stale");});
test("mutation receipt scrubs prompt durably, queue-only stop identity, archive and attach target",async t=>{let bodies=[];const f=await fakeRemote(t,(req,res)=>{if(req.url==="/v1/workspaces")return json(res,{workerId:"w",generation:"g1",workspaces:[{workspaceId:"ws"}]});if(req.url==="/v1/sessions?includeArchived=true")return json(res,{sessions:[{sessionId:"s1",workspaceId:"ws",name:"S",state:"working"}]});if(req.url==="/v1/sessions/s1")return json(res,{session:{sessionId:"s1",workspaceId:"ws"}});if(req.url.includes("/events")){res.writeHead(200,{"content-type":"text/event-stream"});res.write('event: snapshot\ndata: {"cursor":"q1","snapshot":{"sessionId":"s1","workspaceId":"ws","state":"working","currentRunId":"stale-run","queue":{"hostInstanceId":"host","dialogIds":[],"entries":[{"kind":"create","state":"claimed","runId":"run-9","hostInstanceId":"host"},{"kind":"follow_up","state":"queued","runId":"run-10","payload":{"prompt":"next"}}],"observations":[{"kind":"tool_execution_start","payload":{"toolName":"tool-x"}}]},"latestAssistantPreview":"Assistant preview"}}\n\n');return;}if(req.method==="POST"){let body="";req.on("data",c=>body+=c);req.on("end",()=>{bodies.push({path:req.url,body:JSON.parse(body)});json(res,{state:"observed"});});return;}res.writeHead(404);res.end();});await f.backend.refresh();await waitFor(()=>readCache(f.cacheDir).s1?.cursor==="q1");const reply=await f.backend.reply("s1","secret prompt");assert.equal(reply.sent,true);assert.doesNotMatch(readFileSync(join(f.cacheDir,"mutations.json"),"utf8"),/secret prompt/);const restored=createRemoteBackend({baseUrl:`https://127.0.0.1:${f.server.address().port}`,certificate:{cert:readFileSync(join(f.cacheDir,"../client.pem")),key:readFileSync(join(f.cacheDir,"../client.key"))},ca:readFileSync(join(f.cacheDir,"../ca.pem")),cacheDir:f.cacheDir});assert.equal(restored.unresolvedOperations().length,0);await restored.close();const stop=await f.backend.stop("s1");assert.equal(stop.sent,true);assert.deepEqual(bodies.find(item=>item.path.endsWith("/stop")).body,{runId:"run-9"});const projected=f.backend.rows().find(row=>row.meta.id==="s1");assert.equal(projected.state.currentRunId,"run-9");assert.equal(projected.state.semanticState,"working");assert.equal(projected.state.toolActivity,"tool-x");assert.equal(projected.toolActivity,"tool-x");assert.equal(projected.state.summary,"Assistant preview");const archived=await f.backend.archive("s1");assert.equal(archived.ok,true);const target=await f.backend.attachTarget("s1");assert.equal(target.workerId,"w");assert.equal(target.workspaceId,"ws");});
test("dashboard uses real backend transitions for SSE, unresolved notices, identity, and local bulk exclusion",async t=>{
	let generation="g1",eventCount=0,streamResponse,heartbeatWrites=0;
	const posts=[],operationIds=new Set(),workspaceGenerations=[],handledControls=new Set();
	const f=await fakeRemote(t,async(req,res)=>{
		if(req.url==="/v1/workspaces"){
			workspaceGenerations.push(generation);
			return json(res,{workerId:"worker",generation,workspaces:[{workspaceId:"ws"}]});
		}
		if(req.url==="/v1/sessions?includeArchived=true")return json(res,{sessions:[{sessionId:"collision",workspaceId:"ws",name:"remote",state:"completed"}]});
		if(req.url.startsWith("/v1/sessions/collision/events")){
			eventCount++;
			res.writeHead(200,{"content-type":"text/event-stream"});
			streamResponse=res;
			if(eventCount===1)res.write('event: snapshot\ndata: {"cursor":"c1","snapshot":{"sessionId":"collision","workspaceId":"ws","name":"remote","state":"completed","latestAssistantPreview":"Replay c1"}}\n\n');
			else if(eventCount===2)setTimeout(()=>res.write('event: session_updated\ndata: {"cursor":"c2","snapshot":{"sessionId":"collision","workspaceId":"ws","name":"remote","state":"completed","latestAssistantPreview":"Replay c2"}}\n\n'),100);
			else setTimeout(()=>res.write('event: snapshot\ndata: {"cursor":"c3","snapshot":{"sessionId":"collision","workspaceId":"ws","name":"remote","state":"completed","latestAssistantPreview":"Reset c3"}}\n\n'),100);
			return;
		}
		if(req.url.startsWith("/v1/operations/")){
			const requestId=decodeURIComponent(req.url.split("/").at(-1));
			operationIds.add(requestId);
			if(operationIds.size>=2)generation="g2";
			return json(res,{state:"queued",requestId});
		}
		if(req.method==="POST"){
			let body="";
			req.on("data",chunk=>body+=chunk);
			req.on("end",()=>{
				const parsed=JSON.parse(body),requestId=req.headers["idempotency-key"];
				posts.push({path:req.url,body:parsed});
				if(["__heartbeat","__disconnect","__reset"].includes(parsed.prompt)&&handledControls.has(requestId))return json(res,{state:"observed"});
				if(["__heartbeat","__disconnect","__reset"].includes(parsed.prompt))handledControls.add(requestId);
				if(parsed.prompt==="transport failure"){req.socket.destroy();return;}
				if(parsed.prompt==="needs answer"){res.writeHead(409,{"content-type":"application/json"});res.end(JSON.stringify({code:"needs_answer"}));return;}
				if(parsed.prompt==="__heartbeat"){
					heartbeatWrites++;
					streamResponse.write(': heartbeat\n\n',()=>json(res,{state:"observed"}));
					return;
				}
				json(res,{state:"observed"});
				if(parsed.prompt==="__disconnect"||parsed.prompt==="__reset")streamResponse.destroy();
			});
			return;
		}
		res.writeHead(404);res.end();
	});
	const config={...f.connection,cacheDir:join(f.cacheDir,"component")};
	const {stdout}=await promisify(execFile)(process.execPath,["--experimental-transform-types",harness,JSON.stringify(config)],{encoding:"utf8",timeout:30000});
	const result=JSON.parse(stdout);
	assert.equal(result.transportResult.error,"outcome_unknown");
	assert.equal(result.protocolResult.error,"needs_answer");
	assert.deepEqual(result.transportFailureNotices,["outcome_unknown"]);
	assert.deepEqual(result.protocolRejectionNotices,["outcome_unknown","needs_answer"]);
	assert.deepEqual(result.reconnectLookupNotices,["queued","queued"]);
	assert.deepEqual(result.generationInvalidationNotices,["recovery_required","recovery_required"]);
	for(const [field,notice] of [["transportFailureFrame","outcome_unknown"],["protocolRejectionFrame","needs_answer"],["reconnectLookupFrame","queued"],["generationInvalidationFrame","recovery_required"]])assert.ok(result[field].includes(`Remote operations unresolved:`)&&result[field].includes(notice),`rendered ${notice} notice after real backend transition`);
	assert.ok(operationIds.size>=2,"reconnect queried both durable operation receipts");
	assert.ok(workspaceGenerations.includes("g2"),"a later real refresh observed the invalidated generation");
	assert.ok(result.componentSseHeartbeatFrame.includes("Replay c1")&&!result.componentSseHeartbeatFrame.includes("stale"),"component renders the fresh c1 row after a real heartbeat");
	assert.equal(heartbeatWrites,1);
	assert.ok(result.componentSseStaleFrame.includes("stale"),"component renders transport loss before replay");
	assert.ok(result.componentSseReplayFrame.includes("Replay c2")&&!result.componentSseReplayFrame.includes("stale"),"component renders the real SSE replay");
	assert.ok(result.componentSseResetFrame.includes("Reset c3")&&!result.componentSseResetFrame.includes("stale"),"component renders the real SSE reset snapshot");
	assert.equal(result.selectionSurvived,true);
	assert.ok(result.rowKeys.includes("remote:worker:collision"));
	assert.ok(posts.some(post=>post.path==="/v1/sessions/collision/follow-ups"&&post.body.prompt==="transport failure"));
	assert.equal(result.calls.includes("remote-prewarm"),false);
	assert.ok(posts.some(post=>post.path==="/v1/sessions/collision/archive"));
	assert.equal(result.remoteArchiveRouted,true);
	assert.equal(result.calls.includes("archive"),false);
	assert.equal(result.remoteAttachRequested,true);
	assert.equal(result.doneCalls,1);
	assert.deepEqual(result.remoteDoneAfter,result.remoteDoneBefore,"remote-only completion preserves the local row and every local bulk call count");
	assert.equal(result.remoteDoneRejected,true);
	assert.deepEqual(result.remoteDeleteAfter,result.remoteDeleteBefore,"remote-only deletion preserves the local row and every local bulk call count");
	assert.equal(result.remoteDeleteRejected,true);
	assert.equal(result.localSummary,"local");
	assert.equal(result.localStateAfterDone,"completed");
	assert.equal(result.mixedDoneConfirmed,true);
	assert.ok(result.calls.includes("done:collision"),"mixed completion invokes markCompletedMany with only the colliding local ID");
	assert.equal(result.mixedDeleteConfirmed,true);
	assert.equal(result.mixedArchiveCall,"archiveMany:collision","mixed deletion invokes archiveMany with only the colliding local ID");
	assert.equal(result.mixedLocalArchived,true);
	assert.equal(result.localDeleteConfirmed,true);
	assert.equal(result.localArchived,true);
});
test("operation receipts preserve queued and non-success outcomes",async t=>{let ix=0;const states=["queued","needs_answer","recovery_required","outcome_unknown"];const f=await fakeRemote(t,(req,res)=>{if(req.url==="/v1/workspaces")return json(res,{workerId:"w",generation:"g1",workspaces:[]});if(req.method==="POST"){let body="";req.on("data",c=>body+=c);req.on("end",()=>json(res,{requestId:req.headers["idempotency-key"],state:states[ix++]}));return;}res.writeHead(404);res.end();});await f.backend.refresh();for(const [index,state] of states.entries()){const result=await f.backend.reply("s1","p");if(state==="queued") assert.equal(result.queued,true); else assert.equal(result.error,state);assert.equal(f.backend.unresolvedOperations().at(-1).notice,state);}await f.backend.close();});
test("transport unknown and deterministic rejection survive reconnect, operation lookup and generation invalidation",async t=>{let generation="g1",mode="ok",operationLookups=0,postCount=0;const f=await fakeRemote(t,(req,res)=>{if(req.url==="/v1/workspaces")return json(res,{workerId:"w",generation,workspaces:[{workspaceId:"ws"}]});if(req.url==="/v1/sessions?includeArchived=true")return json(res,{sessions:[]});if(req.url.startsWith("/v1/operations/")){operationLookups++;return json(res,{state:"queued",requestId:req.url.split("/").at(-1)});}if(req.method==="POST"){postCount++;if(mode==="transport"){req.socket.destroy();return;}if(mode==="reject"){res.writeHead(409,{"content-type":"application/json"});res.end(JSON.stringify({code:"needs_answer"}));return;}return json(res,{state:"outcome_unknown",requestId:req.headers["idempotency-key"]});}res.writeHead(404);res.end();});await f.backend.refresh();mode="transport";const uncertain=await f.backend.reply("s1","payload one");assert.equal(uncertain.error,"outcome_unknown");assert.doesNotMatch(readFileSync(join(f.cacheDir,"mutations.json"),"utf8"),/payload one/);mode="reject";const rejected=await f.backend.reply("s1","payload two");assert.equal(rejected.error,"needs_answer");assert.doesNotMatch(readFileSync(join(f.cacheDir,"mutations.json"),"utf8"),/payload two/);mode="ok";await f.backend.refresh();assert.ok(operationLookups>=1);assert.ok(f.backend.unresolvedOperations().some(op=>op.notice==="queued"));generation="g2";await f.backend.refresh();assert.ok(f.backend.unresolvedOperations().some(op=>op.notice==="recovery_required"));assert.doesNotMatch(readFileSync(join(f.cacheDir,"mutations.json"),"utf8"),/payload one/);const restored=createRemoteBackend({baseUrl:`https://127.0.0.1:${f.server.address().port}`,certificate:{cert:readFileSync(join(f.cacheDir,"../client.pem")),key:readFileSync(join(f.cacheDir,"../client.key"))},ca:readFileSync(join(f.cacheDir,"../ca.pem")),cacheDir:f.cacheDir});assert.ok(restored.unresolvedOperations().some(op=>op.notice==="recovery_required"));await restored.close();});
test("multiple confirmed receipts scrub immediately and restart refresh never resends confirmed prompts",async t=>{let posts=[];const f=await fakeRemote(t,(req,res)=>{if(req.url==="/v1/workspaces")return json(res,{workerId:"w",generation:"g1",workspaces:[]});if(req.url.startsWith("/v1/operations/"))return json(res,{state:"observed"});if(req.method==="POST"){let body="";req.on("data",c=>body+=c);req.on("end",()=>{posts.push(JSON.parse(body).prompt);json(res,{state:"observed"});});return;}res.writeHead(404);res.end();});await f.backend.refresh();await f.backend.reply("s","confirmed one");assert.doesNotMatch(readFileSync(join(f.cacheDir,"mutations.json"),"utf8"),/confirmed one/);await f.backend.reply("s","confirmed two");assert.doesNotMatch(readFileSync(join(f.cacheDir,"mutations.json"),"utf8"),/confirmed two/);const before=posts.length;const restored=createRemoteBackend({baseUrl:`https://127.0.0.1:${f.server.address().port}`,certificate:{cert:readFileSync(join(f.cacheDir,"../client.pem")),key:readFileSync(join(f.cacheDir,"../client.key"))},ca:readFileSync(join(f.cacheDir,"../ca.pem")),cacheDir:f.cacheDir});await restored.refresh();assert.equal(posts.length,before);assert.deepEqual(posts,["confirmed one","confirmed two"]);await restored.close();});
function json(res,value){res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify(value));}function readCache(dir){return JSON.parse(readFileSync(join(dir,"sessions.json"),"utf8"));}async function waitFor(fn,label="remote client state"){for(let i=0;i<200;i++){if(fn())return;await sleep(10);}assert.fail(`timed out waiting for ${typeof label==="function"?label():label}`);}

test("production receipt states reconcile queued and lost acknowledgements", async (t) => {
	const receipts = new Map();
	let posts = 0;
	const f = await fakeRemote(t, async (req, res) => {
		if (req.url === "/v1/workspaces") return json(res, { workerId: "w", generation: "g1", workspaces: [] });
		if (req.url === "/v1/sessions?includeArchived=true") return json(res, { sessions: [] });
		if (req.url.startsWith("/v1/operations/")) {
			assert.equal(req.headers["board-worker-generation"], "g1");
			return json(res, receipts.get(req.url.split("/").at(-1)));
		}
		assert.equal(req.url, "/v1/sessions/s1/follow-ups");
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const { prompt } = JSON.parse(Buffer.concat(chunks));
		const requestId = req.headers["idempotency-key"];
		const receipt = { requestId, generation: "g1", principalId: "operator", kind: "follow_up", target: "s1",
			sessionId: "s1", runId: `r${++posts}`, state: prompt === "lost ack" ? "claimed" : prompt,
			createdAt: 1, updatedAt: 1 };
		receipts.set(requestId, receipt);
		if (prompt === "lost ack") req.socket.destroy();
		else json(res, receipt);
	});
	await f.backend.refresh();
	const queued = await f.backend.reply("s1", "queued");
	assert.equal(queued.queued, true);
	assert.equal((await f.backend.reply("s1", "lost ack")).error, "outcome_unknown");
	const [first, second] = receipts.values();
	first.state = "submitted";
	await f.backend.refresh();
	assert.deepEqual(f.backend.unresolvedOperations().map(({ notice }) => notice), ["queued", "queued"]);
	first.state = "settled";
	second.state = "interrupted";
	await f.backend.refresh();
	assert.deepEqual(f.backend.unresolvedOperations(), []);
	assert.equal(posts, 2);
	assert.equal((await f.backend.reply("s1", "submitted")).queued, true);
	assert.equal((await f.backend.reply("s1", "settled")).sent, true);
	assert.equal((await f.backend.reply("s1", "interrupted")).error, "interrupted");
	assert.deepEqual(f.backend.unresolvedOperations().map(({ notice }) => notice), ["queued"]);
	assert.doesNotMatch(readFileSync(join(f.cacheDir, "mutations.json"), "utf8"), /lost ack/);
});

test("request timeout settles stalled refresh, marks snapshots stale, and recovers on next poll", async (t) => {
	let stallWorkspaces = false;
	const stalledResponses = [];
	const f = await fakeRemote(t, (req, res) => {
		if (req.url === "/v1/workspaces") {
			if (stallWorkspaces) {
				stalledResponses.push(res);
				return;
			}
			return json(res, { workerId: "w", generation: "g1", workspaces: [{ workspaceId: "ws" }] });
		}
		if (req.url === "/v1/sessions?includeArchived=true") {
			return json(res, { sessions: [{ sessionId: "s1", workspaceId: "ws", name: "S", state: "working" }] });
		}
		if (req.url.startsWith("/v1/sessions/s1/events")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write('event: snapshot\ndata: {"cursor":"c1","snapshot":{"sessionId":"s1","workspaceId":"ws","state":"working"}}\n\n');
			return;
		}
		res.writeHead(404);
		res.end();
	}, { requestTimeoutMs: 80 });
	t.after(() => { for (const res of stalledResponses) res.destroy(); });
	await f.backend.refresh();
	await waitFor(() => readCache(f.cacheDir).s1?.cursor === "c1");
	assert.equal(f.backend.isConnected(), true);
	assert.equal(f.backend.rows().find((row) => row.meta.id === "s1")?.stale, false);

	stallWorkspaces = true;
	await f.backend.refresh();
	assert.equal(f.backend.isConnected(), false);
	assert.equal(f.backend.rows().find((row) => row.meta.id === "s1")?.stale, true);

	stallWorkspaces = false;
	await f.backend.refresh();
	assert.equal(f.backend.isConnected(), true);
});

test("SSE idle heartbeat timeout marks session stale and reconnects, while heartbeats keep it fresh", async (t) => {
	let eventCount = 0;
	let streamResponse = null;
	const eventUrls = [];
	const f = await fakeRemote(t, (req, res) => {
		if (req.url === "/v1/workspaces") return json(res, { workerId: "w", generation: "g1", workspaces: [{ workspaceId: "ws" }] });
		if (req.url === "/v1/sessions?includeArchived=true") return json(res, { sessions: [{ sessionId: "s1", workspaceId: "ws", name: "S", state: "working" }] });
		if (req.url.startsWith("/v1/sessions/s1/events")) {
			eventCount++;
			eventUrls.push(req.url);
			res.writeHead(200, { "content-type": "text/event-stream" });
			streamResponse = res;
			const cursor = eventCount === 1 ? "c1" : "c2";
			res.write(`event: snapshot\ndata: {"cursor":"${cursor}","snapshot":{"sessionId":"s1","workspaceId":"ws","state":"working"}}\n\n`);
			return;
		}
		res.writeHead(404);
		res.end();
	}, { streamIdleTimeoutMs: 140 });
	await f.backend.refresh();
	await waitFor(() => readCache(f.cacheDir).s1?.cursor === "c1");
	// Heartbeats sent before the idle deadline keep the stream fresh without resetting it.
	await sleep(70);
	streamResponse.write(": heartbeat\n\n");
	await sleep(70);
	assert.equal(eventCount, 1);
	assert.equal(readCache(f.cacheDir).s1?.stale, false);

	// Going silent past streamIdleTimeoutMs marks the snapshot stale and triggers reconnect.
	await waitFor(() => readCache(f.cacheDir).s1?.stale === true);
	await waitFor(() => eventCount >= 2);
	assert.ok(eventUrls.some((path) => path.includes("after=c1")));
	await waitFor(() => readCache(f.cacheDir).s1?.cursor === "c2" && readCache(f.cacheDir).s1?.stale === false);
});

test("terminal 4xx and 404 operation_not_found evict mutations instead of polling forever, and cap/TTL bound mutations", async (t) => {
	let nowMs = 1_000;
	let operationLookups = 0;
	let mode = "busy";
	const f = await fakeRemote(t, (req, res) => {
		if (req.url === "/v1/workspaces") return json(res, { workerId: "w", generation: "g1", workspaces: [{ workspaceId: "ws" }] });
		if (req.url === "/v1/sessions?includeArchived=true") return json(res, { sessions: [] });
		if (req.url.startsWith("/v1/operations/")) {
			operationLookups++;
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ code: "operation_not_found" }));
			return;
		}
		if (req.method === "POST") {
			req.resume();
			req.on("end", () => {
				if (mode === "busy") {
					res.writeHead(409, { "content-type": "application/json" });
					res.end(JSON.stringify({ code: "workspace_busy" }));
				} else if (mode === "needs_answer") {
					res.writeHead(409, { "content-type": "application/json" });
					res.end(JSON.stringify({ code: "needs_answer" }));
				} else if (mode === "queued") {
					json(res, { requestId: req.headers["idempotency-key"], state: "queued" });
				} else {
					req.socket.destroy();
				}
			});
			return;
		}
		res.writeHead(404);
		res.end();
	}, { now: () => nowMs, maxMutations: 2, mutationTtlMs: 5_000 });
	await f.backend.refresh();

	// 1. Terminal 4xx (workspace_busy) is evicted immediately; never polls GET /v1/operations.
	mode = "busy";
	const busy = await f.backend.dispatch("start", { workspaceId: "ws" });
	assert.equal(busy.ok, false);
	assert.equal(busy.error, "rejected");
	assert.deepEqual(f.backend.unresolvedOperations(), []);
	await f.backend.refresh();
	assert.equal(operationLookups, 0);

	// 2. Pre-admission 409 (needs_answer) is evicted once GET /v1/operations confirms 404 operation_not_found.
	mode = "needs_answer";
	const blocked = await f.backend.reply("s1", "hello");
	assert.equal(blocked.error, "needs_answer");
	assert.equal(f.backend.unresolvedOperations().length, 1);
	await f.backend.refresh();
	assert.equal(operationLookups, 1);
	assert.deepEqual(f.backend.unresolvedOperations(), []);
	await f.backend.refresh();
	assert.equal(operationLookups, 1, "evicted 404 mutation must not be polled again");

	// 3. Cap (maxMutations=2) and TTL (mutationTtlMs=5000) bound unresolved entries.
	mode = "queued";
	await f.backend.reply("s1", "first");
	nowMs += 1_000;
	await f.backend.reply("s1", "second");
	nowMs += 1_000;
	await f.backend.reply("s1", "third");
	assert.equal(f.backend.unresolvedOperations().length, 2, "mutations list is capped at maxMutations");
	nowMs += 6_000;
	// Next save/refresh prunes expired mutations.
	await f.backend.refresh();
	assert.deepEqual(f.backend.unresolvedOperations(), []);
});

test("A8: buildLaunchWorkspaceChoices and resolveLaunchTarget enforce explicit Local opt-in without silent fallback", () => {
	assert.deepEqual(buildLaunchWorkspaceChoices([], { hasRemoteBackend: false }), []);
	const emptyRemote = buildLaunchWorkspaceChoices([], { hasRemoteBackend: true });
	assert.deepEqual(emptyRemote, [
		{ workspaceId: LOCAL_LAUNCH_TARGET, displayName: LOCAL_LAUNCH_DISPLAY_NAME, kind: "local" },
	]);
	// Unconfirmed default on __local__ stays blocked so empty/failed remote workspaces never silently launch locally.
	assert.deepEqual(
		resolveLaunchTarget({ hasRemoteBackend: true, selectedChoice: emptyRemote[0], explicitLocal: false }),
		{ target: "blocked", warning: "Select a workspace" },
	);
	// Explicit local opt-in succeeds cleanly.
	assert.deepEqual(
		resolveLaunchTarget({ hasRemoteBackend: true, selectedChoice: emptyRemote[0], explicitLocal: true }),
		{ target: "local" },
	);
	// Loaded remote workspaces place Local first (index 0) and append remote workspaces after.
	const loaded = buildLaunchWorkspaceChoices([{ workspaceId: "repo-a", displayName: "Repo A" }], { hasRemoteBackend: true });
	assert.equal(loaded.length, 2);
	assert.equal(loaded[0].workspaceId, LOCAL_LAUNCH_TARGET);
	assert.equal(loaded[1].workspaceId, "repo-a");
	assert.deepEqual(
		resolveLaunchTarget({ hasRemoteBackend: true, selectedChoice: loaded[1], explicitLocal: false }),
		{ target: "remote", workspaceId: "repo-a" },
	);
	// selectLaunchWorkspaceTarget defaults to Local (explicitLocal=true), restores remembered remote targets,
	// and stays fail-closed (explicitLocal=false) when a remembered remote target has not loaded yet.
	assert.deepEqual(selectLaunchWorkspaceTarget(loaded), { workspaceIndex: 0, explicitLocal: true });
	assert.deepEqual(selectLaunchWorkspaceTarget(loaded, { preferredTarget: LOCAL_LAUNCH_TARGET }), { workspaceIndex: 0, explicitLocal: true });
	assert.deepEqual(selectLaunchWorkspaceTarget(loaded, { preferredTarget: "repo-a" }), { workspaceIndex: 1, explicitLocal: false });
	assert.deepEqual(selectLaunchWorkspaceTarget(emptyRemote, { preferredTarget: "repo-a" }), { workspaceIndex: 0, explicitLocal: false });
	// No remote backend configured always dispatches locally.
	assert.deepEqual(resolveLaunchTarget({ hasRemoteBackend: false }), { target: "local" });
	// Local rowView flags remote-origin sessions for host-side badge rendering.
	const rv = rowView({
		meta: { id: "v1", name: "t", cwd: "/work", repoCwd: "/work", origin: { kind: "remote", workerId: "w" }, createdAt: 1 },
		state: { semanticState: "working", summary: "go" },
		alive: true, hostAlive: true,
	});
	assert.equal(rv.remoteOrigin, true);
});

test("remote dispatch returns rowKey and dashboard selects it, guards missing workspace, supports explicit Local opt-in, and renders remote-origin badge", () => {
	const probe = fileURLToPath(new URL("../test-support/dashboard-remote-ux-probe.ts", import.meta.url));
	const out = execFileSync(process.execPath, ["--experimental-transform-types", probe], { encoding: "utf8", timeout: 30_000 });
	const result = JSON.parse(out);
	assert.equal(result.localDispatchesWhenMissingWorkspace, 0, "remote mode must not silently fall back to local dispatch");
	assert.equal(result.missingWorkspaceWarning, "Select a workspace");
	assert.equal(result.selectedAfterRemoteDispatch, "remote:worker-a:sess-1");
	assert.equal(result.localCwdStatsCountAfterRemoteDispatch, 0, "remote dispatch must not pollute local cwd-stats");
	assert.match(result.isolatedLaunchRendered, /\(remote worktree: Workspace\)/);
	assert.match(result.isolatedLaunchRendered, /model\s+\(remote host default\)/);
	assert.equal(result.selectedWorkspaceAfterAsyncLoad, LOCAL_LAUNCH_TARGET, "explicit local choice survives async workspaces resolution");
	assert.equal(result.explicitLocalAfterCwdChange, true, "explicit local choice survives selectLaunchCwd");
	assert.equal(result.localDispatchesAfterExplicitOptIn, 1);
	assert.equal(result.explicitLocalDispatchCwd, result.expectedAltCwd);
	assert.equal(result.rememberedTargetAfterLocalLaunch, LOCAL_LAUNCH_TARGET);
	assert.ok(result.remoteOriginRowLine.includes("⌥") && result.remoteOriginRowLine.includes("↗"), `expected both ⌥ and ↗ on remote-origin worktree row, got: ${result.remoteOriginRowLine}`);
	assert.ok(result.remoteRowLine.includes("⇄") && !result.remoteRowLine.includes("↗"), `expected remote client badge ⇄ without ↗, got: ${result.remoteRowLine}`);
	assert.ok(result.remoteFolderHeaderLine.includes("▾ ws") && result.remoteFolderHeaderLine.includes("[7700K]"), `expected remote folder header with [7700K], got: ${result.remoteFolderHeaderLine}`);
	assert.ok(result.remoteJfoxAHeaderLine.includes("▾ jfox") && result.remoteJfoxAHeaderLine.includes("[poolab]") && result.remoteJfoxAHeaderLine.includes("~/workspace/a/jfox"), `expected [poolab] ~/workspace/a/jfox header, got: ${result.remoteJfoxAHeaderLine}`);
	assert.ok(result.remoteJfoxBHeaderLine.includes("▾ jfox") && result.remoteJfoxBHeaderLine.includes("[poolab]") && result.remoteJfoxBHeaderLine.includes("~/workspace/b/jfox"), `expected [poolab] ~/workspace/b/jfox header, got: ${result.remoteJfoxBHeaderLine}`);
	assert.match(result.remoteJfoxAPeek, /\[poolab\] \/home\/admin\/workspace\/a\/jfox/);
	assert.deepEqual(result.remotePrewarmCallsAfterHover, ["sess-cold"], "hover prewarm calls remoteBackend.prewarmHost once for cold idle row and skips busy rows");
	assert.match(result.remoteAttachLoadingFrame, /\[7700K\] remote-cold/, "remote attach header carries host label");
	assert.match(result.remoteAttachLoadingFrame, /Waking remote host \(7700K\)…/, "remote attach loading screen shows Waking remote host banner");
	assert.match(result.mixedDoneConfirmPrompt, /1 will be skipped\./, "remote rows are not double-counted in local skipped total");
	assert.doesNotMatch(result.mixedDoneConfirmPrompt, /2 will be skipped\./);
	assert.match(result.renderedWithRemoteError, /Remote sync unavailable: executor_unavailable \(HTTP 503\)/);
	assert.match(result.renderedWithRemoteErrorWhileConnected, /Remote sync unavailable: executor_unavailable \(HTTP 503\)/);
	assert.doesNotMatch(result.renderedAfterRemoteRecovery, /Remote sync unavailable:/);

	// Issue #346 & #351 host-unified launch dialog UX assertions.
	assert.match(result.hostDialogDefaultLocal, /workspace Local \(this machine\)/);
	assert.match(result.hostDialogDefaultLocal, /model\s+local-prov\/local-model/);
	assert.doesNotMatch(result.hostDialogDefaultLocal, /worktree/);
	assert.match(result.hostDialogInitial, /workspace 7700K \(remote host\)/);
	assert.match(result.hostDialogInitial, /cwd\s+~\/notes/);
	assert.match(result.hostDialogInitial, /worktree\s+off \(direct cwd\)/);
	assert.match(result.hostDialogInitial, /model\s+deepseek\/deepseek-flash/);
	assert.match(result.hostDialogInitial, /thinking\s+max/);
	assert.match(result.hostCwdFavoritesRender, /远端常用目录/);
	assert.match(result.hostCwdFavoritesRender, /~\/notes\s+5×/);
	assert.deepEqual(result.hostDirPrefixes, ["~/git-repo/z"]);
	assert.ok(result.hostContextCwds.includes("/home/elling/git-repo/zima"));
	assert.match(result.hostDialogAfterRemoteCwd, /cwd\s+~\/git-repo\/zima/);
	assert.match(result.hostDialogAfterRemoteCwd, /model\s+zai-coding-cn\/glm-5\.4/);
	assert.match(result.hostDialogAfterRemoteCwd, /thinking\s+medium/);
	assert.equal(result.rememberedTargetAfterRemoteHost, HOST_UNIFIED_LAUNCH_TARGET);
	assert.match(result.hostDialogReopenedRemembersRemote, /workspace 7700K \(remote host\)/);
	assert.deepEqual(result.hostDispatches, [{
		text: "run on 7700k",
		opts: {
			cwd: "/home/elling/git-repo/zima",
			worktree: true,
			model: "zai-coding-cn/glm-5.4",
			thinkingLevel: "medium",
		},
	}]);
	assert.deepEqual(result.hostDoneResults, [{
		action: "attach",
		viewId: "host-new-1",
		stopFirst: false,
		remote: true,
		rowKey: "remote:7700k:host-new-1",
	}]);
	assert.match(result.hostDialogSwitchedLocal, /workspace Local \(this machine\)/);
	assert.match(result.hostDialogSwitchedLocal, /model\s+local-prov\/local-model/);
	assert.doesNotMatch(result.hostDialogSwitchedLocal, /worktree/);

	// Issue #351 instant cache render + non-clobbering SWR assertions.
	assert.equal(result.swrImmediateLoading, false, "cached remote host context must render immediately without spinner");
	assert.match(result.swrImmediateRender, /workspace 7700K \(remote host\)/);
	assert.match(result.swrImmediateRender, /cwd\s+~\/cached-proj/);
	assert.match(result.swrImmediateRender, /model\s+deepseek\/deepseek-flash/);
	assert.match(result.swrImmediateRender, /thinking\s+high/);
	assert.deepEqual(result.swrAfterRefresh, {
		cwd: "/home/elling/manual-dir",
		model: "zai-coding-cn/glm-5.4",
		thinking: "max",
		favoritePaths: ["/home/elling/fresh-proj", "/home/elling/cached-proj"],
	});
	assert.deepEqual(result.swrAfterScopedReentry, {
		cwd: "/home/elling/project-only",
		model: "project-prov/only-here",
		inFlight: false,
		loading: false,
		requestedCwds: [null, "/home/elling/project-only", "/home/elling/project-only"],
	});
});

test("Issue #340: host-unified client requests active sessions only, surfaces 503 lastError, and clears it on recovery", async (t) => {
	const seenSessionUrls = [];
	let failSessions = true;
	const f = await fakeRemote(t, (req, res) => {
		if (req.url === "/v1/workspaces") {
			return json(res, { workerId: "7700k", generation: "g1", mode: "host-unified", hostAccess: true, workspaces: [{ workspaceId: "ws" }] });
		}
		if (req.url.startsWith("/v1/sessions") && !req.url.includes("/events")) {
			seenSessionUrls.push(req.url);
			if (failSessions) {
				res.writeHead(503, { "content-type": "application/json" });
				res.end(JSON.stringify({ code: "executor_unavailable" }));
				return;
			}
			return json(res, { sessions: [{ sessionId: "active-1", workspaceId: "ws", name: "Active 1", state: "current" }] });
		}
		if (req.url.startsWith("/v1/sessions/active-1/events")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write('event: snapshot\ndata: {"cursor":"c1","snapshot":{"sessionId":"active-1","workspaceId":"ws","state":"idle"}}\n\n');
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await f.backend.refresh();
	assert.deepEqual(seenSessionUrls, ["/v1/sessions"]);
	assert.equal(f.backend.isConnected(), false);
	assert.equal(f.backend.lastError()?.code, "executor_unavailable");
	assert.equal(f.backend.lastError()?.status, 503);
	assert.equal(f.backend.lastError()?.message, "executor_unavailable (HTTP 503)");

	failSessions = false;
	await f.backend.refresh();
	await waitFor(() => readCache(f.cacheDir)["active-1"]?.cursor === "c1");
	assert.deepEqual(seenSessionUrls, ["/v1/sessions", "/v1/sessions"]);
	assert.equal(f.backend.isConnected(), true);
	assert.equal(f.backend.lastError(), null);
	assert.deepEqual(f.backend.rows().map((r) => r.meta.id), ["active-1"]);
});

test("Issue #342: idle stale remote session recovers to stale=false on cursor SSE reconnect with heartbeat-only 200", async (t) => {
	let s1Events = 0;
	let s1Stream = null;
	const s1Urls = [];
	let s2Events = 0;
	let releaseS1Heartbeat;
	const s1HeartbeatGate = new Promise((resolve) => { releaseS1Heartbeat = resolve; });
	const f = await fakeRemote(t, async (req, res) => {
		if (req.url === "/v1/workspaces") {
			return json(res, { workerId: "7700k", generation: "g1", mode: "host-unified", workspaces: [{ workspaceId: "ws" }] });
		}
		if (req.url === "/v1/sessions") {
			return json(res, {
				sessions: [
					{ sessionId: "s1", workspaceId: "ws", name: "Idle One", state: "current" },
					{ sessionId: "s2", workspaceId: "ws", name: "No Cursor Yet", state: "current" },
				],
			});
		}
		if (req.url.startsWith("/v1/sessions/s1/events")) {
			s1Events++;
			s1Urls.push(req.url);
			res.writeHead(200, { "content-type": "text/event-stream" });
			s1Stream = res;
			if (s1Events === 1) {
				res.write('event: snapshot\ndata: {"cursor":"c1","snapshot":{"sessionId":"s1","workspaceId":"ws","state":"idle"}}\n\n');
			} else {
				// Idle session reconnect with ?after=c1: hold until test asserts stale=true, then send heartbeat only.
				await s1HeartbeatGate;
				res.write(": heartbeat\n\n");
			}
			return;
		}
		if (req.url.startsWith("/v1/sessions/s2/events")) {
			s2Events++;
			if (s2Events === 1) {
				res.writeHead(503);
				res.end();
				return;
			}
			// Session with no baseline cursor yet: a stray comment must not clear stale before snapshot arrives.
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(": heartbeat\n\n");
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await f.backend.refresh();
	await waitFor(() => readCache(f.cacheDir).s1?.cursor === "c1");
	await waitFor(() => readCache(f.cacheDir).s2?.stale === true);
	assert.equal(readCache(f.cacheDir).s1?.stale, false);

	// Drop s1 stream so it becomes stale, then let reconnect resume with ?after=c1 and receive heartbeat only.
	s1Stream.destroy();
	await waitFor(() => readCache(f.cacheDir).s1?.stale === true);
	assert.equal(f.backend.rows().find((r) => r.meta.id === "s1")?.stale, true);

	await waitFor(() => s1Events >= 2);
	assert.ok(s1Urls.at(-1)?.includes("after=c1"));
	// Before the heartbeat confirms replay succeeded, stale stays true.
	await sleep(20);
	assert.equal(readCache(f.cacheDir).s1?.stale, true);

	releaseS1Heartbeat();
	await waitFor(() => readCache(f.cacheDir).s1?.stale === false);
	assert.equal(readCache(f.cacheDir).s1?.cursor, "c1", "heartbeat recovery must not alter cursor");
	assert.equal(f.backend.rows().find((r) => r.meta.id === "s1")?.stale, false);
	assert.equal(f.backend.isConnected(), true);

	// Verify s2 (cursor === null) stays stale despite receiving a comment frame without a baseline snapshot.
	await waitFor(() => s2Events >= 2);
	await sleep(30);
	assert.equal(readCache(f.cacheDir).s2?.stale, true);
});

test("Issue #342: remote rows populate lastActivityAt/updatedAt and never render NaNd age", async (t) => {
	const now = 1_750_000_000_000;
	const fiveMinAgo = now - 5 * 60_000;
	const twoHoursAgo = now - 2 * 3600_000;
	const f = await fakeRemote(t, (req, res) => {
		if (req.url === "/v1/workspaces") {
			return json(res, { workerId: "7700k", generation: "g1", mode: "host-unified", workspaces: [{ workspaceId: "ws" }] });
		}
		if (req.url === "/v1/sessions") {
			return json(res, {
				sessions: [
					{ sessionId: "snap-ts", workspaceId: "ws", name: "Snap TS", state: "current", updatedAt: twoHoursAgo, createdAt: twoHoursAgo - 10_000 },
					{ sessionId: "cat-ts", workspaceId: "ws", name: "Catalog TS", state: "current", updatedAt: twoHoursAgo, createdAt: twoHoursAgo - 10_000 },
					{ sessionId: "no-ts", workspaceId: "ws", name: "No TS", state: "current" },
				],
			});
		}
		if (req.url.startsWith("/v1/sessions/snap-ts/events")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`event: snapshot\ndata: ${JSON.stringify({ cursor: "c1", snapshot: { sessionId: "snap-ts", workspaceId: "ws", state: "idle", updatedAt: fiveMinAgo } })}\n\n`);
			return;
		}
		if (req.url.startsWith("/v1/sessions/cat-ts/events")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`event: snapshot\ndata: ${JSON.stringify({ cursor: "c2", snapshot: { sessionId: "cat-ts", workspaceId: "ws", state: "idle" } })}\n\n`);
			return;
		}
		if (req.url.startsWith("/v1/sessions/no-ts/events")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`event: snapshot\ndata: ${JSON.stringify({ cursor: "c3", snapshot: { sessionId: "no-ts", workspaceId: "ws", state: "idle" } })}\n\n`);
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await f.backend.refresh();
	await waitFor(() => {
		const cache = readCache(f.cacheDir);
		return cache["snap-ts"]?.cursor === "c1" && cache["cat-ts"]?.cursor === "c2" && cache["no-ts"]?.cursor === "c3";
	});
	const rows = f.backend.rows();
	const snapRow = rows.find((r) => r.meta.id === "snap-ts");
	const catRow = rows.find((r) => r.meta.id === "cat-ts");
	const noTsRow = rows.find((r) => r.meta.id === "no-ts");

	assert.equal(snapRow.state.lastActivityAt, fiveMinAgo);
	assert.equal(snapRow.meta.updatedAt, fiveMinAgo);
	assert.equal(rowView(snapRow, now).age, "5m");

	assert.equal(catRow.state.lastActivityAt, twoHoursAgo);
	assert.equal(catRow.meta.updatedAt, twoHoursAgo);
	assert.equal(rowView(catRow, now).age, "2h");

	assert.equal(rowView(noTsRow, now).age, "—");
	assert.equal(noTsRow.meta.createdAt, undefined, "missing createdAt stays unset instead of falling back to updatedAt");
});

test("Issue #343: attachTarget skips GET /v1/sessions/:id when cached, prewarmHost calls POST /prewarm in host-unified, and heartbeat respects active lastError", async (t) => {
	const requests = [];
	let failSessions = false;
	let prewarmStatus = 202;
	let streamRes = null;
	const f = await fakeRemote(t, (req, res) => {
		requests.push(`${req.method} ${req.url}`);
		if (req.url === "/v1/workspaces") {
			return json(res, { workerId: "7700K5G", generation: "g1", mode: "host-unified", workspaces: [{ workspaceId: "ws" }] });
		}
		if (req.url === "/v1/sessions") {
			if (failSessions) {
				res.writeHead(503, { "content-type": "application/json" });
				res.end(JSON.stringify({ code: "executor_unavailable" }));
				return;
			}
			return json(res, {
				sessions: [
					{ sessionId: "cold-1", workspaceId: "ws", name: "Cold 1", state: "current", updatedAt: 1000 },
					{ sessionId: "live-1", workspaceId: "ws", name: "Live 1", state: "current", updatedAt: 2000 },
				],
			});
		}
		if (req.url === "/v1/sessions/uncached-1") {
			return json(res, { session: { sessionId: "uncached-1", workspaceId: "ws-fallback" } });
		}
		if (req.url === "/v1/sessions/cold-1") {
			return json(res, { session: { sessionId: "cold-1", workspaceId: "ws" } });
		}
		if (req.url === "/v1/sessions/cold-1/prewarm" && req.method === "POST") {
			req.resume();
			req.on("end", () => {
				if (prewarmStatus === 404) {
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ code: "unknown_route" }));
					return;
				}
				res.writeHead(202, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, state: "prewarming" }));
			});
			return;
		}
		if (req.url.startsWith("/v1/sessions/cold-1/events")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			streamRes = res;
			res.write('event: snapshot\ndata: {"cursor":"c1","snapshot":{"sessionId":"cold-1","workspaceId":"ws","state":"idle","hostAlive":false,"hostActive":false,"updatedAt":1000}}\n\n');
			return;
		}
		if (req.url.startsWith("/v1/sessions/live-1/events")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write('event: snapshot\ndata: {"cursor":"c2","snapshot":{"sessionId":"live-1","workspaceId":"ws","state":"idle","hostAlive":true,"hostActive":true,"updatedAt":2000}}\n\n');
			return;
		}
		res.writeHead(404);
		res.end();
	}, { remoteLabel: "7700K" });

	await f.backend.refresh();
	await waitFor(() => readCache(f.cacheDir)["cold-1"]?.cursor === "c1" && readCache(f.cacheDir)["live-1"]?.cursor === "c2");

	// 1. Cached session skips GET /v1/sessions/cold-1 on attachTarget().
	const cachedTarget = await f.backend.attachTarget("cold-1");
	assert.equal(cachedTarget.workerId, "7700K5G");
	assert.equal(cachedTarget.workspaceId, "ws");
	assert.equal(cachedTarget.generation, "g1");
	assert.equal(cachedTarget.hostLabel, "7700K");
	assert.equal(requests.includes("GET /v1/sessions/cold-1"), false, "cached attachTarget must not perform redundant GET");

	// 2. Uncached session falls back to GET /v1/sessions/uncached-1 cleanly.
	const uncachedTarget = await f.backend.attachTarget("uncached-1");
	assert.equal(uncachedTarget.workspaceId, "ws-fallback");
	assert.equal(requests.includes("GET /v1/sessions/uncached-1"), true);

	// 3. Row without createdAt does not synthesize createdAt from updatedAt (PR #344 advisory #2).
	const coldRow = f.backend.rows().find((r) => r.meta.id === "cold-1");
	assert.equal(coldRow.meta.createdAt, undefined);
	assert.equal(coldRow.meta.updatedAt, 1000);

	// 4. prewarmHost calls POST /v1/sessions/cold-1/prewarm for cold idle row, and skips HTTP for already-alive row.
	const prewarmCold = await f.backend.prewarmHost("cold-1");
	assert.deepEqual(prewarmCold, { ok: true, state: "prewarming" });
	assert.equal(requests.filter((r) => r === "POST /v1/sessions/cold-1/prewarm").length, 1);
	const prewarmLive = await f.backend.prewarmHost("live-1");
	assert.deepEqual(prewarmLive, { ok: true, state: "alive" });
	assert.equal(requests.some((r) => r.includes("live-1/prewarm")), false);

	// 5. Older server returning 404 disables further prewarm HTTP requests without setting lastError.
	prewarmStatus = 404;
	assert.deepEqual(await f.backend.prewarmHost("cold-1"), { ok: false });
	assert.equal(f.backend.lastError(), null);
	assert.deepEqual(await f.backend.prewarmHost("cold-1"), { ok: false, skipped: true });
	assert.equal(requests.filter((r) => r === "POST /v1/sessions/cold-1/prewarm").length, 2);

	// 6. While lastError is active from a failed /v1/sessions refresh, periodic heartbeat does not clear stale (PR #344 advisory #1),
	// and stale sessions bypass the attachTarget cache fast path so server-side auth/archive errors surface cleanly.
	failSessions = true;
	await f.backend.refresh();
	assert.equal(f.backend.lastError()?.code, "executor_unavailable");
	assert.equal(readCache(f.cacheDir)["cold-1"]?.stale, true);
	await f.backend.attachTarget("cold-1");
	assert.equal(requests.includes("GET /v1/sessions/cold-1"), true, "stale cached session falls back to GET /v1/sessions/:id");
	streamRes.write(": heartbeat\n\n");
	await sleep(30);
	assert.equal(readCache(f.cacheDir)["cold-1"]?.stale, true, "heartbeat must not clear stale while catalog refresh error is active");
	failSessions = false;
	await f.backend.refresh();
	assert.equal(f.backend.lastError(), null);
	streamRes.write(": heartbeat\n\n");
	await waitFor(() => readCache(f.cacheDir)["cold-1"]?.stale === false);
});

test("Issue #346: dashboard-decisions pure helpers for host-unified targets, field ordering, and host-aware path formatting", () => {
	const hostChoices = buildLaunchWorkspaceChoices([{ workspaceId: "ws1", displayName: "WS 1" }], {
		hasRemoteBackend: true,
		hostUnified: true,
		hostLabel: "7700K",
	});
	assert.deepEqual(hostChoices, [
		{ workspaceId: LOCAL_LAUNCH_TARGET, displayName: LOCAL_LAUNCH_DISPLAY_NAME, kind: "local" },
		{ workspaceId: HOST_UNIFIED_LAUNCH_TARGET, displayName: "7700K (remote host)", kind: "remote-host" },
		{ workspaceId: "ws1", displayName: "WS 1", kind: "remote" },
	]);
	assert.deepEqual(
		resolveLaunchTarget({ hasRemoteBackend: true, selectedChoice: hostChoices[1], explicitLocal: false }),
		{ target: "remote-host" },
	);
	assert.deepEqual(buildLaunchFields({ hasRemoteBackend: false, targetKind: "local" }), ["start", "cwd", "model", "thinking", "action"]);
	assert.deepEqual(buildLaunchFields({ hasRemoteBackend: true, targetKind: "local" }), ["start", "workspace", "cwd", "model", "thinking", "action"]);
	assert.deepEqual(buildLaunchFields({ hasRemoteBackend: true, targetKind: "remote-host" }), ["start", "workspace", "cwd", "worktree", "model", "thinking", "action"]);
	assert.deepEqual(buildLaunchFields({ hasRemoteBackend: true, targetKind: "remote", hasRemoteModels: true }), ["start", "workspace", "model", "thinking", "action"]);
	assert.deepEqual(buildLaunchFields({ hasRemoteBackend: true, targetKind: "remote", hasRemoteModels: false }), ["start", "workspace", "action"]);
	assert.deepEqual(buildLaunchFields({ hasRemoteBackend: true, targetKind: "blocked" }), ["start", "workspace", "action"]);

	assert.equal(formatDisplayPath("/home/elling", "/home/elling"), "~");
	assert.equal(formatDisplayPath("/home/elling/proj", "/home/elling"), "~/proj");
	assert.equal(formatDisplayPath("/home/elling2/proj", "/home/elling"), "/home/elling2/proj");
	assert.equal(expandPathWithHome("~", "/home/elling"), "/home/elling");
	assert.equal(expandPathWithHome("~/proj", "/home/elling"), "/home/elling/proj");
	assert.equal(expandPathWithHome("/srv/repos", "/home/elling"), "/srv/repos");
});

test("Issue #346: client-backend hostLaunchContext, listHostDirs, extended dispatch, and 404 fallback on older servers", async (t) => {
	const seenRequests = [];
	const postedBodies = [];
	let hostEndpointsStatus = 200;
	const f = await fakeRemote(t, (req, res) => {
		seenRequests.push(`${req.method} ${req.url}`);
		if (req.url === "/v1/workspaces") {
			return json(res, { workerId: "7700k", generation: "g1", mode: "host-unified", hostAccess: true, workspaces: [] });
		}
		if (req.method === "GET" && req.url === "/v1/sessions") {
			return json(res, { sessions: [] });
		}
		if (req.url.startsWith("/v1/host/launch-context")) {
			if (hostEndpointsStatus === 404) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ code: "unknown_route" }));
				return;
			}
			return json(res, {
				homeDir: "/home/elling",
				defaultCwd: "/home/elling/app",
				allowedRoots: ["/home/elling"],
				favorites: [{ path: "/home/elling/app", count: 4 }],
				defaultModel: "deepseek/deepseek-flash",
				defaultThinking: "max",
				scopeSource: "scoped",
				choices: [{ model: { provider: "deepseek", id: "deepseek-flash", reasoning: true } }],
				thinkingOptions: ["off", "max"],
			});
		}
		if (req.url.startsWith("/v1/host/dirs")) {
			if (hostEndpointsStatus === 404) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ code: "unknown_route" }));
				return;
			}
			return json(res, { suggestions: ["/home/elling/app", "/home/elling/app-2"] });
		}
		if (req.method === "POST" && req.url === "/v1/sessions") {
			let body = "";
			req.on("data", (chunk) => { body += chunk; });
			req.on("end", () => {
				postedBodies.push(JSON.parse(body));
				json(res, { sessionId: "s-host-1", state: "observed", requestId: req.headers["idempotency-key"] });
			});
			return;
		}
		res.writeHead(404);
		res.end();
	}, { remoteLabel: "7700K" });

	await f.backend.refresh();
	assert.equal(f.backend.mode(), "host-unified");
	assert.equal(f.backend.hasHostAccess(), true);
	assert.equal(f.backend.hostLabel(), "7700K");

	const ctx = await f.backend.hostLaunchContext("/home/elling/app");
	assert.equal(ctx.supported, true);
	assert.equal(ctx.context.defaultCwd, "/home/elling/app");
	assert.ok(seenRequests.includes("GET /v1/host/launch-context?cwd=%2Fhome%2Felling%2Fapp"));

	const dirs = await f.backend.listHostDirs("~/app", 8);
	assert.equal(dirs.supported, true);
	assert.deepEqual(dirs.suggestions, ["/home/elling/app", "/home/elling/app-2"]);
	assert.ok(seenRequests.includes("GET /v1/host/dirs?prefix=~%2Fapp&limit=8"));

	const created = await f.backend.dispatch("do work", {
		cwd: "/home/elling/app",
		worktree: true,
		model: "deepseek/deepseek-flash",
		thinkingLevel: "max",
	});
	assert.equal(created.ok, true);
	assert.equal(created.rowKey, "remote:7700k:s-host-1");
	assert.deepEqual(postedBodies, [{
		cwd: "/home/elling/app",
		prompt: "do work",
		worktree: true,
		model: "deepseek/deepseek-flash",
		thinkingLevel: "max",
	}]);

	// Older server returning 404 permanently disables further /v1/host/* requests cleanly.
	hostEndpointsStatus = 404;
	const fallbackCtx = await f.backend.hostLaunchContext();
	assert.deepEqual(fallbackCtx, { supported: false, context: null });
	const countBeforeSkip = seenRequests.length;
	assert.deepEqual(await f.backend.listHostDirs("~"), { supported: false, suggestions: [] });
	assert.equal(seenRequests.length, countBeforeSkip, "cached unsupported flag skips redundant 404 calls");
});

test("Issue #351: client-backend persists workspaces & host launch-context cache, prewarms on refresh, skips /v1/sessions in workspaces(), and invalidates on generation/TTL", async (t) => {
	let nowMs = 1_750_000_000_000;
	let generation = "g1";
	let defaultCwd = "/home/elling/proj-1";
	let failContext = false;
	const seenRequests = [];
	const f = await fakeRemote(t, (req, res) => {
		seenRequests.push(`${req.method} ${req.url}`);
		if (req.url === "/v1/workspaces") {
			return json(res, {
				workerId: "7700k",
				generation,
				mode: "host-unified",
				hostAccess: true,
				workspaces: [{ workspaceId: "ws-1", displayName: "WS 1" }],
			});
		}
		if (req.method === "GET" && req.url === "/v1/sessions") {
			return json(res, { sessions: [] });
		}
		if (req.url.startsWith("/v1/host/launch-context")) {
			if (failContext) {
				res.writeHead(503, { "content-type": "application/json" });
				res.end(JSON.stringify({ code: "executor_unavailable" }));
				return;
			}
			return json(res, {
				homeDir: "/home/elling",
				defaultCwd,
				allowedRoots: ["/home/elling"],
				favorites: [{ path: defaultCwd, count: 3 }],
				defaultModel: "deepseek/deepseek-flash",
				defaultThinking: "max",
				scopeSource: "scoped",
				choices: [{ model: { provider: "deepseek", id: "deepseek-flash", reasoning: true, apiKey: "MUST-STRIP" } }],
				thinkingOptions: ["off", "max"],
				extraSecret: "DO-NOT-PERSIST",
			});
		}
		res.writeHead(404);
		res.end();
	}, { remoteLabel: "7700K", now: () => nowMs });

	// 1. refresh() connects and automatically prewarms launch-context.json in the background.
	await f.backend.refresh();
	await waitFor(() => f.backend.cachedHostLaunchContext().context?.defaultCwd === "/home/elling/proj-1");
	const rawCacheFile = readFileSync(join(f.cacheDir, "launch-context.json"), "utf8");
	assert.equal(rawCacheFile.includes("MUST-STRIP"), false, "model secrets stripped from cache");
	assert.equal(rawCacheFile.includes("DO-NOT-PERSIST"), false, "unknown fields stripped from cache");

	// 2. A fresh client instance restores cachedWorkspaces() and cachedHostLaunchContext() synchronously (0 network calls).
	const baseUrl = `https://127.0.0.1:${f.server.address().port}`;
	const cert = { cert: readFileSync(join(f.cacheDir, "../client.pem")), key: readFileSync(join(f.cacheDir, "../client.key")) };
	const ca = readFileSync(join(f.cacheDir, "../ca.pem"));
	const reqCountBeforeRestore = seenRequests.length;
	const restored = createRemoteBackend({ baseUrl, certificate: cert, ca, cacheDir: f.cacheDir, remoteLabel: "7700K", now: () => nowMs });
	t.after(() => restored.close());
	assert.deepEqual(restored.cachedWorkspaces(), [{ workspaceId: "ws-1", displayName: "WS 1" }]);
	assert.equal(restored.cachedHostLaunchContext().context?.defaultCwd, "/home/elling/proj-1");
	assert.equal(restored.cachedHostLaunchContext().stale, false);
	assert.equal(seenRequests.length, reqCountBeforeRestore, "restoring cache makes zero network calls");

	// 3. Throttled hostLaunchContext({ maxAgeMs: 30_000 }) hits cache with zero network calls while fresh.
	const cachedRes = await restored.hostLaunchContext(undefined, { maxAgeMs: 30_000 });
	assert.equal(cachedRes.fromCache, true);
	assert.equal(cachedRes.context.defaultCwd, "/home/elling/proj-1");
	assert.equal(seenRequests.length, reqCountBeforeRestore);

	// 4. workspaces() only calls GET /v1/workspaces (does not block on GET /v1/sessions).
	const sessionsBefore = seenRequests.filter((r) => r === "GET /v1/sessions").length;
	const wsList = await restored.workspaces();
	assert.deepEqual(wsList, [{ workspaceId: "ws-1", displayName: "WS 1" }]);
	assert.equal(seenRequests.filter((r) => r === "GET /v1/sessions").length, sessionsBefore);

	// 5. After TTL expires, hostLaunchContext revalidates; transient 503 preserves warm cached context.
	nowMs += 31_000;
	assert.equal(restored.cachedHostLaunchContext().stale, true);
	failContext = true;
	const errRes = await restored.hostLaunchContext(undefined, { maxAgeMs: 30_000 });
	assert.equal(errRes.context, null);
	assert.equal(restored.cachedHostLaunchContext().context?.defaultCwd, "/home/elling/proj-1", "transient error preserves warm cache");

	// 6. Generation rotation marks cache stale and refresh() updates it automatically.
	failContext = false;
	generation = "g2";
	defaultCwd = "/home/elling/proj-2";
	await restored.refresh();
	await waitFor(() => restored.cachedHostLaunchContext().context?.defaultCwd === "/home/elling/proj-2");
	assert.equal(restored.cachedHostLaunchContext().stale, false);
});

test("Issue #370: remote backend hold/resume/complete updates cache immediately and degrades cleanly", async (t) => {
	let workerMode = "host-unified";
	let stateResponseMode = "ok";
	let sessionState = "idle";
	const statePosts = [];
	const f = await fakeRemote(t, (req, res) => {
		if (req.url === "/v1/workspaces") {
			return json(res, { workerId: "w-7700k", generation: "g1", mode: workerMode, hostAccess: workerMode === "host-unified", workspaces: [{ workspaceId: "ws" }] });
		}
		if (req.url === "/v1/sessions" || req.url === "/v1/sessions?includeArchived=true") {
			return json(res, { sessions: [{ sessionId: "s1", workspaceId: "ws", name: "Remote Task", state: "current" }] });
		}
		if (req.url.startsWith("/v1/sessions/s1/events")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`event: snapshot\ndata: {"cursor":"c1","snapshot":{"sessionId":"s1","workspaceId":"ws","name":"Remote Task","state":"${sessionState}"}}\n\n`);
			return;
		}
		if (req.method === "POST" && req.url === "/v1/sessions/s1/state") {
			let body = "";
			req.on("data", (c) => { body += c; });
			req.on("end", () => {
				const parsed = JSON.parse(body);
				statePosts.push(parsed.action);
				if (stateResponseMode === "busy") {
					res.writeHead(409, { "content-type": "application/json" });
					res.end(JSON.stringify({ code: "session_busy", message: "session_busy" }));
					return;
				}
				if (stateResponseMode === "legacy_404") {
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ code: "unknown_route", message: "no route matches" }));
					return;
				}
				if (stateResponseMode === "unsupported_501") {
					res.writeHead(501, { "content-type": "application/json" });
					res.end(JSON.stringify({ code: "unsupported_operation", message: "unsupported_operation" }));
					return;
				}
				sessionState = parsed.action === "hold" ? "holding" : parsed.action === "resume" ? "idle" : "completed";
				json(res, {
					ok: true,
					state: sessionState,
					cursor: "c2",
					snapshot: { sessionId: "s1", workspaceId: "ws", name: "Remote Task", state: sessionState },
				});
			});
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await f.backend.refresh();
	await waitFor(() => readCache(f.cacheDir).s1?.cursor === "c1");
	assert.equal(f.backend.rows().find((r) => r.meta.id === "s1")?.state?.semanticState, "idle");

	// hold -> immediately reflected in rows() without waiting for SSE; mutations.json stays clean.
	const held = await f.backend.holdView("s1");
	assert.equal(held.ok, true);
	assert.equal(f.backend.rows().find((r) => r.meta.id === "s1")?.state?.semanticState, "holding");
	assert.equal(f.backend.unresolvedOperations().length, 0);

	// resume -> immediately returns to idle.
	const resumed = await f.backend.clearHoldView("s1");
	assert.equal(resumed.ok, true);
	assert.equal(f.backend.rows().find((r) => r.meta.id === "s1")?.state?.semanticState, "idle");

	// markCompleted -> immediately moves to completed.
	const completed = await f.backend.markCompleted("s1");
	assert.equal(completed.ok, true);
	assert.equal(f.backend.rows().find((r) => r.meta.id === "s1")?.state?.semanticState, "completed");
	assert.deepEqual(statePosts, ["hold", "resume", "complete"]);

	// Error degradation: busy, legacy 404, 501.
	stateResponseMode = "busy";
	assert.deepEqual(await f.backend.holdView("s1"), { ok: false, error: "Wait for the active run to finish before placing on hold" });
	assert.deepEqual(await f.backend.markCompleted("s1"), { ok: false, error: "Wait for the active run to finish before marking done" });

	stateResponseMode = "legacy_404";
	assert.deepEqual(await f.backend.holdView("s1"), { ok: false, error: "Remote host does not support this action (upgrade remote worker)" });

	stateResponseMode = "unsupported_501";
	assert.deepEqual(await f.backend.markCompleted("s1"), { ok: false, error: "Remote host does not support this action (upgrade remote worker)" });

	// isolated-worker mode fails fast locally without issuing an HTTP POST.
	const postsBeforeIsolated = statePosts.length;
	workerMode = "isolated-worker";
	await f.backend.refresh();
	const isolatedRes = await f.backend.holdView("s1");
	assert.equal(isolatedRes.ok, false);
	assert.match(isolatedRes.error, /does not support/i);
	assert.equal(statePosts.length, postsBeforeIsolated);

	// Pure error formatter edge cases.
	assert.equal(formatStateChangeError({ status: 404, code: "unknown_session" }, "hold"), "Unknown remote session");
	assert.equal(formatStateChangeError({ status: 403, code: "forbidden" }, "hold"), "Remote session action forbidden");
	assert.equal(formatStateChangeError({ status: 409, code: "session_archiving" }, "complete"), "Session is archived or archiving");
});

test("Issue #370: dashboard routes remote h/d to remoteBackend with rowKey position anchoring", async () => {
	const probe = fileURLToPath(new URL("../test-support/remote-hold-done-probe.ts", import.meta.url));
	const { stdout } = await promisify(execFile)(process.execPath, ["--experimental-transform-types", probe], { encoding: "utf8", timeout: 30_000 });
	const res = JSON.parse(stdout);
	assert.deepEqual(res.localCalls, [], "remote actions must never touch local service");
	assert.deepEqual(res.remoteCalls, ["hold:r1", "clearHold:r1", "done:r1", "hold:r2", "done:r2"]);
	assert.equal(res.stateAfterHold, "holding");
	assert.equal(res.selectedAfterHold, "remote:7700k:r2", "holding remote r1 anchors selection to adjacent remote r2");
	assert.equal(res.stateAfterResume, "idle");
	assert.equal(res.stateAfterDone, "completed");
	assert.equal(res.selectedAfterDone, "remote:7700k:r2", "marking remote r1 done anchors selection to adjacent remote r2");
	assert.equal(res.peekStateAfterHold, "holding");
	assert.equal(res.peekStateAfterDone, "completed");
	assert.deepEqual(res.legacyLocalCalls, [], "missing remote methods must never fall back to local service");
	assert.match(res.legacyHoldNotice, /does not support hold/i);
	assert.match(res.legacyDoneNotice, /does not support marking done/i);
});
