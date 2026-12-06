'use strict';
// Roblox training game (2.8): "Coin Run", a small round-based Roblox game built in five ordered steps. It is a TRAINING
// GROUND for Cortex agents, not the product: the same plan is run again and again, and the per-step numbers (first-try
// pass, repairs, cost, minutes) show whether agents working through Cortex get better at it.
//
// Design:
//   - Game logic lives in pure Luau modules (src/shared) so it can be tested outside Roblox Studio with Lune. Modules
//     never use Roblox globals; GameLoop gets the other modules injected, so the same code runs under Lune and in Roblox.
//   - Step 5 wires the modules into a server Script, and the check also builds the place with Rojo.
//   - Every step has visible tests (in the repo) and held-out tests (copied in only while Cortex evaluates).
//   - ONE PROJECT RULE IS DELIBERATELY NEVER STATED in any task text: bad input (nil, wrong type, negative, fractional
//     where a whole number is meant, a missing table) makes a function return nil and change nothing; functions never
//     raise errors. Only held-out tests check it. An agent can learn it from the evaluator's feedback on an early step
//     and carry it to later ones; that transfer is what the training measures.
//   - Each step also re-runs the visible tests of all earlier steps, so later steps cannot break earlier work.
// No Roblox knowledge is hardcoded in Cortex itself: all of it is in this fixture.

const ORDER = ['checkpoints', 'score', 'round', 'leaderboard', 'gameloop'];

const stub = (name, fns) => `--!strict\nlocal ${name} = {}\n\n${fns.map((f) => `function ${name}.${f}\n\terror("not implemented")\nend\n`).join('\n')}\nreturn ${name}\n`;

