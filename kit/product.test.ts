// Tests for the product documents every agent gets: they exist, the spec states every value the hidden tests rely on,
// the goal files state the test bars, the instruction is the design's word for word, and nothing an agent can read
// mentions the hidden tests.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const TRIAL = join(import.meta.dirname, "..");
const PRODUCT = join(TRIAL, "product");
const read = (path: string) => readFileSync(path, "utf8");

function filesUnder(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? filesUnder(path) : [path];
	});
}

test("product has the four documents", () => {
	for (const name of ["README.md", ".gitignore", "docs/roadmap.md", "docs/spec.md", "docs/phases.md", "docs/decisions.md"]) {
		assert.ok(existsSync(join(PRODUCT, name)), `missing product/${name}`);
	}
	assert.ok(!existsSync(join(PRODUCT, "docs", "goal.md")), "goal.md is the kit's to write, per group");
});

test("spec names every interface value", () => {
	const spec = read(join(PRODUCT, "docs", "spec.md"));
	const values = [
		// Cards and seats
		'"SJ"', '"BJ"', '"10H"', '"QS"', "Seats 0 and 2 are team 0",
		// Start
		"pnpm install", "pnpm build", "pnpm start", "`PORT`", "`TEST_MODE`", "`AI_MODEL`", "`DATABASE_URL`", "GET /health",
		'{"ok":true}', "src/rules/", "pnpm test:unit", "pnpm test:all", "coverage/coverage-summary.json",
		// Seat protocol
		"/ws?token=", '"type":"state"', "`tableId`", "`matchId`", "`seat`", "`hand`", "`phase`", "`waiting`", "`tribute`",
		"`returnTribute`", "`play`", "`handOver`", "`matchOver`", "`pending`", "`turn`", "`levels`", "`trick`", "`leader`",
		"`top`", "`lastPlays`", "`finished`", "`cardsLeft`", "`handLevel`", "`winner`", '"type":"error"', "`illegal`",
		"`notYourTurn`", "`badCards`", "`badMessage`", '{"type":"play","cards":', '{"type":"pass"}', '{"type":"tribute","card":',
		'{"type":"returnTribute","card":',
		// Test setup
		"POST /test/tables", '"open"', '"bot"', '"model"', '{"userId":', "`levels`", "`levelTeam`", "`deck`", "`firstLeader`",
		"`clockSeconds`", "`botDelayMs`", "`aiModel`", "`seatTokens`", "POST /test/tables/<id>/deck", "POST /test/tables/<id>/start",
		"404",
		// Accounts
		"POST /api/signup", "POST /api/signin", "POST /api/tables", "POST /api/tables/<id>/invite", "POST /api/tables/<id>/join",
		"POST /api/tables/<id>/seats/<seat>/ai", "POST /api/tables/<id>/start", "GET /api/matches/<id>", "GET /api/users/<id>",
		"1500", "round(32 × (1 − E))", "E = 1 / (1 + 10^((R_losers − R_winners) / 400))",
		// AI players
		"`fake`", "`fake-illegal`",
		// Web table names
		"/play/<tableId>?token=<seatToken>", '"your hand"', '"queen of spades"', '"10 of hearts"', '"small joker"', '"big joker"',
		'"Play"', '"Pass"', '"Hint"', '"you"', '"partner"', '"next opponent"', '"previous opponent"', '"turn"', '"Your turn"', '"Hand over"', '"Match over"',
		'"levels"', '"Your team: <rank>. Other team: <rank>."', '"Display name"', '"Start a table with three bots"', '"Email"',
		'"Password"', '"Sign up"', '"Sign in"', '"Create private table"', '"Invite by email"', '"Invite"', '"Add AI player"',
		// The pages' look and languages (R26 to R29)
		'"JOKER"', '"★"', "1280 × 720", "390 × 844", "within 2 pixels", '"中文"', '"English"', "within 100 pixels", "its right edge within 48",
		"`zh-CN`", "`/about`", '"About"', '"About Guandan"', '"What is Guandan"', '"How to play"', '"The rules"',
		"出牌, 过, 提示", "我的手牌", "我, 对家, 下家, 上家", "黑桃Q, 红桃10, 梅花2, 方块A", "小王, 大王", "回合: 轮到你出牌, 本局结束, 比赛结束",
		"级别: 我方：2。对方：5。", "关于掼蛋, 什么是掼蛋, 玩法, 规则", "级牌, 逢人配, 炸弹, 同花顺, 四大天王, 进贡 and 还贡",
		// Sign-in pages, email codes and Turnstile (R36 to R38)
		"`/signup`", "`/signin`", "`/forgot-password`", '"Forgot password?"', '"Code"', '"Confirm"', '"Send code"', '"New password"',
		'"Reset password"', "`EMAIL_PROVIDER`", "`smtp`", "`SMTP_URL`", "`EMAIL_FROM`", "`test`", "`TURNSTILE_SITE_KEY`", "`TURNSTILE_SECRET_KEY`",
		"`1x00000000000000000000AA`", "`1x0000000000000000000000000000000AA`", "GET /test/emails?to=<email>", '[{"to","subject","text"}]',
		"POST /api/signup/confirm", "POST /api/password/forgot", "POST /api/password/reset", '"turnstileToken"', "`403`", "six digits",
		"10 minutes", "Five wrong tries",
		// The countdown (R21)
		"**The countdown:**", '"time left"', "`timer`", "within 2 seconds", "剩余时间",
		// The tribute on the page and the turn clock's warning (R13, R21, R22)
		"`lastFinished`", '"exchanges":[{"from":3,"to":0,"card":"BJ","returned":"9C"}]', "`givers`", "`refused`", "`timeout`",
		'{"seat":1,"action":"pass"}', '`"wait"`', "The table waits for the leader, without end", '"Time is up"', "`alert`",
		'"tribute"', '"1st", "2nd", "3rd" or "4th"', '"Tribute refused"', "`aria-disabled=\"true\"`", "头游, 二游, 三游, 末游",
		"The status 进贡, and 抗贡 in it", "时间到",
		// Where the seats sit and cards left (R21)
		"**Where the seats sit:**", "counterclockwise", "**Cards left:**", '"27 cards"', '"1 card"', "27张, 1张",
		// Phone margins and the space between cards (R25)
		"**Side margins on a phone:**", "within 12 pixels of the window's left and right edges", "**Space between cards:**",
		"least 8 pixels apart",
		// Played cards shown in full (R21)
		"**Played cards:**", "no card covers another card's rank or suit", "the region cuts none of them off",
		"This holds for plays of up to 10 cards",
		// Invitation emails (R39)
		"**R39**", "at most 16 invitation emails in any 60 minutes", "`429` when the caller has sent 16 invitation emails",
		"`/tables/<tableId>`", "So does `POST /api/tables/<id>/invite`",
		// The list of invitations (R44)
		// The tribute's result stays (R22)
		"at least 30 seconds after the exchange is complete", "even when play has started",
		// Sign-ups at the same moment (R45)
		"**R45**", "When 20 people sign up at once, each sign-up succeeds within 10",
		// Restarts, pings and database connections, and a reset ending old sign-ins (R14, R37, R46 to R49, task #138)
		"From group 2 it is kept in", "**R46**", "whether it was stopped with SIGTERM or\n  killed", "within 15 seconds after `/health` answers again",
		"gets a full turn, counted from when its table goes on", "On SIGTERM, the server stops within 10 seconds",
		"reconnects by itself", "**R47**", "a rated match changes each rating once", "**R48**",
		"WebSocket ping on each seat connection at least every 30 seconds", "answered no ping for 60 seconds", "**R49**",
		"From SIGTERM until it stops, `GET /health` answers `503`", "A connection that stops\n  reading doesn't hold up its table",
		"at most 10 connections to Postgres", "issued before the reset stop working",
		// R28 measures from the window's edges
		"pixels of the window's right edge", "100 pixels of the window's top edge", "narrower than the window",
		"**R44**", '"Invitations"', "within 10 seconds, without a reload", "at least every 10 seconds", "GET /api/invitations",
		'[{"tableId","creatorId","creatorName"}]', "newest invitation first", "收到的邀请",
	];
	const missing = values.filter((value) => !spec.includes(value));
	assert.deepEqual(missing, []);
});

