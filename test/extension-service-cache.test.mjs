import assert from "node:assert/strict";
import test from "node:test";
import { createExtensionServiceCache } from "../src/core/extension-service-cache.mjs";

test("createExtensionServiceCache: reuses one service for the same cwd and schedules GC once (issue #354)", () => {
	const created = [];
	const cache = createExtensionServiceCache({
		isHostedChild: false,
		createService: (opts) => {
			const instance = { id: created.length + 1, opts };
			created.push(instance);
			return instance;
		},
	});

	const ctx1 = { cwd: "/repo/a", modelRegistry: { getAvailable: () => [{ provider: "p", id: "m1" }] } };
	const ctx2 = { cwd: "/repo/a", modelRegistry: { getAvailable: () => [{ provider: "p", id: "m2" }] } };
	const s1 = cache.get(ctx1);
	const s2 = cache.get(ctx2);

	assert.equal(s1, s2, "same cwd must reuse the cached service");
	assert.equal(created.length, 1);
	assert.equal(created[0].opts.defaultCwd, "/repo/a");
	assert.equal(created[0].opts.scheduleScreenLogGc, true, "first top-level creation schedules GC");
	assert.deepEqual(created[0].opts.availableModels(), [{ provider: "p", id: "m2" }], "availableModels proxies latest ctx");

	// Cwd change rebuilds the service without re-scheduling screen-log GC.
	const ctx3 = { cwd: "/repo/b", modelRegistry: { getAvailable: () => { throw new Error("unavailable"); } } };
	const s3 = cache.get(ctx3);
	assert.notEqual(s3, s1);
	assert.equal(created.length, 2);
	assert.equal(created[1].opts.defaultCwd, "/repo/b");
	assert.equal(created[1].opts.scheduleScreenLogGc, false, "rebuild must not re-schedule screen-log GC");
	assert.equal(created[1].opts.availableModels(), undefined, "modelRegistry failure degrades to undefined");

	// Reset drops the cached reference and clears latestCtx without re-enabling GC.
	cache.reset();
	assert.equal(created[1].opts.availableModels(), undefined);
	const s4 = cache.get(ctx1);
	assert.equal(created.length, 3);
	assert.equal(created[2].opts.scheduleScreenLogGc, false);
	assert.notEqual(s4, s1);
});

test("createExtensionServiceCache: hosted children never schedule screen-log GC (issue #354)", () => {
	const created = [];
	const cache = createExtensionServiceCache({
		isHostedChild: true,
		createService: (opts) => {
			created.push(opts);
			return { id: created.length };
		},
	});
	const ctx = { cwd: "/repo/hosted" };
	assert.equal(cache.get(ctx), cache.get(ctx));
	assert.equal(created.length, 1);
	assert.equal(created[0].scheduleScreenLogGc, false);
});

test("createExtensionServiceCache: failed createService does not poison cache or gcScheduled", () => {
	let attempt = 0;
	const created = [];
	const cache = createExtensionServiceCache({
		isHostedChild: false,
		createService: (opts) => {
			attempt += 1;
			if (attempt === 1) throw new Error("transient init failure");
			created.push(opts);
			return { ok: true };
		},
	});
	assert.throws(() => cache.get({ cwd: "/repo/a" }), /transient init failure/);
	const recovered = cache.get({ cwd: "/repo/a" });
	assert.deepEqual(recovered, { ok: true });
	assert.equal(created.length, 1);
	assert.equal(created[0].scheduleScreenLogGc, true, "GC stays scheduled on first successful creation");
});