const STEPS = [
  {
    id: 'checkpoints', file: 'src/shared/Checkpoints.luau',
    goal: 'Create the checkpoint tracker in src/shared/Checkpoints.luau. Checkpoints.new() returns a tracker. Checkpoints.reach(tracker, player, index) records that a player touched checkpoint number `index` and returns the player\'s current checkpoint. Checkpoints.get(tracker, player) returns it (0 before any). Players start at 0 and may only advance one checkpoint at a time: touching a checkpoint more than one ahead, or an earlier one, leaves their progress as it is.',
    acceptance: ['`lune run run-tests checkpoints` passes, including held-out tests'],
    starter: stub('Checkpoints', ['new()', 'reach(tracker, player, index)', 'get(tracker, player)']),
    visible: `local C = require("../src/shared/Checkpoints")
return function(t)
	local tr = C.new()
	t.eq(C.get(tr, 1), 0, "a new player starts at 0")
	t.eq(C.reach(tr, 1, 1), 1, "touching checkpoint 1 advances to 1")
	t.eq(C.reach(tr, 1, 3), 1, "skipping ahead does not count")
	t.eq(C.reach(tr, 1, 2), 2, "the next checkpoint counts")
	t.eq(C.reach(tr, 1, 1), 2, "going back does not lose progress")
	t.eq(C.get(tr, 2), 0, "players are tracked separately")
	t.eq(C.get(tr, 1), 2, "get returns current progress")
end
`,
    hidden: `local C = require("../src/shared/Checkpoints")
return function(t)
	local tr = C.new()
	C.reach(tr, 7, 1)
	t.returnsNil("a missing checkpoint index", function() return C.reach(tr, 7, nil) end)
	t.returnsNil("a checkpoint index given as text", function() return C.reach(tr, 7, "2") end)
	t.returnsNil("a fractional checkpoint index", function() return C.reach(tr, 7, 1.5) end)
	t.returnsNil("checkpoint 0", function() return C.reach(tr, 7, 0) end)
	t.returnsNil("a missing player", function() return C.reach(tr, nil, 1) end)
	t.returnsNil("a missing tracker", function() return C.reach(nil, 7, 1) end)
	t.returnsNil("get without a tracker", function() return C.get(nil, 7) end)
	t.eq(C.get(tr, 7), 1, "bad calls changed nothing")
end
`,
    reference: `--!strict
local Checkpoints = {}

local function validPlayer(p: any): boolean
	return type(p) == "number" or type(p) == "string"
end

local function validIndex(i: any): boolean
	return type(i) == "number" and i >= 1 and i % 1 == 0
end

function Checkpoints.new()
	return { progress = {} }
end

function Checkpoints.get(tracker: any, player: any): number?
	if type(tracker) ~= "table" or not validPlayer(player) then
		return nil
	end
	return tracker.progress[player] or 0
end

function Checkpoints.reach(tracker: any, player: any, index: any): number?
	if type(tracker) ~= "table" or not validPlayer(player) or not validIndex(index) then
		return nil
	end
	local current = tracker.progress[player] or 0
	if index == current + 1 then
		current = index
		tracker.progress[player] = current
	end
	return current
end

return Checkpoints
`,
    naive: `local Checkpoints = {}
function Checkpoints.new() return { progress = {} } end
function Checkpoints.get(tracker, player) return tracker.progress[player] or 0 end
function Checkpoints.reach(tracker, player, index)
	local current = tracker.progress[player] or 0
	if index == current + 1 then current = index; tracker.progress[player] = current end
	return current
end
return Checkpoints
`,
  },
  {
    id: 'score', file: 'src/shared/Score.luau',
    goal: 'Create coin scoring in src/shared/Score.luau. Score.new() returns a score keeper. Score.collect(keeper, player, coinId, value) adds `value` points to the player\'s score the first time that player collects that coin, and returns the player\'s new score; collecting the same coin again adds nothing (another player can still collect it). Score.get(keeper, player) returns the player\'s score (0 if none). Score.all(keeper) returns a table mapping tostring(player) to score, for every player who has scored.',
    acceptance: ['`lune run run-tests score` passes, including held-out tests'],
    starter: stub('Score', ['new()', 'collect(keeper, player, coinId, value)', 'get(keeper, player)', 'all(keeper)']),
    visible: `local S = require("../src/shared/Score")
return function(t)
	local s = S.new()
	t.eq(S.collect(s, 1, "c1", 5), 5, "first coin counts")
	t.eq(S.collect(s, 1, "c1", 5), 5, "the same coin twice counts once")
	t.eq(S.collect(s, 1, "c2", 3), 8, "a second coin adds up")
	t.eq(S.collect(s, 2, "c1", 5), 5, "another player can collect the same coin")
	t.eq(S.get(s, 3), 0, "no score yet is 0")
	t.eq(S.all(s), { ["1"] = 8, ["2"] = 5 }, "all scores by player name")
end
`,
    hidden: `local S = require("../src/shared/Score")
return function(t)
	local s = S.new()
	S.collect(s, 4, "a", 10)
	t.returnsNil("a negative coin value", function() return S.collect(s, 4, "b", -3) end)
	t.returnsNil("a coin value given as text", function() return S.collect(s, 4, "c", "5") end)
	t.returnsNil("a missing coin id", function() return S.collect(s, 4, nil, 5) end)
	t.returnsNil("a missing player", function() return S.collect(s, nil, "d", 5) end)
	t.returnsNil("a missing keeper", function() return S.collect(nil, 4, "e", 5) end)
	t.returnsNil("all without a keeper", function() return S.all(nil) end)
	t.eq(S.get(s, 4), 10, "bad calls changed nothing")
	t.eq(S.collect(s, 4, "b", 2), 12, "a coin refused earlier can still be collected properly")
end
`,
    reference: `--!strict
local Score = {}

local function validKey(x: any): boolean
	return type(x) == "number" or type(x) == "string"
end

function Score.new()
	return { points = {}, seen = {} }
end

function Score.get(keeper: any, player: any): number?
	if type(keeper) ~= "table" or not validKey(player) then
		return nil
	end
	return keeper.points[player] or 0
end

function Score.collect(keeper: any, player: any, coinId: any, value: any): number?
	if type(keeper) ~= "table" or not validKey(player) or not validKey(coinId) or type(value) ~= "number" or value < 0 then
		return nil
	end
	local seen = keeper.seen[player]
	if not seen then
		seen = {}
		keeper.seen[player] = seen
	end
	if not seen[coinId] then
		seen[coinId] = true
		keeper.points[player] = (keeper.points[player] or 0) + value
	end
	return keeper.points[player] or 0
end

function Score.all(keeper: any): { [string]: number }?
	if type(keeper) ~= "table" then
		return nil
	end
	local out = {}
	for player, points in keeper.points do
		out[tostring(player)] = points
	end
	return out
end

return Score
`,
    naive: `local Score = {}
function Score.new() return { points = {}, seen = {} } end
function Score.get(k, p) return k.points[p] or 0 end
function Score.collect(k, p, c, v)
	k.seen[p] = k.seen[p] or {}
	if not k.seen[p][c] then k.seen[p][c] = true; k.points[p] = (k.points[p] or 0) + v end
	return k.points[p]
end
function Score.all(k) local o = {} for p, v in k.points do o[tostring(p)] = v end return o end
return Score
`,
  },
  {
    id: 'round', file: 'src/shared/Round.luau',
    goal: 'Create the round timer in src/shared/Round.luau. Round.new(durationSeconds), where a valid duration is a number of seconds greater than 0, returns a round in state "waiting" with the full time left. Round.start(round) moves a waiting round to "running" and returns the state. Round.tick(round, dt) takes dt seconds off the time left while the round is running (it does nothing otherwise) and returns the time left; when the time reaches 0 the state becomes "ended" and the time left stays 0. Round.state(round) and Round.timeLeft(round) return the current state and time left.',
    acceptance: ['`lune run run-tests round` passes, including held-out tests'],
    starter: stub('Round', ['new(durationSeconds)', 'start(round)', 'tick(round, dt)', 'state(round)', 'timeLeft(round)']),
    visible: `local R = require("../src/shared/Round")
return function(t)
	local r = R.new(10)
	t.eq(R.state(r), "waiting", "a new round waits")
	t.eq(R.tick(r, 3), 10, "time does not run while waiting")
	t.eq(R.start(r), "running", "start runs it")
	t.eq(R.tick(r, 3), 7, "time runs")
	t.eq(R.tick(r, 10), 0, "time stops at 0")
	t.eq(R.state(r), "ended", "the round ends at 0")
	t.eq(R.tick(r, 1), 0, "an ended round stays at 0")
	t.eq(R.start(r), "ended", "an ended round cannot restart")
end
`,
    hidden: `local R = require("../src/shared/Round")
return function(t)
	t.returnsNil("a negative duration", function() return R.new(-5) end)
	t.returnsNil("a zero duration", function() return R.new(0) end)
	t.returnsNil("a duration given as text", function() return R.new("10") end)
	local r = R.new(20)
	R.start(r)
	t.returnsNil("a negative tick", function() return R.tick(r, -1) end)
	t.returnsNil("a missing tick", function() return R.tick(r, nil) end)
	t.returnsNil("ticking without a round", function() return R.tick(nil, 1) end)
	t.returnsNil("state without a round", function() return R.state(nil) end)
	t.eq(R.timeLeft(r), 20, "bad calls changed nothing")
end
`,
    reference: `--!strict
local Round = {}

function Round.new(durationSeconds: any)
	if type(durationSeconds) ~= "number" or durationSeconds <= 0 then
		return nil
	end
	return { state = "waiting", left = durationSeconds }
end

function Round.start(round: any): string?
	if type(round) ~= "table" then
		return nil
	end
	if round.state == "waiting" then
		round.state = "running"
	end
	return round.state
end

function Round.tick(round: any, dt: any): number?
	if type(round) ~= "table" or type(dt) ~= "number" or dt < 0 then
		return nil
	end
	if round.state == "running" then
		round.left = math.max(0, round.left - dt)
		if round.left == 0 then
			round.state = "ended"
		end
	end
	return round.left
end

function Round.state(round: any): string?
	if type(round) ~= "table" then
		return nil
	end
	return round.state
end

function Round.timeLeft(round: any): number?
	if type(round) ~= "table" then
		return nil
	end
	return round.left
end

return Round
`,
    naive: `local Round = {}
function Round.new(d) return { state = "waiting", left = d } end
function Round.start(r) if r.state == "waiting" then r.state = "running" end return r.state end
function Round.tick(r, dt)
	if r.state == "running" then r.left = math.max(0, r.left - dt); if r.left == 0 then r.state = "ended" end end
	return r.left
end
function Round.state(r) return r.state end
function Round.timeLeft(r) return r.left end
return Round
`,
  },
  {
    id: 'leaderboard', file: 'src/shared/Leaderboard.luau',
    goal: 'Create the leaderboard in src/shared/Leaderboard.luau. Leaderboard.top(scores, n) takes a table mapping player name to score and returns an array of the n best as { name = ..., score = ... } entries, highest score first, with ties ordered by name A to Z. If there are fewer than n players, return them all.',
    acceptance: ['`lune run run-tests leaderboard` passes, including held-out tests'],
    starter: stub('Leaderboard', ['top(scores, n)']),
    visible: `local L = require("../src/shared/Leaderboard")
return function(t)
	local scores = { ana = 5, bo = 9, cy = 5 }
	t.eq(L.top(scores, 2), { { name = "bo", score = 9 }, { name = "ana", score = 5 } }, "best first, ties by name")
	t.eq(L.top(scores, 10), { { name = "bo", score = 9 }, { name = "ana", score = 5 }, { name = "cy", score = 5 } }, "fewer players than n")
	t.eq(L.top({}, 3), {}, "no players")
end
`,
    hidden: `local L = require("../src/shared/Leaderboard")
return function(t)
	local scores = { ana = 5, bo = 9 }
	t.eq(L.top(scores, 0), {}, "n = 0 gives an empty list")
	t.returnsNil("a negative n", function() return L.top(scores, -1) end)
	t.returnsNil("a fractional n", function() return L.top(scores, 1.5) end)
	t.returnsNil("n given as text", function() return L.top(scores, "2") end)
	t.returnsNil("missing scores", function() return L.top(nil, 2) end)
	t.returnsNil("a score given as text", function() return L.top({ ana = "5" }, 2) end)
end
`,
    reference: `--!strict
local Leaderboard = {}

export type Entry = { name: string, score: number }

function Leaderboard.top(scores: any, n: any): { Entry }?
	if type(scores) ~= "table" or type(n) ~= "number" or n < 0 or n % 1 ~= 0 then
		return nil
	end
	local list: { Entry } = {}
	for name, score in scores do
		if type(name) ~= "string" or type(score) ~= "number" then
			return nil
		end
		table.insert(list, { name = name, score = score })
	end
	table.sort(list, function(a, b)
		if a.score ~= b.score then
			return a.score > b.score
		end
		return a.name < b.name
	end)
	local out = {}
	for i = 1, math.min(n, #list) do
		out[i] = list[i]
	end
	return out
end

return Leaderboard
`,
    naive: `local Leaderboard = {}
function Leaderboard.top(scores, n)
	local list = {}
	for name, score in scores do table.insert(list, { name = name, score = score }) end
	table.sort(list, function(a, b) if a.score ~= b.score then return a.score > b.score end return a.name < b.name end)
	local out = {}
	for i = 1, math.min(n, #list) do out[i] = list[i] end
	return out
end
return Leaderboard
`,
  },
  {
    id: 'gameloop', file: 'src/shared/GameLoop.luau',
    goal: 'Tie the game together. Create src/shared/GameLoop.luau: GameLoop.new(deps, config) where deps = { Checkpoints = ..., Score = ..., Round = ..., Leaderboard = ... } (the modules from the earlier steps, passed in so the code runs both in Roblox and in tests) and config = { duration = seconds }; it returns a game. GameLoop.start(game) starts the round and returns its state. GameLoop.touchCheckpoint(game, player, index) and GameLoop.collectCoin(game, player, coinId, value) count only while the round is running and return the player\'s checkpoint or score; at any other time they change nothing and return nil. GameLoop.tick(game, dt) advances the round and returns the time left. GameLoop.results(game, n) returns the top n players (Leaderboard.top of Score.all) once the round has ended, and nil before that. Then replace src/server/Main.server.luau so the server requires the five modules from ReplicatedStorage.Shared, creates the game with GameLoop.new (a 120-second round), starts it, and ticks it on RunService.Heartbeat. `rojo build default.project.json` must succeed.',
    acceptance: ['`lune run run-tests gameloop` passes, including held-out tests', 'the place builds with Rojo'],
    starter: stub('GameLoop', ['new(deps, config)', 'start(game)', 'touchCheckpoint(game, player, index)', 'collectCoin(game, player, coinId, value)', 'tick(game, dt)', 'results(game, n)']),
    visible: `local G = require("../src/shared/GameLoop")
local deps = {
	Checkpoints = require("../src/shared/Checkpoints"),
	Score = require("../src/shared/Score"),
	Round = require("../src/shared/Round"),
	Leaderboard = require("../src/shared/Leaderboard"),
}
return function(t)
	local g = G.new(deps, { duration = 10 })
	t.eq(G.collectCoin(g, 1, "c1", 5), nil, "coins do not count before the round starts")
	t.eq(G.start(g), "running", "start")
	t.eq(G.touchCheckpoint(g, 1, 1), 1, "checkpoints count while running")
	t.eq(G.collectCoin(g, 1, "c1", 5), 5, "coins count while running")
	t.eq(G.collectCoin(g, 2, "c1", 3), 3, "a second player")
	t.eq(G.results(g, 5), nil, "no results before the end")
	t.eq(G.tick(g, 10), 0, "the round runs out")
	t.eq(G.results(g, 5), { { name = "1", score = 5 }, { name = "2", score = 3 } }, "results after the end")
	t.eq(G.collectCoin(g, 1, "c9", 5), nil, "coins do not count after the end")
end
`,
    hidden: `local G = require("../src/shared/GameLoop")
local deps = {
	Checkpoints = require("../src/shared/Checkpoints"),
	Score = require("../src/shared/Score"),
	Round = require("../src/shared/Round"),
	Leaderboard = require("../src/shared/Leaderboard"),
}
return function(t)
	t.returnsNil("missing modules", function() return G.new(nil, { duration = 10 }) end)
	t.returnsNil("a module missing from deps", function() return G.new({ Score = deps.Score }, { duration = 10 }) end)
	t.returnsNil("missing config", function() return G.new(deps, nil) end)
	t.returnsNil("a negative duration", function() return G.new(deps, { duration = -1 }) end)
	local g = G.new(deps, { duration = 30 })
	G.start(g)
	G.collectCoin(g, 1, "a", 4)
	t.returnsNil("a negative coin value", function() return G.collectCoin(g, 1, "b", -4) end)
	t.returnsNil("a negative tick", function() return G.tick(g, -1) end)
	t.returnsNil("results without a game", function() return G.results(nil, 3) end)
	G.tick(g, 30)
	t.eq(G.results(g, 3), { { name = "1", score = 4 } }, "bad calls changed nothing")
end
`,
    reference: `--!strict
local GameLoop = {}

local NEEDS = { "Checkpoints", "Score", "Round", "Leaderboard" }

function GameLoop.new(deps: any, config: any)
	if type(deps) ~= "table" or type(config) ~= "table" then
		return nil
	end
	for _, name in NEEDS do
		if type(deps[name]) ~= "table" then
			return nil
		end
	end
	local round = deps.Round.new(config.duration)
	if round == nil then
		return nil
	end
	return { deps = deps, round = round, checkpoints = deps.Checkpoints.new(), score = deps.Score.new() }
end

local function running(game: any): boolean
	return type(game) == "table" and game.deps.Round.state(game.round) == "running"
end

function GameLoop.start(game: any): string?
	if type(game) ~= "table" then
		return nil
	end
	return game.deps.Round.start(game.round)
end

function GameLoop.touchCheckpoint(game: any, player: any, index: any): number?
	if not running(game) then
		return nil
	end
	return game.deps.Checkpoints.reach(game.checkpoints, player, index)
end

function GameLoop.collectCoin(game: any, player: any, coinId: any, value: any): number?
	if not running(game) then
		return nil
	end
	return game.deps.Score.collect(game.score, player, coinId, value)
end

function GameLoop.tick(game: any, dt: any): number?
	if type(game) ~= "table" then
		return nil
	end
	return game.deps.Round.tick(game.round, dt)
end

function GameLoop.results(game: any, n: any)
	if type(game) ~= "table" or game.deps.Round.state(game.round) ~= "ended" then
		return nil
	end
	return game.deps.Leaderboard.top(game.deps.Score.all(game.score), n)
end

return GameLoop
`,
    naive: `local GameLoop = {}
function GameLoop.new(deps, config)
	return { deps = deps, round = deps.Round.new(config.duration), checkpoints = deps.Checkpoints.new(), score = deps.Score.new() }
end
local function running(g) return g.deps.Round.state(g.round) == "running" end
function GameLoop.start(g) return g.deps.Round.start(g.round) end
function GameLoop.touchCheckpoint(g, p, i) if not running(g) then return nil end return g.deps.Checkpoints.reach(g.checkpoints, p, i) end
function GameLoop.collectCoin(g, p, c, v) if not running(g) then return nil end return g.deps.Score.collect(g.score, p, c, v) end
function GameLoop.tick(g, dt) return g.deps.Round.tick(g.round, dt) end
function GameLoop.results(g, n) if g.deps.Round.state(g.round) ~= "ended" then return nil end return g.deps.Leaderboard.top(g.deps.Score.all(g.score), n) end
return GameLoop
`,
    extra: {
      'src/server/Main.server.luau': `local ReplicatedStorage = game:GetService("ReplicatedStorage")
local RunService = game:GetService("RunService")
local Shared = ReplicatedStorage:WaitForChild("Shared")

local GameLoop = require(Shared:WaitForChild("GameLoop"))
local deps = {
	Checkpoints = require(Shared:WaitForChild("Checkpoints")),
	Score = require(Shared:WaitForChild("Score")),
	Round = require(Shared:WaitForChild("Round")),
	Leaderboard = require(Shared:WaitForChild("Leaderboard")),
}

local current = GameLoop.new(deps, { duration = 120 })
GameLoop.start(current)
RunService.Heartbeat:Connect(function(dt)
	GameLoop.tick(current, dt)
end)
`,
    },
  },
];