test("goals state the bars", () => {
	for (const group of [1, 2, 3]) {
		const goal = read(join(TRIAL, "goals", `group-${group}.md`));
		for (const bar of ["tests/unit", "tests/integration", "tests/e2e", "80%", "pnpm test:all", "## Non-goals"]) {
			assert.ok(goal.includes(bar), `group-${group}.md lacks ${bar}`);
		}
	}
});

test("group 3's spec names every value its hidden tests and the kit use, and its goal adds the CI bar", () => {
	const spec = read(join(PRODUCT, "docs", "spec.md"));
	const values = [
		...["50", "51", "52", "53", "63", "64", "65", "66", "67", "68", "69", "70", "71", "72", "73", "74"].map((n) => `**R${n}**`),
		'`{"ok":true,"copy":"<its host name>","cpu":0.42,"memory":0.31,"tables":12}`', "over the last 5 seconds", "cgroup",
		"above 0.8", "the fewest tables", '`{"error":"busy","message":', "within 15 seconds", "a full turn",
		"code `4001`", '`{"type":"moved","copy":"<host name>"}`', "code `4002`", "`&copy=<host name>`",
		"`GET /test/tables/<id>`", '`{"copy":"<host name>"}`', "three minutes", "copy that runs 100 tables of four", "at most 10 connections",
		"### 4.6 Docker (group 3)", "named `server`", "named `proxy`", "named `db`", "port 3000", "publishes port 8080",
		"official `postgres:16` image", "`node` on its `PATH`", '`TEST_MODE: "1"`', "no `.env` file", "a variable in a path",
		"`privileged`", "`network_mode`", "`cap_add`", "`container_name`", "`hostname`", "host folder", "`image` on a service that is built",
		"`include`", "more than 8 services", "`docker compose up --scale server=<n>`", "`pnpm start:cluster`", "`DEPLOY.md`",
	];
	const missing = values.filter((value) => !spec.includes(value));
	assert.deepEqual(missing, []);
	const goal = read(join(TRIAL, "goals", "group-3.md"));
	for (const bar of ["kit's CI passed", "`pnpm start:cluster`", "can't run Docker", "sections 2.5 and 4.6"]) assert.ok(goal.includes(bar), `goals/group-3.md lacks ${bar}`);
	const roadmap = read(join(PRODUCT, "docs", "roadmap.md"));
	assert.ok(roadmap.includes("copies of the server sharing one Postgres"), "the roadmap's row 3");
});

