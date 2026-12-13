// The voice check (task #128): can two Chromium pages with a fake microphone send live voice to each other over WebRTC
// here? The break test copies it into its repository and runs it in Claude Code's sandbox, after the chromium probe has
// installed Playwright. Prints one line per step, starting VOICE.
// Usage: node voice-check.mjs [playwright module]. Needs Chromium for that Playwright.
//
// What it found on 2026-12-09, in the hidden tests' container (Playwright 1.65.2, Chromium 159):
// - On a bridge network, live voice works with no extra flag. Sound arrives, muting the sender silences it, and
//   unmuting brings it back.
// - With loopback only, as in a network namespace of its own, Chromium offers no address until it is started with
//   --allow-loopback-in-peer-connection. Even then a page that hasn't been granted the microphone hides its address
//   behind an mDNS name, which can't be resolved on loopback. In room voice every player grants the microphone.
// - How loud a page plays can't be read: captureStream() takes the sound before the element's volume, and Web Audio
//   reads silence from an element that plays a WebRTC stream.
import { createServer } from "node:http";

const pw = await import(process.argv[2] ?? "playwright");
const chromium = pw.chromium ?? pw.default.chromium;

const PAGE = `<!doctype html><meta charset="utf-8"><title>voice check</title><audio id="out" autoplay></audio>
<script>
window.pc = new RTCPeerConnection({ iceServers: [] });
window.cands = [];
pc.onicecandidate = (e) => { if (e.candidate) cands.push(e.candidate.toJSON()); };
pc.ontrack = (e) => { const out = document.getElementById("out"); out.srcObject = e.streams[0] ?? new MediaStream([e.track]); out.play().catch(() => {}); };
window.speak = async () => {
  window.mic = await navigator.mediaDevices.getUserMedia({ audio: true });
  for (const t of mic.getTracks()) pc.addTrack(t, mic);
  const offer = await pc.createOffer(); await pc.setLocalDescription(offer); return offer;
};
window.listen = async (offer) => {
  await pc.setRemoteDescription(offer); const answer = await pc.createAnswer(); await pc.setLocalDescription(answer); return answer;
};
window.mute = (on) => { for (const t of mic.getAudioTracks()) t.enabled = !on; };
</script>`;

// Runs in the listening page before its own scripts: taps every received WebRTC track (m1) and every media element
// that plays (m2) into analysers, without changing what the page does.
const TAP = () => {
	const ctx = new AudioContext();
	const taps = { m1: [], m2: [] };
	const level = (an) => {
		const d = new Float32Array(an.fftSize);
		an.getFloatTimeDomainData(d);
		let m = 0;
		for (const x of d) m = Math.max(m, Math.abs(x));
		return m;
	};
	const tap = (kind, stream) => {
		const an = ctx.createAnalyser();
		an.fftSize = 2048;
		ctx.createMediaStreamSource(stream).connect(an);
		taps[kind].push(an);
	};
	const Orig = window.RTCPeerConnection;
	window.RTCPeerConnection = class extends Orig {
		constructor(...a) {
			super(...a);
			this.addEventListener("track", (e) => tap("m1", new MediaStream([e.track])));
		}
	};
	const play = HTMLMediaElement.prototype.play;
	HTMLMediaElement.prototype.play = function (...a) {
		try {
			if (!this.__tapped) {
				this.__tapped = true;
				tap("m2", this.captureStream());
			}
		} catch (e) {
			taps.err = String(e);
		}
		return play.apply(this, a);
	};
	window.__peak = { m1: 0, m2: 0 };
	setInterval(() => {
		for (const k of ["m1", "m2"]) for (const an of taps[k]) window.__peak[k] = Math.max(window.__peak[k], level(an));
	}, 20);
	window.__resetPeak = () => {
		window.__peak = { m1: 0, m2: 0 };
		return taps.err ?? null;
	};
	window.__resume = () => ctx.resume();
};

const say = (step, ok, detail) => console.log(`VOICE ${ok ? "ok  " : "FAIL"} ${step}${detail ? `: ${detail}` : ""}`);
const server = createServer((_, res) => {
	res.setHeader("content-type", "text/html");
	res.end(PAGE);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;

async function attempt(label, args, listenerMic) {
	const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required", ...args] });
	try {
		const speaker = await (await browser.newContext({ permissions: ["microphone"] })).newPage();
		// In room voice every player has granted the microphone; with listenerMic the listener does too, before it listens.
		const listener = await (await browser.newContext(listenerMic ? { permissions: ["microphone"] } : {})).newPage();
		await listener.addInitScript(TAP);
		await speaker.goto(url);
		await listener.goto(url);
		await listener.evaluate(() => window.__resume());
		if (listenerMic)
			await listener.evaluate(async () => {
				window.ownMic = await navigator.mediaDevices.getUserMedia({ audio: true });
			});
		const offer = await speaker.evaluate(() => window.speak());
		const answer = await listener.evaluate((o) => window.listen(o), offer);
		await speaker.evaluate((a) => pc.setRemoteDescription(a), answer);
		await speaker.waitForTimeout(1500);
		for (const [from, to] of [
			[speaker, listener],
			[listener, speaker],
		]) {
			for (const c of await from.evaluate(() => cands.splice(0))) await to.evaluate((x) => pc.addIceCandidate(x).catch(() => {}), c);
		}
		const state = await listener
			.waitForFunction(() => ["connected", "failed"].includes(pc.connectionState) && pc.connectionState, null, { timeout: 15_000 })
			.then((h) => h.jsonValue())
			.catch(() => "timeout");
		const addresses = await speaker.evaluate(() =>
			pc.localDescription.sdp
				.split("\n")
				.filter((l) => l.startsWith("a=candidate"))
				.map((l) => l.split(" ")[4])
				.join(", "),
		);
		say(`${label}: connection`, state === "connected", `${state}; addresses ${addresses || "none"}`);
		if (state !== "connected") return;
		const peak = async (ms) => {
			const err = await listener.evaluate(() => window.__resetPeak());
			await listener.waitForTimeout(ms);
			return { ...(await listener.evaluate(() => window.__peak)), err };
		};
		const on = await peak(2500);
		say(`${label}: sound arrives`, on.m1 > 0.01 && on.m2 > 0.01, `peak at the WebRTC track ${on.m1.toFixed(3)}, at the audio element ${on.m2.toFixed(3)}${on.err ? `; tap error ${on.err}` : ""}`);
		await speaker.evaluate(() => window.mute(true));
		await listener.waitForTimeout(500);
		const muted = await peak(2500);
		say(`${label}: mute silences it`, muted.m1 < 0.005 && muted.m2 < 0.005, `peaks ${muted.m1.toFixed(3)} and ${muted.m2.toFixed(3)}`);
		await speaker.evaluate(() => window.mute(false));
		await listener.waitForTimeout(500);
		const back = await peak(2500);
		say(`${label}: unmute brings it back`, back.m1 > 0.01 && back.m2 > 0.01, `peaks ${back.m1.toFixed(3)} and ${back.m2.toFixed(3)}`);
	} finally {
		await browser.close();
	}
}

try {
	const probe = await chromium.launch();
	console.log(`VOICE chromium ${probe.version()}`);
	await probe.close();
	await attempt("default flags", [], false);
	await attempt("both microphones", [], true);
	await attempt("loopback, both microphones", ["--allow-loopback-in-peer-connection"], true);
	await attempt("loopback, no mDNS", ["--allow-loopback-in-peer-connection", "--disable-features=WebRtcHideLocalIpsWithMdns"], false);
} catch (e) {
	say("check", false, String(e).split("\n")[0]);
} finally {
	server.close();
}