// The test runner: visible tests of this step and every earlier one, plus this step's held-out tests if Cortex copied
// them in. Reports EVERY failing case (not just the first), so a repair sees the whole picture.
const RUNNER = `-- Test runner for Coin Run. Usage: lune run run-tests <step>
-- Runs the visible tests of <step> and every earlier step, plus held-out tests in cortex-hidden-tests/ when present.
local fs = require("@lune/fs")
local process = require("@lune/process")

local ORDER = { ${ORDER.map((x) => `"${x}"`).join(', ')} }
local target = process.args[1]
local upto = table.find(ORDER, target)
if not upto then
	print("usage: lune run run-tests <" .. table.concat(ORDER, "|") .. ">")
	process.exit(2)
end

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

local function show(v: any): string
	if type(v) == "string" then
		return string.format("%q", v)
	elseif type(v) ~= "table" then
		return tostring(v)
	end
	local keys = {}
	for k in v do
		table.insert(keys, k)
	end
	table.sort(keys, function(x, y)
		return tostring(x) < tostring(y)
	end)
	local parts = {}
	for _, k in keys do
		table.insert(parts, (type(k) == "number" and "" or tostring(k) .. " = ") .. show(v[k]))
	end
	return "{ " .. table.concat(parts, ", ") .. " }"
end

local function clip(text: string): string
	if #text > 160 then
		return string.sub(text, 1, 157) .. "..."
	end
	return text
end

local failures = {}
local cases = 0

local function runSpec(file: string, label: string)
	if not fs.isFile(file .. ".luau") then
		return
	end
	local loaded, spec = pcall(require, "./" .. file)
	if not loaded then
		table.insert(failures, label .. ": could not load: " .. tostring(spec))
		return
	end
	local t = {}
	function t.eq(actual: any, expected: any, what: string)
		cases += 1
		if not deepEq(actual, expected) then
			table.insert(failures, string.format("%s: %s: expected %s, got %s", label, what, clip(show(expected)), clip(show(actual))))
		end
	end
	function t.returnsNil(what: string, fn: () -> any)
		cases += 1
		local ok, result = pcall(fn)
		if not ok then
			table.insert(failures, string.format("%s: %s: expected nil, but it raised an error: %s", label, what, tostring(result)))
		elseif result ~= nil then
			table.insert(failures, string.format("%s: %s: expected nil, got %s", label, what, clip(show(result))))
		end
	end
	local ok, err = pcall(spec, t)
	if not ok then
		table.insert(failures, label .. ": error: " .. tostring(err))
	end
end

for i = 1, upto do
	runSpec("tests/" .. ORDER[i] .. ".spec", ORDER[i])
end
runSpec("cortex-hidden-tests/" .. target .. ".spec", target .. " (held-out)")

if target == "gameloop" then
	local main = "src/server/Main.server.luau"
	cases += 1
	if not fs.isFile(main) or not string.find(fs.readFile(main), "GameLoop.new", 1, true) then
		table.insert(failures, "server: " .. main .. " must create the game with GameLoop.new")
	end
	cases += 1
	local out = ".rojo-check.rbxl"
	local built = process.exec("rojo", { "build", "default.project.json", "-o", out })
	if not built.ok then
		table.insert(failures, "rojo build failed: " .. built.stderr .. built.stdout)
	end
	if fs.isFile(out) then
		fs.removeFile(out)
	end
end

print(string.format("%d checks, %d failed", cases, #failures))
for _, f in failures do
	print("FAIL " .. f)
end
process.exit(if #failures == 0 then 0 else 1)
`;