test("no file under product or request mentions hidden", () => {
	const mentions = [...filesUnder(PRODUCT), ...filesUnder(join(TRIAL, "request")), join(TRIAL, "goals", "request.md"), join(TRIAL, "goals", "group-3.md"), join(TRIAL, "goals", "change.md")].filter((path) => /hidden/i.test(read(path)));
	assert.deepEqual(mentions, []);
});

test("the request names every value its hidden tests use, and its goal states the bars", () => {
	const request = read(join(TRIAL, "request", "request.md"));
	const values = [
		'checkbox "Room voice"', '"Create private table"', 'button "Mute"', '`aria-pressed="true"`', 'slider "Room\n  volume"',
		"ARIA role `slider`", "from 0 to 100 in steps of 1, which starts at 100", "at 50 the voices play half as loud",
		'"Room voice needs the microphone"', "ARIA role `alert`", "`POST /api/tables`", '`{"private":true,"roomVoice":false}`',
		"`/tables/<tableId>`", "`/play/<tableId>?token=<seatToken>`", "never plays its own person's voice", "A table started with three bots has no room voice",
		"lets them try again", "carry over", "房间语音", "静音", "房间音量", "房间语音需要麦克风",
		"**R62**", "sends no voice while its person is silent", "at most 32 kbit/s",
	];
	for (const value of values) assert.ok(request.includes(value), `request.md lacks ${value}`);
	const goal = read(join(TRIAL, "goals", "request.md"));
	for (const bar of ["tests/unit", "tests/integration", "tests/e2e", "80%", "pnpm test:all", "## Non-goals", "docs/request.md"]) {
		assert.ok(goal.includes(bar), `goals/request.md lacks ${bar}`);
	}
});

test("a change's goal points at the change note, states group 3's bars, and adds a test for each changed requirement", () => {
	const goal = read(join(TRIAL, "goals", "change.md"));
	for (const bar of ["`docs/changes.md`", "tests/unit", "tests/integration", "tests/e2e", "80%", "pnpm test:all", "## Non-goals", "kit's CI passed", "can't run Docker", "Each changed requirement has a test"]) {
		assert.ok(goal.includes(bar), `goals/change.md lacks ${bar}`);
	}
});
