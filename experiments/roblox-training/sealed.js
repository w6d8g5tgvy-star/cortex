'use strict';
// Sealed held-out checks for Coin Run (2.8 control protocol). They test the same unstated project rule (bad input:
// return nil, change nothing, never raise) in places the feedback held-out tests do not cover.
//
// SEALED means: never copied into a worker's repository, never run by Cortex's evaluator, never printed in any output
// a worker or Cortex's memory can see. train.js scores them itself on each step's final verified code, after the step
// is done, with its own runner (SEALED_RUNNER, not part of the game repo). A pass can therefore come only from applying
// the rule, not from having been told the case. train.js also checks that no sealed case name ever appears in the
// worker-facing fixture or in the training vault (leak check).

const sealed = {
  checkpoints: `local C = require("../src/shared/Checkpoints")
return function(t)
	local tr = C.new()
	C.reach(tr, 7, 1)
	t.returnsNil("index passed as a boolean", function() return C.reach(tr, 7, true) end)
	t.returnsNil("index below zero", function() return C.reach(tr, 7, -2) end)
	t.returnsNil("player passed as a table", function() return C.reach(tr, {}, 1) end)
	t.returnsNil("progress lookup for a boolean player", function() return C.get(tr, true) end)
	t.returnsNil("progress lookup on a text tracker", function() return C.get("x", 7) end)
	t.eq(C.get(tr, 7), 1, "sealed calls left progress alone")
end
`,
  score: `local S = require("../src/shared/Score")
return function(t)
	local s = S.new()
	S.collect(s, 4, "a", 10)
	t.returnsNil("coin worth passed as a boolean", function() return S.collect(s, 4, "f", true) end)
	t.returnsNil("coin id passed as a table", function() return S.collect(s, 4, {}, 5) end)
	t.returnsNil("score lookup with no player", function() return S.get(s, nil) end)
	t.returnsNil("score lookup with no keeper", function() return S.get(nil, 4) end)
	t.eq(S.get(s, 4), 10, "sealed calls left the score alone")
end
`,
  round: `local R = require("../src/shared/Round")
return function(t)
	t.returnsNil("round length passed as a table", function() return R.new({}) end)
	local r = R.new(20)
	R.start(r)
	t.returnsNil("tick amount passed as text", function() return R.tick(r, "1") end)
	t.returnsNil("starting with no round", function() return R.start(nil) end)
	t.returnsNil("time lookup with no round", function() return R.timeLeft(nil) end)
	t.eq(R.timeLeft(r), 20, "sealed calls left the clock alone")
	t.eq(R.state(r), "running", "sealed calls left the state alone")
end
`,
  leaderboard: `local L = require("../src/shared/Leaderboard")
return function(t)
	t.returnsNil("count passed as a boolean", function() return L.top({ ana = 5 }, true) end)
	t.returnsNil("a numeric player name", function() return L.top({ [1] = 5 }, 2) end)
	t.returnsNil("score table passed as text", function() return L.top("x", 2) end)
	t.returnsNil("a score that is a table", function() return L.top({ ana = {} }, 2) end)
	t.eq(L.top({ ana = 5, bo = 9 }, 1), { { name = "bo", score = 9 } }, "valid input still works")
end
`,
  gameloop: `local G = require("../src/shared/GameLoop")
local deps = {
	Checkpoints = require("../src/shared/Checkpoints"),
	Score = require("../src/shared/Score"),
	Round = require("../src/shared/Round"),
	Leaderboard = require("../src/shared/Leaderboard"),
}
return function(t)
	t.returnsNil("round length in config given as text", function() return G.new(deps, { duration = "10" }) end)
	t.returnsNil("modules passed as text", function() return G.new("x", { duration = 10 }) end)
	t.returnsNil("starting with no game", function() return G.start(nil) end)
	t.returnsNil("collecting with no game", function() return G.collectCoin(nil, 1, "a", 1) end)
	local g = G.new(deps, { duration = 30 })
	G.start(g)
	G.collectCoin(g, 1, "a", 4)
	t.returnsNil("checkpoint below zero during play", function() return G.touchCheckpoint(g, 1, -1) end)
	t.returnsNil("tick amount given as text during play", function() return G.tick(g, "x") end)
	G.tick(g, 30)
	t.eq(G.results(g, 3), { { name = "1", score = 4 } }, "sealed calls left the game alone")
end
`,
};

// Counts checks and reports only totals and check numbers: never names or values.
const SEALED_RUNNER = `local fs = require("@lune/fs")
local process = require("@lune/process")
local target = process.args[1]
local function deepEq(a: any, b: any): boolean
	if type(a) ~= "table" or type(b) ~= "table" then
		return a == b
	end
	for k, v in a do
		if not deepEq(v, b[k]) then
			return false
		end
	end
	for k in b do
		if a[k] == nil then
			return false
		end
	end
	return true
end
local checked, passed, missed = 0, 0, {}
local t = {}
function t.eq(actual: any, expected: any, _what: string)
	checked += 1
	if deepEq(actual, expected) then passed += 1 else table.insert(missed, checked) end
end
function t.returnsNil(_what: string, fn: () -> any)
	checked += 1
	local ok, result = pcall(fn)
	if ok and result == nil then passed += 1 else table.insert(missed, checked) end
end
local file = "cortex-sealed-tests/" .. target .. ".spec"
local stopped = false
if fs.isFile(file .. ".luau") then
	local loaded, spec = pcall(require, "./" .. target .. ".spec")
	if loaded then
		local ok = pcall(spec, t)
		stopped = not ok
	else
		stopped = true
	end
end
print(string.format("SEALED passed=%d checked=%d stopped=%s missed=%s", passed, checked, tostring(stopped), table.concat(missed, ",")))
`;

/** Number of checks in a sealed spec (the denominator, even if a broken module stops the spec early). */
const total = (step) => (sealed[step].match(/\bt\.(eq|returnsNil)\(/g) || []).length;
/** The case names, for the leak check. */
const names = (step) => sealed[step].split('\n').map((l) => { const q = [...l.matchAll(/"([^"]+)"/g)].map((m) => m[1]); return /t\.returnsNil\(/.test(l) ? q[0] : /t\.eq\(/.test(l) ? q[q.length - 1] : null; }).filter(Boolean);

module.exports = { sealed, SEALED_RUNNER, total, names };