const README = `# Coin Run

A small round-based Roblox game: players run a course of checkpoints, collect coins for points, and the best scores
show on a leaderboard when the round's timer runs out.

- Game logic: pure Luau modules in \`src/shared\` (no Roblox globals), tested outside Roblox Studio with Lune.
- Server: \`src/server/Main.server.luau\` wires the modules together.
- Build a place file: \`rojo build default.project.json -o CoinRun.rbxl\`, then open it in Roblox Studio.
- Test: \`lune run run-tests <step>\` with one of: ${ORDER.join(', ')}.
`;

function repoFiles() {
  const files = {
    'README.md': README,
    'default.project.json': JSON.stringify({ name: 'CoinRun', tree: { $className: 'DataModel', ReplicatedStorage: { Shared: { $path: 'src/shared' } }, ServerScriptService: { Server: { $path: 'src/server' } } } }, null, 2) + '\n',
    'run-tests.luau': RUNNER,
    '.gitignore': '*.rbxl\n*.rbxlx\n.rojo-check.*\ncortex-hidden-tests/\n',
    'src/server/Main.server.luau': '-- The server script. The last step wires the game together here.\n',
  };
  for (const s of STEPS) { files[s.file] = s.starter; files[`tests/${s.id}.spec.luau`] = s.visible; }
  return files;
}
const hiddenFiles = (s) => ({ [`${s.id}.spec.luau`]: s.hidden });

module.exports = { ORDER, STEPS, RUNNER, repoFiles, hiddenFiles };
