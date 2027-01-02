/**
 * TRIAL, to be deleted after it: incoming calls over the voice backend's own line, without Plivo's browser phone.
 * The link gives the backend and its key: /line-trial.html#<host>/<key>. They are not in this code, and a browser does
 * not send this part of a link to the server.
 */
import { startBrowserCall } from "/ai-calling-browser/index.js";
const $ = (id) => document.getElementById(id), now = () => Date.now(), store = sessionStorage;
const [, host, key] = location.hash.match(/^#([\w.-]+(?::\d+)?)\/([0-9a-f]{32})$/) ?? [];
let socket, ring, line, timer, queue = [];
const send = (m) => (socket?.readyState === 1 ? socket.send(JSON.stringify(m)) : queue.push(m));
const note = (text) => { const li = document.createElement("li"); li.textContent = text; $("log").append(li); send({ event: "log", text }); };
const show = (text, ...buttons) => { $("state").textContent = text; for (const id of ["ready", "answer", "decline", "end"]) $(id).hidden = !buttons.includes(id); };
const idle = () => ring || show("Waiting for a call to the number.", ...(store.ok ? [] : ["ready"]));
const beep = () => { const c = new AudioContext(); const o = new OscillatorNode(c, { frequency: 440 }), g = new GainNode(c, { gain: .15 }); o.connect(g).connect(c.destination); o.start(); setTimeout(() => c.close(), 600); };
const quiet = () => { clearInterval(timer); ring = null; };
const over = (text) => { line = null; store.removeItem("talk"); note(text); idle(); };
async function join(url, since, what) {
  try {
    line = await startBrowserCall({ getAddress: async () => (typeof url === "string" ? url : url()), rejoin: true, workletUrl: "/ai-calling-browser/mic-worklet.js", onEvent: (e) => {
      if (e === "connected") { note(`${what}: first sound after ${((now() - since) / 1000).toFixed(2)} s${line?.isBlocked() ? " (blocked by the browser)" : ""}`); show("You talk.", "end"); } else over(e === "lost" ? "The line was lost." : "The call ended."); } });
    if (line?.isBlocked()) { note("The browser blocks the sound: click anywhere."); addEventListener("click", () => line?.resume(), { once: true }); }
  } catch (e) { over("No sound: " + e.message); }
}
let give;
function open() {
  socket = new WebSocket(`${host.startsWith("127.0.0.1:") ? "ws" : "wss"}://${host}/trial/${key}/line`);
  socket.onopen = () => { for (const m of queue.splice(0)) send(m); };
  socket.onclose = () => setTimeout(open, 1000);
  socket.onmessage = ({ data }) => { const m = JSON.parse(data);
    if (m.event === "ringing" && !line) { ring = m.call; show(`${m.phone || "Unknown number"} calls.`, "answer", "decline"); beep(); timer = setInterval(beep, 2000); }
    if (m.event === "answered") { store.talk = m.ws_url; give?.(m.ws_url); }
    if (m.event === "stopped" && m.call === ring) { quiet(); note("It stopped ringing."); idle(); } };
}
$("ready").onclick = async () => { (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach((t) => t.stop()); store.ok = 1; beep(); idle(); };
$("answer").onclick = () => { const call = ring, since = now(); quiet(); show("Connecting…"); const url = new Promise((r) => { give = r; }); send({ event: "answer", call }); join(() => url, since, "Answer"); };
$("decline").onclick = () => { send({ event: "decline", call: ring }); quiet(); idle(); };
$("end").onclick = () => line?.hangUp();
addEventListener("beforeunload", () => { if (line) store.left = now(); });
if (host) open();
if (!host) show("This link is not complete. Use the whole link of the trial.");
else if (store.talk) { show("Joining the call again…"); join(store.talk, Number(store.left), "Refresh"); } else idle();
