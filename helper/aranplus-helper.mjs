// The ARAN+ helper: runs on a computer at home and converts the videos this TV can't
// play (AVI files, DTS sound) into a stream it can, with FFmpeg, while you watch. It
// also serves ARAN+ for the iPhone (the web-iptv-player repo), which can't reach the
// provider by itself and plays almost nothing as the provider sends it.
//
//   npm run helper        (or double-click helper\start-helper.cmd on Windows)
//
// On a Raspberry Pi it runs as a service that starts with the Pi (helper/setup-pi.sh),
// converting on the processor with quicker settings.
//
// It reads the provider login from personal.json, so the login never travels from the
// TV or the phone. The first run adds "transcoder" (this computer's address and a
// random key) to personal.json; build the TV app once more (npm run install:tv) so it
// knows them. The phone gets the key from the link the helper prints.
//
// For the TV:
//   GET /                         is it running (no key needed; a browser goes to /app/)
//   GET /v1/info?key&kind&id&ext&hash=1
//                                 what the file holds and how it would be converted; with
//                                 hash=1, its OpenSubtitles moviehash too
//   GET /v1/stream?key&kind&id&ext&start&video=copy|convert[&previews=1]
//                                 the file as MPEG-TS, from `start` seconds; with
//                                 previews=1, a small picture every six seconds of the
//                                 film too, for choosing a jump (/v1/info says where)
//   GET /v1/preview/<kind>/<id>/p<n>.jpg?key
//                                 the picture for n x 6 seconds into the film, or a quick
//                                 404 when FFmpeg hasn't made it
//   GET /v1/started?key&kind&id&ext
//                                 where the stream playing now really began, in the film's
//                                 seconds: a kept picture starts on the keyframe before the
//                                 time asked for, and the TV counts from there (-1 unknown)
//   GET /v1/last-error?key        why the last stream failed (and how long ago), for the TVs
//
// For the iPhone:
//   GET /app/...                  the web app's files (no key needed; they hold no secrets)
//   GET /v1/app?key               the account (server and username, never the password),
//                                 languages and sync settings from personal.json
//   GET /v1/xtream?key&action&... the provider's player_api.php, with the login added
//   GET /v1/file/<kind>/<id>.<ext>?key
//                                 the file as the provider sends it (MP4s play as they are)
//   GET /v1/hash?key&kind&id&ext  the file's OpenSubtitles moviehash (with kept=1, only from
//                                 the start and end the helper keeps: "" otherwise)
//   GET|POST /v1/fetch?key&url    OpenSubtitles, which a web page can't call itself
//   GET /v1/hls/start?key&kind&id&ext&start&video&hevc&a|alang&audio&height&format&subs&vod
//                                 starts HLS from `start` seconds; answers once the first
//                                 pieces are ready, with the playlist's address. With
//                                 vod=1, the playlist is the whole film's (see "Whole
//                                 films, for the phone" below); the phone at home that
//                                 asks for video=copy gets the picture as it is (1.10
//                                 and newer: "video": "copy" in the answer). The answer
//                                 also says what the file holds (videoPlan, width,
//                                 height, tracks with their plans) and its fingerprint
//                                 (hash) when the start and end it read are kept (1.9
//                                 and newer)
//   GET /v1/hls/index.m3u8?...    the same, answered with a redirect to the playlist
//   GET /v1/hls/s/<session>/<file> the playlist, its pieces (seg<n>.ts, or seg<n>.m4s and
//                                 their header init.mp4 with the picture kept) and
//                                 subtitle files (the session's random name is its key);
//                                 for a whole film, its pictures too: p<n>.jpg one at a
//                                 time, or previews.json?after=<seq> (what's new since
//                                 `seq`) and previews.bif?after&upto (those pictures in
//                                 one file)
//   GET /v1/stop?key&session      stops that session's FFmpeg (the phone left the player)
//
// The Roku uses /v1/hls/start (vod=1, format=ts) alone to start (0.5.19 and newer; /v1/info
// and /v1/hash before it, before), the session's previews.json and previews.bif, /v1/stop
// and /v1/last-error.
//
// The provider allows one connection at a time, so a new request stops the one before.

import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import {
  ENCODERS,
  MAX_SUBTITLES,
  X264_PRESETS,
  audioPlan,
  bifFile,
  compressible,
  convertedRanges,
  ffmpegArgs,
  firstFrameSecs,
  hashedAsset,
  hlsArgs,
  hlsVideoPlan,
  homeAddress,
  hwaccelFor,
  KEPT_OFFSET,
  keptArgs,
  keptPieceName,
  keptPieces,
  keptPlaylist,
  keptPreroll,
  keyframePicturesKeepUp,
  mergeVtt,
  movieHash,
  parseProbe,
  phoneKeeps,
  pieceName,
  playlistForPlayer,
  playlistState,
  PREVIEW_SECONDS,
  providerUrl,
  redactor,
  sessionFile,
  sessionFileType,
  tailscaleIp,
  tailscaleRoute,
  videoPlan,
  vodArgs,
  vodPieces,
  vodPlaylist,
  VOD_SECONDS,
  wantsGzip,
  x264Args,
  xtreamQuery,
  fetchAllowed,
} from "./plan.mjs";
import { fragmentStart, moovTracks, numberFragment, TopBoxes } from "./fmp4.mjs";
import { httpGet } from "./http-get.mjs";
import { mkvCuesLength, mkvCueTimes, mkvSeekHeadCues, mkvStart } from "./mkv.mjs";
import { HEAD_BYTES, parseRange, SourceFiles, TAIL_BYTES } from "./source.mjs";
import { lanAddress, smallComputer, tailscaleAddress } from "./where.mjs";

const VERSION = "1.11";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const personalPath = process.env.ARANPLUS_PERSONAL || path.join(root, "personal.json");
const DEFAULT_PORT = 8090;
const PROBE_TIMEOUT_MS = 30000;
const FIRST_BYTES_MS = 45000; // the provider can be slow to start a file
const FREE_SLOT_MS = 1200; // lets the provider notice the last connection closed
const INFO_TTL_MS = 6 * 3600 * 1000;
const API_TIMEOUT_MS = 45000;
const HLS_ROOT = path.join(os.tmpdir(), "aranplus-helper");
const HLS_READY_SEGMENTS = 1; // pieces in the playlist before the phone is told to play
const SESSION_IDLE_MS = 2 * 60000; // an older session nobody asks for any more
const SESSION_KEEP_MS = 3 * 3600000; // the newest one, kept through long pauses
// How the helper introduces itself when it asks the provider for lists and files
// (FFmpeg keeps its own name unless "userAgent" is set under "transcoder"): the same
// desktop browser as the Roku app's BrowserUserAgent().
const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const ENCODER_NAMES = {
  h264_nvenc: "the NVIDIA graphics card",
  h264_qsv: "Intel Quick Sync",
  h264_amf: "the AMD graphics card",
  libx264: "the processor",
};
const HWACCEL_NAMES = { cuda: "the NVIDIA graphics card", d3d11va: "the graphics card (Direct3D 11)", qsv: "Intel Quick Sync", vaapi: "the graphics card (VA-API)", dxva2: "the graphics card (DXVA2)", vulkan: "the graphics card (Vulkan)" };

function fail(message) {
  console.error("\n" + message + "\n");
  process.exit(1);
}

// --- Settings -------------------------------------------------------------------------

function normalizeServer(raw) {
  let server = String(raw || "").trim();
  if (!server) return "";
  if (!/^https?:\/\//i.test(server)) server = "http://" + server;
  const slash = server.indexOf("/", server.indexOf("://") + 3);
  if (slash >= 0) server = server.slice(0, slash);
  return server.split("?")[0];
}

if (!existsSync(personalPath)) {
  fail(`There's no ${path.basename(personalPath)} in ${path.dirname(personalPath)}.\nCopy personal.example.json to personal.json and put your provider's login in it (server, username, password).`);
}
let personal;
try {
  // Windows editors may start the file with a byte-order mark, which JSON doesn't allow.
  personal = JSON.parse(readFileSync(personalPath, "utf8").replace(/^\uFEFF/, ""));
} catch (err) {
  fail(`${path.basename(personalPath)} isn't valid JSON: ${err.message}`);
}
const login = {
  server: normalizeServer(personal.server),
  username: String(personal.username || "").trim(),
  password: String(personal.password || "").trim(),
};
if (!login.server || !login.username || !login.password) {
  fail(`${path.basename(personalPath)} needs your provider's login ("server", "username" and "password"); the helper fetches the videos with it.`);
}

const address = lanAddress();

let settings = personal.transcoder && typeof personal.transcoder === "object" ? personal.transcoder : null;
let addedSettings = false;
if (!settings || !settings.url || !settings.key) {
  settings = { ...(settings || {}), url: `http://${address}:${DEFAULT_PORT}`, key: randomBytes(12).toString("hex") };
  personal.transcoder = settings;
  writeFileSync(personalPath, JSON.stringify(personal, null, 2) + "\n");
  addedSettings = true;
}
const port = Number(new URL(settings.url).port) || DEFAULT_PORT;
const key = String(settings.key);
const redact = redactor(login, key);
const ffmpegAgent = String(settings.userAgent || "").trim();
const fetchAgent = ffmpegAgent || BROWSER_UA;

// --- The provider's files ----------------------------------------------------------------
//
// FFmpeg reads the provider's files through the helper itself (/v1/source, helper/source.mjs),
// which keeps the start and the end of each file and the provider's redirect, so a jump
// costs one request to the provider instead of four or five. The window says how long
// the provider takes to answer, the usual reason a video is slow to start.

const requestTally = { count: 0, slowest: 0 };

// Read ahead of FFmpeg (helper/source.mjs): 768 MB (about four minutes of a rich 4K film),
// less on a computer with little memory.
const READ_AHEAD = Math.min(768 * 1024 * 1024, Math.floor(os.totalmem() / 8));

const sources = new SourceFiles({
  fetch: httpGet,
  userAgent: fetchAgent,
  onRequest: ({ ms }) => {
    requestTally.count++;
    requestTally.slowest = Math.max(requestTally.slowest, ms);
  },
  ahead: READ_AHEAD,
  onAhead: ({ key, held, received, ms, waited }) => {
    const inHand = `Reading ahead of ${key.replace(":", " ")}: ${Math.round(held / 1048576)} MB in hand`;
    // Holding all it keeps for most of the minute, it only took what the TV played.
    if (waited > ms / 2) say(`${inHand}, all it keeps; the provider is well ahead of the TV.`);
    else say(`${inHand}; the provider sent ${((received * 8) / ((ms - waited) / 1000) / 1e6).toFixed(0)} Mbit/s this last minute.`);
  },
});

function sourceFile(q) {
  return sources.file(q.kind + ":" + q.id + "." + q.ext, providerUrl(login, q.kind, q.id, q.ext));
}

// The address FFmpeg reads a file from: the helper itself, on this computer only.
function sourceUrl(q) {
  return "http://127.0.0.1:" + port + "/v1/source/" + q.kind + "/" + encodeURIComponent(q.id) + "." + q.ext + "?key=" + encodeURIComponent(key);
}

// "2 requests to the provider, the slowest answered in 4.1 s" since `since`.
function tallySince(since) {
  const count = requestTally.count - since.count;
  if (count <= 0) return "nothing asked of the provider";
  return count + (count === 1 ? " request" : " requests") + " to the provider, the slowest answered in " + (requestTally.slowest / 1000).toFixed(1) + " s";
}

function startTally() {
  requestTally.slowest = 0;
  return { count: requestTally.count, at: Date.now() };
}

function say(...parts) {
  const time = new Date().toLocaleTimeString();
  console.log(time + "  " + redact(parts.join(" ")));
}

// --- FFmpeg ---------------------------------------------------------------------------

function findFfmpeg() {
  const candidates = [process.env.FFMPEG, settings.ffmpeg, "ffmpeg"];
  // winget puts its links here, which a window opened before the install doesn't see.
  if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "ffmpeg.exe"));
  for (const candidate of candidates) {
    if (!candidate) continue;
    const run = spawnSync(candidate, ["-hide_banner", "-version"], { encoding: "utf8", windowsHide: true });
    if (run.status === 0) return { path: candidate, version: (run.stdout || "").split("\n")[0].trim() };
  }
  return null;
}

const ffmpeg = findFfmpeg();
if (!ffmpeg) {
  fail(
    "FFmpeg isn't installed (or this window started before it was).\n" +
      "On Windows: open PowerShell and run   winget install Gyan.FFmpeg\n" +
      "then open a new window and start the helper again.\n" +
      "On a Raspberry Pi: run   bash helper/setup-pi.sh   (or   sudo apt install ffmpeg).",
  );
}

// The fastest H.264 encoder that works here: a graphics card or Intel Quick Sync if
// there is one, otherwise the processor (fine for the standard-definition AVIs).
function pickEncoder() {
  const list = spawnSync(ffmpeg.path, ["-hide_banner", "-encoders"], { encoding: "utf8", windowsHide: true }).stdout || "";
  for (const name of ["h264_nvenc", "h264_qsv", "h264_amf"]) {
    if (list.indexOf(" " + name + " ") < 0) continue;
    const test = spawnSync(
      ffmpeg.path,
      ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=640x360:r=25:d=1", ...ENCODERS[name], "-frames:v", "10", "-f", "null", "-"],
      { windowsHide: true, timeout: 20000 },
    );
    if (test.status === 0) return name;
  }
  return "libx264";
}

const encoder = settings.encoder && ENCODERS[settings.encoder] ? settings.encoder : pickEncoder();

// The processor's settings: quicker on a small computer such as a Raspberry Pi, so it
// keeps up converting for the phone and the Roku; "x264Preset" in personal.json's
// "transcoder" chooses others.
const small = smallComputer();
const x264Preset = X264_PRESETS.indexOf(settings.x264Preset) >= 0 ? settings.x264Preset : small ? "superfast" : "veryfast";
ENCODERS.libx264 = x264Args(x264Preset);

// Reading (decoding) the file with the graphics card too, the one that encodes, so the
// processor isn't the slow part of converting a 10-bit HEVC film. "hwaccel" under
// "transcoder" in personal.json: "auto" (this), "none", or one of FFmpeg's methods.
// Checked once here: a second of black, made with the encoder and read back with the
// graphics card. A run that fails at once with it reads with the processor from then on
// (startVodRun).
function pickHwaccel() {
  if (settings.hwaccel === "none") return "";
  const wanted = typeof settings.hwaccel === "string" && settings.hwaccel && settings.hwaccel !== "auto" ? settings.hwaccel : hwaccelFor(encoder, process.platform);
  if (!wanted) return "";
  const methods = (spawnSync(ffmpeg.path, ["-hide_banner", "-hwaccels"], { encoding: "utf8", windowsHide: true }).stdout || "").split(/\s+/);
  if (methods.indexOf(wanted) < 0) return "";
  const sample = path.join(os.tmpdir(), "aranplus-hwaccel-check.mp4");
  const made = spawnSync(
    ffmpeg.path,
    ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=640x360:r=25:d=1", ...ENCODERS[encoder], "-frames:v", "25", sample],
    { windowsHide: true, timeout: 20000 },
  );
  if (made.status !== 0) return "";
  const read = spawnSync(ffmpeg.path, ["-hide_banner", "-loglevel", "warning", "-hwaccel", wanted, "-i", sample, "-f", "null", "-"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20000,
  });
  rmSync(sample, { force: true });
  // FFmpeg reads with the processor when the card can't, and says so.
  return read.status === 0 && !/fail|error|fall/i.test(read.stderr || "") ? wanted : "";
}

let hwaccel = pickHwaccel();

// Whether this FFmpeg writes pictures whole before they appear (5.1 and newer), so the
// phone never gets half a preview picture.
const atomicPictures = /atomic_writing/.test(spawnSync(ffmpeg.path, ["-hide_banner", "-h", "muxer=image2"], { encoding: "utf8", windowsHide: true }).stdout || "");

// --- One connection at a time ---------------------------------------------------------

let active = null; // the FFmpeg run using the provider's connection
let lastError = { error: "", at: 0 };

// Stops FFmpeg on purpose, so its exit isn't reported as a problem.
function stopRun(child) {
  child.stoppedByHelper = true;
  child.kill();
}

// Takes the provider's one connection: stops the FFmpeg run using it, and reading ahead
// (helper/source.mjs) unless that's for `keep`, the file about to be read (a jump in the
// same film reads on from what's held).
async function takeSlot(keep = "") {
  sources.stopReadAhead(keep);
  if (!active) return;
  const old = active;
  active = null;
  stopRun(old);
  await new Promise((resolve) => setTimeout(resolve, FREE_SLOT_MS));
}

function lastLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\[[^\]]+ @ [^\]]+\]\s*/, "").trim())
    .filter((line) => line !== "")
    .slice(-3)
    .join(" ");
}

function noteError(message) {
  lastError = { error: redact(message), at: Date.now() };
  say("Problem:", message);
}

// --- What a file holds ----------------------------------------------------------------

const infoCache = new Map();

function probe(url) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg.path, ["-hide_banner", "-nostdin", "-i", url], { windowsHide: true });
    active = child;
    let text = "";
    child.stderr.on("data", (d) => {
      text = (text + d).slice(-200000);
    });
    const timer = setTimeout(() => child.kill(), PROBE_TIMEOUT_MS);
    child.on("error", (err) => reject(err));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (active === child) active = null;
      const result = parseProbe(text);
      if (!result.video && result.audio.length === 0) reject(new Error(lastLines(text) || "FFmpeg stopped without saying why (" + (signal || "code " + code) + ")."));
      else resolve(result);
    });
  });
}

async function info(q) {
  const cacheKey = q.kind + ":" + q.id;
  const cached = infoCache.get(cacheKey);
  if (cached && Date.now() - cached.at < INFO_TTL_MS) return cached.info;
  await takeSlot(sourceFile(q).key);
  const tally = startTally();
  const result = await probe(sourceUrl(q));
  say(`Read what ${q.kind} ${q.id}.${q.ext} holds in ${((Date.now() - tally.at) / 1000).toFixed(1)} s (${tallySince(tally)}).`);
  const described = {
    duration: result.duration,
    start: result.start,
    video: result.video,
    audio: result.audio.map((a) => ({ ...a, plan: audioPlan(a) })),
    subtitles: result.subtitles,
    videoPlan: result.video ? videoPlan(result.video.codec) : "copy",
    hlsVideoPlan: result.video ? hlsVideoPlan(result.video.codec) : "copy",
    encoder,
  };
  infoCache.set(cacheKey, { at: Date.now(), info: described });
  return described;
}

// --- Requests -------------------------------------------------------------------------

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };

function sendJson(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS });
  res.end(JSON.stringify(body));
}

const gzip = promisify(gzipCallback);

// A whole answer, gzipped when it's text the phone takes that way.
async function sendBody(req, res, code, headers, body) {
  const type = headers["Content-Type"] || headers["content-type"];
  if (body.length > 1024 && compressible(type)) {
    headers.Vary = "Accept-Encoding";
    if (wantsGzip(req.headers["accept-encoding"])) {
      body = await gzip(body);
      headers["Content-Encoding"] = "gzip";
    }
  }
  headers["Content-Length"] = body.length;
  res.writeHead(code, headers);
  res.end(body);
}

function keyMatches(given) {
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readQuery(url) {
  const p = url.searchParams;
  const q = {
    kind: p.get("kind") === "series" ? "series" : "movie",
    id: p.get("id") || "",
    ext: (p.get("ext") || "").toLowerCase(),
    start: Math.max(0, Math.floor(Number(p.get("start")) || 0)),
    video: p.get("video") === "convert" ? "convert" : "copy",
    // HLS only: which sound track, what to do with it, the tallest picture when
    // converting, the kind of pieces, and whether to write the subtitle files.
    audioTrack: Math.max(0, Math.floor(Number(p.get("a")) || 0)),
    // Without "a": the first sound track in this language, when there is one.
    audioLanguage: p.has("a") ? "" : (p.get("alang") || "").toLowerCase(),
    audio: p.get("audio") === "keep" ? "keep" : "aac",
    height: Math.max(0, Math.floor(Number(p.get("height")) || 0)),
    format: p.get("format") === "ts" ? "ts" : "fmp4",
    subs: p.get("subs") === "1",
    // Whether the player decodes HEVC; without it, HEVC is converted too.
    hevc: p.get("hevc") !== "0",
    // A playlist for the whole film, its pieces made as they're asked for.
    vod: p.get("vod") === "1",
    // /v1/info: the file's moviehash too, for online subtitles (the Samsung TV).
    hash: p.get("hash") === "1",
    // /v1/stream: pictures for choosing a jump (the Samsung TV).
    previews: p.get("previews") === "1",
  };
  if (!/^[0-9A-Za-z_-]{1,40}$/.test(q.id) || !/^[0-9a-z]{1,5}$/.test(q.ext) || q.start > 86400 || q.audioTrack > 50 || q.height > 4320) return null;
  if (q.audioLanguage && !/^[a-z]{2,3}$/.test(q.audioLanguage)) return null;
  return q;
}

function clock(secs) {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return (h > 0 ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(s).padStart(2, "0");
}

function describePlan(described, video) {
  const picture = !described.video ? "no picture" : video === "convert" ? `picture ${described.video.codec} converted to H.264 with ${ENCODER_NAMES[encoder]}` : `picture ${described.video.codec} kept`;
  const sound = described.audio.map((a) => (a.plan === "copy" ? a.codec + " kept" : a.codec + " to " + a.plan.toUpperCase())).join(", ") || "no sound";
  return picture + "; sound " + sound;
}

// --- Pictures for choosing a jump (the TV) ----------------------------------------------
//
// With previews=1, the TV's stream also writes a 180-line picture every six seconds of the
// film, into a folder for the title under the temp folder, named by the film's own time
// (helper/plan.mjs, ffmpegArgs). Pictures from earlier streams of the title stay, so
// what's been played, behind and ahead of where you are, has them; a jump further on
// fills in from there. Only the three titles played last keep theirs.

const PREVIEW_ROOT = path.join(HLS_ROOT, "previews");
const PREVIEWS_KEPT = 3;

function previewDir(q) {
  return path.join(PREVIEW_ROOT, q.kind + "-" + q.id);
}

// Makes `dir`, and drops the folders of all but the titles played last.
function keepPreviews(dir) {
  mkdirSync(dir, { recursive: true });
  try {
    const now = Date.now();
    utimesSync(dir, now / 1000, now / 1000);
    const folders = readdirSync(PREVIEW_ROOT)
      .map((name) => path.join(PREVIEW_ROOT, name))
      .map((folder) => ({ folder, at: statSync(folder).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const old of folders.slice(PREVIEWS_KEPT)) rmSync(old.folder, { recursive: true, force: true });
  } catch {
    // Tidied next time.
  }
}

function servePreview(res, kind, id, name) {
  const file = path.join(PREVIEW_ROOT, kind + "-" + id, name);
  let size;
  try {
    size = statSync(file).size;
  } catch {
    return sendJson(res, 404, { error: "Not made yet." });
  }
  res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": size, "Cache-Control": "private, max-age=86400", ...CORS });
  createReadStream(file)
    .on("error", () => res.destroy())
    .pipe(res);
}

// Where the TV finds a title's pictures: <prefix><5-digit n>.jpg for n x every seconds.
function previewsFor(q) {
  return { every: VOD_SECONDS, prefix: "/v1/preview/" + q.kind + "/" + encodeURIComponent(q.id) + "/p" };
}

// Whether a stream of this file gets pictures for choosing a jump: always with the
// picture converted; with it kept, unless this computer can't decode the keyframes as
// fast as the film plays (a 4K film on a Raspberry Pi 3; plan.mjs, keyframePicturesKeepUp).
function picturesFit(described, video) {
  return !!described.video && (video === "convert" || keyframePicturesKeepUp(described.video, small));
}

let streamRuns = 0;
let lastStream = null; // { kind, id, start, file } of the TV's latest stream

// Where the TV's latest stream of this title really began (see ffmpegArgs), in the
// film's seconds; -1 when it's another title, or FFmpeg hasn't noted it yet.
function streamStart(q) {
  const run = lastStream;
  if (!run || run.kind !== q.kind || run.id !== q.id) return -1;
  // A stream from the start, or a converted picture: it begins where asked.
  if (!existsSync(run.file)) return run.start === 0 ? 0 : -1;
  const secs = firstFrameSecs(readFileSync(run.file, "utf8"));
  return secs === null || secs > 0 ? -1 : Math.max(0, run.start + secs);
}

async function stream(req, res, q) {
  let described;
  try {
    described = await info(q);
  } catch (err) {
    noteError("Couldn't read " + q.kind + " " + q.id + "." + q.ext + " from the provider: " + err.message);
    return sendJson(res, 502, { error: lastError.error });
  }
  if (res.destroyed) return;
  // Pictures that can't be repackaged are converted whatever the TV asked for.
  const video = q.video === "convert" || described.videoPlan === "convert" ? "convert" : "copy";
  const previews = q.previews && picturesFit(described, video) ? { dir: previewDir(q), atomic: atomicPictures } : null;
  if (previews) keepPreviews(previews.dir);
  // Where FFmpeg notes the first frame's time (/v1/started): a new file each run, the
  // last run's kept until then.
  if (lastStream) rmSync(lastStream.file, { force: true });
  const startFile = path.join(HLS_ROOT, "start-" + ++streamRuns + ".txt");
  lastStream = { kind: q.kind, id: q.id, start: q.start, file: startFile };
  const args = ffmpegArgs({ url: sourceUrl(q), start: q.start, video, encoder, probe: described, previews, startFile });
  await takeSlot(sourceFile(q).key);
  if (res.destroyed) return;
  const noPictures = q.previews && !previews ? "; no pictures for choosing a jump, which this computer can't make as fast as a 4K film plays" : "";
  say(`Playing ${q.kind} ${q.id}.${q.ext} from ${clock(q.start)}: ${describePlan(described, video)}${noPictures}`);
  const tally = startTally();
  const child = spawn(ffmpeg.path, args, { windowsHide: true });
  active = child;
  const started = Date.now();
  let stderr = "";
  let sending = false;
  child.stderr.on("data", (d) => {
    stderr = (stderr + d).slice(-20000);
  });
  const waiting = setTimeout(() => {
    if (!sending) {
      noteError("The provider sent nothing for " + FIRST_BYTES_MS / 1000 + " seconds.");
      stopRun(child);
    }
  }, FIRST_BYTES_MS);
  child.stdout.once("data", (chunk) => {
    sending = true;
    clearTimeout(waiting);
    say(`Sending to the TV after ${((Date.now() - tally.at) / 1000).toFixed(1)} s (${tallySince(tally)}).`);
    // A plain stream with no length, the way IPTV servers send live video.
    res.removeHeader("Transfer-Encoding");
    res.writeHead(200, { "Content-Type": "video/mp2t", Connection: "close", "Cache-Control": "no-store", ...CORS });
    res.write(chunk);
    child.stdout.pipe(res);
  });
  child.on("error", (err) => noteError("FFmpeg didn't start: " + err.message));
  child.on("close", (code) => {
    clearTimeout(waiting);
    if (active === child) active = null;
    const secs = Math.round((Date.now() - started) / 1000);
    if (!sending) {
      noteError((lastLines(stderr) || "FFmpeg stopped (" + code + ").") + " (" + q.kind + " " + q.id + "." + q.ext + ")");
      if (!res.headersSent) sendJson(res, 502, { error: lastError.error });
      else res.end();
      return;
    }
    if (code !== 0 && !child.stoppedByHelper && stderr.trim() !== "") noteError(lastLines(stderr));
    say(`Stopped after ${clock(secs)}.`);
    res.end();
  });
  // The TV went away (Back, a jump, another title): free the provider's connection.
  res.on("close", () => {
    if (!res.writableEnded && active === child) {
      active = null;
      stopRun(child);
    }
  });
}

// --- The provider, for the phone ------------------------------------------------------
//
// A web page can't call the provider itself (the provider doesn't allow other sites to
// read its answers, and the phone would need the password), so the helper asks for it.

// What the provider said, passed on as it is, with the headers the app reads to explain
// a refusal (who answered, and whether Cloudflare blocked it).
const PASSED_HEADERS = ["server", "cf-ray", "cf-mitigated", "content-type"];

function providerFailure(err) {
  if (err && (err.name === "TimeoutError" || err.name === "AbortError")) return "Your provider didn't answer the helper within " + API_TIMEOUT_MS / 1000 + " seconds.";
  const cause = err && err.cause ? err.cause.code || err.cause.message : "";
  return "The helper couldn't reach your provider" + (cause ? " (" + cause + ")" : "") + ".";
}

// The helper's own trouble (not the provider's answer) says so in a header, so the app
// can tell "the provider refused" from "nobody answered".
function sendHelperError(res, code, message) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-ARANplus-Helper": "error", ...CORS });
  res.end(JSON.stringify({ error: redact(message) }));
}

// The provider's lists, kept for a few minutes: the phone asks for some twice (Home, then
// Search's library), and a list kept here skips the provider's own wait. A request
// already on its way is shared, not sent again.
const LIST_KEEP_MS = 10 * 60000;
const LIST_KEEP_BYTES = Math.min(200 * 1024 * 1024, Math.floor(os.totalmem() / 10)); // less on a 1 GB Pi
const lists = new Map(); // provider address -> { at, status, headers, body }
const listsAsked = new Map(); // provider address -> its answer, on its way
let listBytes = 0;

function keepList(target, answer) {
  // An empty answer may be the provider having a bad moment; it isn't kept.
  if (answer.status !== 200 || answer.body.length <= 2) return;
  const old = lists.get(target);
  if (old) listBytes -= old.body.length;
  lists.delete(target);
  lists.set(target, answer);
  listBytes += answer.body.length;
  for (const [key, kept] of lists) {
    if (listBytes <= LIST_KEEP_BYTES) break;
    lists.delete(key);
    listBytes -= kept.body.length;
  }
}

async function askProvider(target) {
  const answer = await fetch(target, { headers: { "User-Agent": fetchAgent, Accept: "application/json" }, signal: AbortSignal.timeout(API_TIMEOUT_MS), redirect: "follow" });
  const body = Buffer.from(await answer.arrayBuffer());
  const headers = {};
  for (const name of PASSED_HEADERS) {
    const value = answer.headers.get(name);
    if (value) headers[name] = value;
  }
  if (!headers["content-type"]) headers["content-type"] = "application/json";
  return { at: Date.now(), status: answer.status, headers, body };
}

async function xtream(req, res, url) {
  const target = xtreamQuery(login, url.searchParams);
  if (!target) return sendJson(res, 400, { error: "Odd request." });
  let answer = lists.get(target);
  if (!answer || Date.now() - answer.at > LIST_KEEP_MS) {
    let asked = listsAsked.get(target);
    if (!asked) {
      asked = askProvider(target);
      listsAsked.set(target, asked);
      asked.then(
        (got) => keepList(target, got),
        () => undefined,
      );
      asked.finally(() => listsAsked.delete(target)).catch(() => undefined);
    }
    try {
      answer = await asked;
    } catch (err) {
      return sendHelperError(res, 504, providerFailure(err));
    }
  }
  await sendBody(req, res, answer.status, { "Cache-Control": "no-store", ...CORS, ...answer.headers }, answer.body);
}

const FILE_TYPES = { mp4: "video/mp4", m4v: "video/x-m4v", mov: "video/quicktime", mkv: "video/x-matroska", avi: "video/x-msvideo", ts: "video/mp2t" };

// Files being passed on to the phone, so a new title stops the last one's connection.
const fileRuns = new Set();

// The provider's file as it is, with ranges (Safari plays MP4s this way and jumps by
// asking for the part it needs).
async function passFile(req, res, q) {
  const title = q.kind + ":" + q.id;
  for (const run of fileRuns) if (run.title !== title) run.abort.abort();
  await takeSlot(sourceFile(q).key);
  const abort = new AbortController();
  const run = { title, abort };
  fileRuns.add(run);
  res.on("close", () => fileRuns.delete(run));
  // Safari decides what a file is from its type, which providers often leave vague.
  await serveSource(req, res, sourceFile(q), { exclusive: false, abort, type: FILE_TYPES[q.ext] || "application/octet-stream", what: q.kind + " " + q.id + "." + q.ext });
}

function writeChunk(res, chunk) {
  if (res.destroyed) return Promise.resolve(false);
  if (res.write(chunk)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve(!res.destroyed);
    };
    res.once("drain", done);
    res.once("close", done);
  });
}

// A provider file with ranges, from what the helper keeps where it can (helper/source.mjs).
// For FFmpeg (`exclusive`: one request to the provider at a time) and Safari's MP4s.
async function serveSource(req, res, file, { exclusive, abort = new AbortController(), type, what }) {
  res.on("close", () => abort.abort());
  const asked = parseRange(req.headers.range);
  try {
    let start = 0;
    let end = -1;
    if (asked && "suffix" in asked) start = Math.max(0, (await sources.size(file, abort.signal)) - asked.suffix);
    else if (asked) ({ start, end } = asked);
    if (req.method === "HEAD") {
      const size = await sources.size(file, abort.signal);
      res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes", ...CORS });
      return res.end();
    }
    if (file.size > 0 && start >= file.size) {
      res.writeHead(416, { "Content-Range": "bytes */" + file.size, ...CORS });
      return res.end();
    }
    const chunks = sources.bytes(file, start, end, abort.signal, { exclusive });
    const first = await chunks.next();
    const size = file.size;
    const last = end >= 0 ? Math.min(end, size - 1) : size - 1;
    const headers = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "no-store", ...CORS };
    if (size > 0) {
      headers["Content-Length"] = last - start + 1;
      if (asked) headers["Content-Range"] = "bytes " + start + "-" + last + "/" + size;
    }
    res.writeHead(asked && size > 0 ? 206 : 200, headers);
    let sent = 0;
    if (!first.done) {
      sent += first.value.length;
      if (!(await writeChunk(res, first.value))) return chunks.return();
    }
    for await (const chunk of chunks) {
      sent += chunk.length;
      if (!(await writeChunk(res, chunk))) break;
    }
    // Cut short (the provider's connection dropped): say so, so the reader asks again.
    if (size > 0 && sent < last - start + 1) res.destroy();
    else res.end();
  } catch (err) {
    if (abort.signal.aborted) return; // the reader went away (a jump, or Back)
    const status = err && err.status >= 400 ? err.status : 502;
    if (status >= 400 && err.status) noteError("The provider refused " + what + ": HTTP " + err.status);
    if (!res.headersSent) {
      res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...CORS });
      res.end(redact(err && err.message ? err.message : providerFailure(err)));
    } else res.destroy();
  }
}

// --- The file's fingerprint, for OpenSubtitles -------------------------------------------

const CHUNK = 65536;
const hashes = new Map();

// Bytes `from` to `to` of a file, through what the helper keeps (the start and the end of
// a file are kept, so FFmpeg won't ask for these again).
async function rangeOf(file, from, to) {
  const parts = [];
  for await (const chunk of sources.bytes(file, from, to, AbortSignal.timeout(15000), { exclusive: true })) parts.push(chunk);
  const bytes = Buffer.concat(parts);
  return bytes.length === to - from + 1 ? bytes : null;
}

// The fingerprint from what the helper already keeps of a file (the start and the end
// FFmpeg read), so it asks the provider nothing; "" when the end isn't kept.
function keptHash(q) {
  const cacheKey = q.kind + ":" + q.id;
  if (hashes.has(cacheKey)) return hashes.get(cacheKey).hash;
  const file = sourceFile(q);
  if (!(file.size >= CHUNK * 2)) return "";
  const head = file.cachedAt(0, CHUNK - 1);
  const tail = file.cachedAt(file.size - CHUNK, file.size - 1);
  if (!head || head.length !== CHUNK || !tail || tail.length !== CHUNK) return "";
  const result = { hash: movieHash(head, tail, file.size), size: file.size };
  hashes.set(cacheKey, result);
  return result.hash;
}

// What a TV needs to know about the file, in the start's answer (so /v1/info and
// /v1/hash aren't needed before it): the plans, the picture's size, each sound track's
// plan, and the fingerprint when it's kept.
function forTv(q, described) {
  return {
    videoPlan: described.videoPlan,
    width: described.video ? described.video.width : 0,
    height: described.video ? described.video.height : 0,
    tracks: described.audio.map((a) => ({ codec: a.codec, channels: a.channels, language: a.language, title: a.title || "", plan: a.plan })),
    hash: keptHash(q),
  };
}

async function fileHash(q) {
  const cacheKey = q.kind + ":" + q.id;
  if (hashes.has(cacheKey)) return hashes.get(cacheKey);
  await takeSlot(sourceFile(q).key);
  const file = sourceFile(q);
  let result = { hash: "", size: 0 };
  try {
    const head = await rangeOf(file, 0, CHUNK - 1);
    if (head && file.size >= CHUNK * 2) {
      const tail = await rangeOf(file, file.size - CHUNK, file.size - 1);
      if (tail) result = { hash: movieHash(head, tail, file.size), size: file.size };
    }
  } catch {
    // No fingerprint; the search goes on without it.
  }
  if (result.hash) hashes.set(cacheKey, result);
  return result;
}

// --- OpenSubtitles, for the phone --------------------------------------------------------

const FETCH_HEADERS = ["api-key", "authorization", "content-type", "accept"];
const FETCH_MAX_BYTES = 5 * 1024 * 1024;

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on("data", (part) => {
      size += part.length;
      if (size > limit) {
        reject(new Error("too big"));
        req.destroy();
      } else parts.push(part);
    });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

async function passFetch(req, res, url) {
  const target = url.searchParams.get("url") || "";
  if (!fetchAllowed(target)) return sendJson(res, 400, { error: "The helper only passes on requests to OpenSubtitles." });
  const headers = { "User-Agent": String(req.headers["x-user-agent"] || "ARANplus v" + VERSION) };
  for (const name of FETCH_HEADERS) if (req.headers[name]) headers[name] = String(req.headers[name]);
  let body;
  if (req.method === "POST") {
    try {
      body = await readBody(req, 65536);
    } catch {
      return sendJson(res, 413, { error: "Too much to pass on." });
    }
  }
  let answer;
  let data;
  try {
    answer = await fetch(target, { method: req.method === "POST" ? "POST" : "GET", headers, body, signal: AbortSignal.timeout(20000), redirect: "follow" });
    data = Buffer.from(await answer.arrayBuffer());
  } catch (err) {
    const cause = err && err.cause ? err.cause.code || err.cause.message : "";
    return sendHelperError(res, 504, err && err.name === "TimeoutError" ? "OpenSubtitles didn't answer the helper in time." : "The helper couldn't reach OpenSubtitles" + (cause ? " (" + cause + ")" : "") + ".");
  }
  if (data.length > FETCH_MAX_BYTES) return sendHelperError(res, 502, "OpenSubtitles sent more than the helper passes on.");
  res.writeHead(answer.status, { "Content-Type": answer.headers.get("content-type") || "application/octet-stream", "Cache-Control": "no-store", ...CORS });
  res.end(data);
}

// --- HLS, for the phone ------------------------------------------------------------------
//
// FFmpeg writes numbered pieces and a playlist into a folder of its own under the
// computer's temp folder, as fast as it can; Safari plays them as they arrive and can
// jump anywhere FFmpeg has already reached. A jump further on starts a new session from
// there. Old sessions are deleted once nothing asks for them, and all of them when the
// helper starts.

const sessions = new Map();
let newestSession = "";

function dropSession(session) {
  sessions.delete(session.id);
  if (session.child) {
    if (active === session.child) active = null;
    stopRun(session.child);
  }
  if (session.run) stopVodRun(session);
  // Windows keeps a file FFmpeg still has open, so wait for it to go.
  setTimeout(() => {
    try {
      rmSync(session.dir, { recursive: true, force: true });
    } catch {
      // Removed when the helper next starts.
    }
  }, 3000);
}

setInterval(() => {
  const now = Date.now();
  for (const session of sessions.values()) {
    const limit = session.id === newestSession ? SESSION_KEEP_MS : SESSION_IDLE_MS;
    if (now - session.lastUsed > limit) dropSession(session);
  }
}, 30000).unref();

function playlistText(session) {
  try {
    return readFileSync(path.join(session.dir, "index.m3u8"), "utf8");
  } catch {
    return "";
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startHls(q) {
  let described;
  try {
    described = await info(q);
  } catch (err) {
    noteError("Couldn't read " + q.kind + " " + q.id + "." + q.ext + " from the provider: " + err.message);
    throw new Error(lastError.error, { cause: err });
  }
  const plan = q.format === "fmp4" ? described.hlsVideoPlan : described.videoPlan;
  const hevcRefused = !q.hevc && described.video && described.video.codec === "hevc";
  const video = q.video === "convert" || plan === "convert" || hevcRefused ? "convert" : "copy";
  await takeSlot(sourceFile(q).key);
  const id = randomBytes(16).toString("hex");
  const dir = path.join(HLS_ROOT, id);
  mkdirSync(dir, { recursive: true });
  let audioTrack = q.audioTrack < described.audio.length ? q.audioTrack : 0;
  if (q.audioLanguage) {
    const found = described.audio.findIndex((a) => a.language === q.audioLanguage);
    if (found >= 0) audioTrack = found;
  }
  const args = hlsArgs({
    url: sourceUrl(q),
    start: q.start,
    video,
    encoder,
    probe: described,
    dir,
    audioTrack,
    audio: q.audio,
    height: q.height,
    format: q.format,
    subtitles: q.subs,
    userAgent: ffmpegAgent,
  });
  const sound = described.audio[audioTrack];
  const soundPlan = !sound ? "" : q.audio === "aac" ? (sound.codec === "aac" ? "copy" : "aac") : audioPlan(sound);
  const soundText = !sound ? "no sound" : soundPlan === "copy" ? sound.codec + " kept" : sound.codec + " to " + soundPlan.toUpperCase();
  const picture = !described.video ? "no picture" : video === "convert" ? `picture ${described.video.codec} converted to H.264 with ${ENCODER_NAMES[encoder]}` : `picture ${described.video.codec} kept`;
  say(`Playing ${q.kind} ${q.id}.${q.ext} for the phone from ${clock(q.start)}: ${picture}; sound ${soundText}`);
  const tally = startTally();
  const child = spawn(ffmpeg.path, args, { windowsHide: true });
  active = child;
  const session = { id, dir, child, lastUsed: Date.now(), ended: false, error: "", stderr: "", started: Date.now() };
  sessions.set(id, session);
  newestSession = id;
  child.stderr.on("data", (d) => {
    session.stderr = (session.stderr + d).slice(-20000);
  });
  child.on("error", (err) => {
    session.ended = true;
    session.error = "FFmpeg didn't start: " + err.message;
  });
  child.on("close", (code) => {
    session.ended = true;
    session.child = null;
    if (active === child) active = null;
    if (code !== 0 && !child.stoppedByHelper) {
      session.error = lastLines(session.stderr) || "FFmpeg stopped (" + code + ").";
      noteError(session.error + " (" + q.kind + " " + q.id + "." + q.ext + ")");
    } else if (code === 0) say(`Finished converting ${q.kind} ${q.id}.${q.ext} in ${clock(Math.round((Date.now() - session.started) / 1000))}.`);
  });
  // Ready once the playlist lists a couple of pieces (or all of a short file).
  const deadline = Date.now() + FIRST_BYTES_MS;
  for (;;) {
    const state = playlistState(playlistText(session));
    if (state.segments >= HLS_READY_SEGMENTS || (state.ended && state.segments > 0)) break;
    if (session.ended) {
      const reason = session.error || "FFmpeg stopped before the first piece was ready.";
      if (!session.error) noteError(reason);
      dropSession(session);
      throw new Error(reason);
    }
    if (Date.now() > deadline) {
      noteError("The provider sent too little for " + FIRST_BYTES_MS / 1000 + " seconds to start (" + q.kind + " " + q.id + "." + q.ext + ").");
      dropSession(session);
      throw new Error(lastError.error);
    }
    await wait(300);
  }
  say(`Ready to play after ${((Date.now() - tally.at) / 1000).toFixed(1)} s (${tallySince(tally)}).`);
  const base = "/v1/hls/s/" + id + "/";
  const subtitles = [];
  described.subtitles.slice(0, MAX_SUBTITLES).forEach((sub, n) => {
    if (sub.text && q.subs) subtitles.push({ index: n, language: sub.language, title: sub.title || "", forced: sub.forced, url: base + "sub" + n + ".vtt" });
  });
  return {
    session: id,
    url: base + "index.m3u8",
    start: q.start,
    duration: described.duration,
    video,
    videoCodec: described.video ? described.video.codec : "",
    audioTrack,
    audioPlan: soundPlan,
    audio: described.audio.map((a) => ({ codec: a.codec, channels: a.channels, language: a.language, title: a.title || "" })),
    subtitles,
    ...forTv(q, described),
  };
}

async function serveSessionFile(res, id, name, params) {
  const session = sessions.get(id);
  if (!session || !sessionFile(name)) return sendJson(res, 404, { error: "That stream has ended. Play it again." });
  session.lastUsed = Date.now();
  if (session.vod) return serveVodFile(res, session, name, params);
  const file = path.join(session.dir, name);
  const type = sessionFileType(name);
  const headers = { "Content-Type": type, "Cache-Control": "no-store", ...CORS };
  if (name === "index.m3u8") {
    res.writeHead(200, headers);
    return res.end(playlistForPlayer(playlistText(session)));
  }
  // A subtitle file that has nothing yet is an empty one.
  if (name.endsWith(".vtt") && !existsSync(file)) {
    res.writeHead(200, headers);
    return res.end("WEBVTT\n\n");
  }
  // A piece FFmpeg is still writing is waited for, briefly.
  for (let i = 0; i < 60 && !existsSync(file) && !session.ended; i++) await wait(250);
  let size;
  try {
    size = statSync(file).size;
  } catch {
    return sendJson(res, 404, { error: "No such piece." });
  }
  res.writeHead(200, { ...headers, "Content-Length": size });
  createReadStream(file)
    .on("error", () => res.destroy())
    .pipe(res);
}

// The phone left the player. With its session's name, only that session's FFmpeg stops
// (the TV may have started something since); without, everything does.
function stopFor(id) {
  if (id) {
    const session = sessions.get(id);
    if (session && session.child) {
      if (active === session.child) active = null;
      stopRun(session.child);
    }
    if (session && session.run) stopVodRun(session);
    return;
  }
  for (const run of fileRuns) run.abort.abort();
  if (active) {
    stopRun(active);
    active = null;
  }
}

// --- Whole films, for the phone ---------------------------------------------------------
//
// The playlist lists the whole film in six-second pieces from the start (plan.mjs,
// "Whole films"), and Safari asks for the pieces it wants. FFmpeg makes them in order
// from where it was started, each run in a folder of its own; a piece already made is
// sent at once, one FFmpeg will reach shortly is waited for, and any other (a jump)
// starts FFmpeg again from that piece. Every run cuts the film at the same places, so a
// piece is good whichever run made it.
//
// The phone at home gets the picture as it is (plan.mjs, "Whole films, the picture
// kept"): the pieces then start at the file's keyframes, from its index (keyframesOf),
// and the helper cuts FFmpeg's MP4 into them itself ("Kept pieces" below).

const VOD_AHEAD = 4; // pieces past FFmpeg's latest that are worth waiting for
const PIECE_WAIT_MS = 60000; // the longest a piece is waited for

// With the picture kept (plan.mjs, "Whole films, the picture kept"), FFmpeg copies many
// times faster than the film plays, so a piece further on is still worth waiting for;
// once it is this far ahead of the phone it waits (about three minutes of a rich 4K
// film; less on a computer with little memory), and since a kept film takes as much room
// as the provider's file, the pieces furthest from where the phone plays go once a
// session holds this much.
const KEPT_AHEAD = 15;
const KEPT_AHEAD_BYTES = Math.min(512 * 1048576, Math.floor(os.totalmem() / 16));
const KEPT_KEEP_BYTES = 3 * KEPT_AHEAD_BYTES;

// The film's keyframes in its own seconds (FFmpeg's -copyts -start_at_zero clock), from
// the MKV's index (helper/mkv.mjs). The file's start is kept from reading what it holds;
// the index, usually in its last few megabytes, takes one request to the provider, and
// is kept for FFmpeg's jumps too (helper/source.mjs keeps a file's end). Null when the
// file doesn't say, or says something odd.
const keyframeCache = new Map(); // kind:id -> { at, keyframes }

async function keyframesOf(q, described) {
  const cacheKey = q.kind + ":" + q.id;
  const cached = keyframeCache.get(cacheKey);
  if (cached && Date.now() - cached.at < INFO_TTL_MS) return cached.keyframes;
  const file = sourceFile(q);
  await takeSlot(file.key);
  // What comes before the film itself (the SeekHead, Info and Tracks) is in the first
  // few kilobytes, unless the file carries big attachments (fonts) before it.
  let head = file.cachedAt(0, HEAD_BYTES - 1);
  if (!head || head.length < 262144) head = await rangeOf(file, 0, Math.min(1048576, file.size || 1048576) - 1);
  const layout = head ? mkvStart(head) : null;
  if (!layout || !layout.video || !(file.size > 0)) return null;
  let at = layout.cues;
  for (const seekHead of layout.seekHeads) {
    if (at >= 0 || seekHead >= file.size) break;
    const bytes = await rangeOf(file, seekHead, Math.min(file.size, seekHead + 65536) - 1);
    if (bytes) at = mkvSeekHeadCues(bytes, layout.segment);
  }
  if (at < 0 || at >= file.size) return null;
  // The usual place, the end: read to the end of the file, kept for FFmpeg.
  const to = at >= file.size - TAIL_BYTES ? file.size - 1 : Math.min(file.size, at + 4 * 1048576) - 1;
  let bytes = await rangeOf(file, at, to);
  const length = bytes ? mkvCuesLength(bytes) : 0;
  if (!length) return null;
  if (length > bytes.length) {
    const rest = await rangeOf(file, at + bytes.length, at + length - 1);
    if (!rest) return null;
    bytes = Buffer.concat([bytes, rest]);
  }
  const times = mkvCueTimes(bytes, layout.video, layout.scale);
  if (!times || times.length < 2) return null;
  const keyframes = times.map((t) => Math.round((t - described.start) * 1e6) / 1e6);
  // An index that stops well short of the end, or keyframes half a minute apart, would
  // make pieces too long to start quickly.
  let gap = 0;
  for (let i = 1; i < keyframes.length; i++) gap = Math.max(gap, keyframes[i] - keyframes[i - 1]);
  if (gap > 30 || keyframes[keyframes.length - 1] < described.duration - 60) return null;
  keyframeCache.set(cacheKey, { at: Date.now(), keyframes });
  return keyframes;
}

// What Tailscale knows (`tailscale status --json`), asked at most every 20 seconds; null
// when its command isn't there (on Windows and Macs it may not be on the PATH).
const TAILSCALE_COMMANDS = ["tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
let tailscaleAsked = { at: 0, status: null };

async function tailscaleStatus() {
  if (Date.now() - tailscaleAsked.at < 20000) return tailscaleAsked.status;
  let status = null;
  for (const command of TAILSCALE_COMMANDS) {
    status = await new Promise((resolve) => {
      execFile(command, ["status", "--json"], { timeout: 5000, windowsHide: true, maxBuffer: 8 * 1048576 }, (err, stdout) => {
        if (err) return resolve(null);
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve(null);
        }
      });
    });
    if (status) break;
  }
  tailscaleAsked = { at: Date.now(), status };
  return status;
}

function localAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) out.push(a.address);
  return out;
}

// Whether the phone asking from `address` is at home (plan.mjs, "Where the phone is").
async function phoneAtHome(address) {
  const ip = String(address || "").replace(/^::ffff:/i, "");
  if (homeAddress(ip, localAddresses())) return true;
  if (!tailscaleIp(ip)) return false;
  const route = tailscaleRoute(await tailscaleStatus(), ip);
  return route !== "" && homeAddress(route, localAddresses());
}

// Whether the phone gets this film with the picture as it is: { keyframes, starts } (the
// pieces' starts) when it does; otherwise { why }, in words for the window ("" when it
// asked for the picture converted, or isn't the phone).
async function keptPlan(q, described, address) {
  if (q.format !== "fmp4" || q.video !== "copy" || !described.video) return { why: "" };
  const video = described.video;
  if (!phoneKeeps(video, q.hevc)) {
    if (video.codec === "hevc" && !q.hevc) return { why: "the phone said it doesn't play HEVC" };
    return { why: "the phone doesn't play " + video.codec + (video.profile ? " " + video.profile : "") + (video.dvOnly ? " Dolby Vision" : "") + " as it is" };
  }
  if (q.ext !== "mkv") return { why: "only MKV files list their keyframes" };
  if (!(await phoneAtHome(address))) return { why: "the phone is away from home, so it gets a smaller picture" };
  let keyframes = null;
  try {
    keyframes = await keyframesOf(q, described);
  } catch (err) {
    say("Couldn't read the keyframes' index of " + q.kind + " " + q.id + "." + q.ext + ": " + err.message);
  }
  if (!keyframes) return { why: "the file doesn't say where its keyframes are" };
  return { keyframes, starts: keptPieces(keyframes, described.duration) };
}

// The piece holding `secs` of the film, and where piece `n` starts.
function pieceAt(session, secs) {
  if (!session.kept) return Math.min(session.count - 1, Math.floor(secs / VOD_SECONDS));
  let n = 0;
  while (n + 1 < session.count && session.starts[n + 1] <= secs) n++;
  return n;
}

function pieceStart(session, n) {
  if (n >= session.count) return session.described.duration;
  return session.kept ? session.starts[n] : n * VOD_SECONDS;
}

// Starts a phone session: what the file holds, the first run from the piece holding
// `start`, and an answer once that piece is ready. `address`: where the request came
// from (the phone at home gets the picture as it is).
async function startVod(q, address) {
  let described;
  try {
    described = await info(q);
  } catch (err) {
    noteError("Couldn't read " + q.kind + " " + q.id + "." + q.ext + " from the provider: " + err.message);
    throw new Error(lastError.error, { cause: err });
  }
  // A film of unknown length, or sound alone, plays the older way.
  if (!described.video || !(described.duration > 0)) return startHls({ ...q, vod: false });
  let audioTrack = q.audioTrack < described.audio.length ? q.audioTrack : 0;
  if (q.audioLanguage) {
    const found = described.audio.findIndex((a) => a.language === q.audioLanguage);
    if (found >= 0) audioTrack = found;
  }
  const start = Math.min(q.start, Math.max(0, described.duration - 1));
  const tally = startTally();
  // The picture as it is, at home (plan.mjs, "Whole films, the picture kept").
  const plan = await keptPlan(q, described, address);
  const kept = !!plan.starts;
  // Back to a film played a moment ago (resuming after leaving the player, another sound
  // track and back): the pieces made then are still good, so its session carries on.
  const same = [q.kind, q.id, q.ext, audioTrack, q.height, q.subs ? 1 : 0, kept ? "kept" : "converted"].join(":");
  let session = [...sessions.values()].find((s) => s.vod && s.same === same);
  const reused = !!session;
  if (session) {
    session.start = start;
    session.lastUsed = Date.now();
    session.opened = false;
    session.playing = false;
  } else {
    const id = randomBytes(16).toString("hex");
    session = {
      id,
      same,
      dir: path.join(HLS_ROOT, id),
      vod: true,
      q,
      described,
      audioTrack,
      start,
      kept, // the picture as it is: pieces from the file's keyframes, in MP4
      // Pictures for choosing a jump, unless kept keyframes are too slow to decode here.
      pictures: picturesFit(described, kept ? "copy" : "convert"),
      starts: plan.starts || null, // where each piece starts, when kept
      keyframes: plan.keyframes || null,
      count: kept ? plan.starts.length : vodPieces(described.duration),
      done: new Map(), // piece number -> the file holding it
      sizes: new Map(), // piece number -> its bytes (kept pieces)
      init: null, // the MP4 header kept pieces share (init.mp4)
      asked: 0, // the piece the phone asked for last
      waitedMs: 0, // how long the phone waited for pieces since the last pace line
      run: null,
      runs: 0,
      lastUsed: Date.now(),
      opened: false,
      playing: false,
    };
    mkdirSync(session.dir, { recursive: true });
    sessions.set(id, session);
  }
  const id = session.id;
  newestSession = id;
  const sound = described.audio[audioTrack];
  const soundText = !sound ? "no sound" : sound.codec === "aac" && sound.channels <= 2 ? "aac kept as AAC" : sound.codec + " to AAC";
  const keptText = reused ? ` (${session.done.size} pieces kept from before)` : "";
  const picture = kept ? `picture ${described.video.codec} kept as it is, for the phone to decode` : `picture ${described.video.codec} converted to H.264 with ${ENCODER_NAMES[encoder]}${plan.why ? " (" + plan.why + ")" : ""}`;
  say(`Playing ${q.kind} ${q.id}.${q.ext} for the phone from ${clock(start)}: ${picture}; sound ${soundText}${keptText}`);
  const first = pieceAt(session, start);
  session.asked = first;
  try {
    await pieceFile(session, first, { quiet: true });
  } catch (err) {
    if (!reused) dropSession(session);
    // Copying didn't work for this file (its picture wouldn't go into MP4, say): the phone
    // gets it converted instead, as before.
    if (kept && !reused) {
      say("Keeping the picture as it is didn't work, so it's converted instead.");
      return startVod({ ...q, video: "convert" }, address);
    }
    throw err;
  }
  say(`Ready to play after ${((Date.now() - tally.at) / 1000).toFixed(1)} s (${tallySince(tally)}).`);
  const base = "/v1/hls/s/" + id + "/";
  const subtitles = [];
  described.subtitles.slice(0, MAX_SUBTITLES).forEach((sub, n) => {
    if (sub.text && q.subs) subtitles.push({ index: n, language: sub.language, title: sub.title || "", forced: sub.forced, url: base + "sub" + n + ".vtt" });
  });
  return {
    session: id,
    url: base + "index.m3u8",
    vod: true,
    start: 0, // the stream's clock is the film's
    from: start, // where the playlist starts playing
    duration: described.duration,
    video: kept ? "copy" : "convert",
    videoCodec: described.video.codec,
    audioTrack,
    audioPlan: "aac",
    audio: described.audio.map((a) => ({ codec: a.codec, channels: a.channels, language: a.language, title: a.title || "" })),
    subtitles,
    // A picture for every ten seconds once FFmpeg has made it: <prefix><5-digit n>.jpg,
    // or all the new ones at once (list, then bundle; see "Pictures in one file"). None
    // when this computer can't make them in time (picturesFit).
    previews: session.pictures ? { every: PREVIEW_SECONDS, prefix: base + "p", list: base + "previews.json", bundle: base + "previews.bif" } : null,
    ...forTv(q, described),
  };
}

// --- Pictures in one file (the Roku) --------------------------------------------------
//
// The Roku keeps a whole film's pictures itself, so choosing a jump never waits on the
// network: it asks previews.json?after=<seq> what's new, then previews.bif for those
// pictures in one file, and does so again every few seconds while FFmpeg makes more.
// Each picture gets the next number (seq) when it's first seen, from whichever run made
// it. Without atomic writes, a run's newest picture may be half written, so it waits for
// the next one (or the run's end).

function notePictures(session) {
  if (!session.pictures) {
    session.pictures = new Map(); // n -> { file, seq }
    session.pictureSeq = 0;
  }
  for (let r = 1; r <= session.runs; r++) {
    const dir = path.join(session.dir, "r" + r);
    let names;
    try {
      names = readdirSync(dir).filter((name) => /^p\d{5,}\.jpg$/.test(name));
    } catch {
      continue;
    }
    const numbers = names.map((name) => Number(name.slice(1, -4))).sort((a, b) => a - b);
    const live = session.run && session.run.no === r && !session.run.ended;
    if (live && !atomicPictures) numbers.pop();
    for (const n of numbers) {
      if (session.pictures.has(n)) continue;
      session.pictures.set(n, { file: path.join(dir, "p" + String(n).padStart(5, "0") + ".jpg"), seq: ++session.pictureSeq });
    }
  }
}

function seqParam(params, name, fallback) {
  const text = params ? params.get(name) : null;
  const value = text ? Number(text) : NaN;
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

// What's new since `after`: how many pictures and the latest seq, with what's converted
// (pictures will come for it) and where FFmpeg is converting now, in the film's seconds.
function picturesNews(session, after) {
  notePictures(session);
  let count = 0;
  for (const picture of session.pictures.values()) if (picture.seq > after) count++;
  const run = session.run && !session.run.ended ? session.run : null;
  return {
    seq: session.pictureSeq,
    count,
    every: PREVIEW_SECONDS,
    converted: convertedRanges(session.done.keys()),
    running: run ? [run.first * VOD_SECONDS, run.next * VOD_SECONDS] : null,
  };
}

// The pictures numbered after `after` up to `upto`, as one BIF, in order of time.
function picturesBif(session, after, upto) {
  notePictures(session);
  const pictures = [];
  for (const [n, picture] of session.pictures) {
    if (picture.seq <= after || picture.seq > upto) continue;
    try {
      pictures.push({ seconds: n * PREVIEW_SECONDS, data: readFileSync(picture.file) });
    } catch {
      // Gone with its run's folder; the TV does without it.
    }
  }
  pictures.sort((a, b) => a.seconds - b.seconds);
  return bifFile(pictures);
}

// FFmpeg from piece `n` on. Replaces this session's run (and stops anything else using
// the provider's connection).
async function startVodRun(session, n) {
  const hadRun = stopVodRun(session);
  // ended: FFmpeg has stopped, for whatever reason; finished: it got to the film's end.
  // A kept run reads the file itself (no graphics card), and writes its pieces as they
  // come (piece: the one being written; out: its file).
  const run = { no: ++session.runs, first: n, next: n, child: null, ended: false, finished: false, failed: "", stderr: "", timer: 0, hwaccel: session.kept ? "" : hwaccel, again: false };
  Object.assign(run, { piece: -1, out: -1, file: "", bytes: 0, fragments: 0, tracks: null, paused: false, pausedAt: 0, pausedMs: 0 });
  // For the pace line: when the run started, or was last reported on, and how far it had got then.
  Object.assign(run, { reportAt: Date.now(), reportMade: pieceStart(session, n) });
  run.dir = path.join(session.dir, "r" + run.no);
  session.run = run;
  await takeSlot(sourceFile(session.q).key);
  // The last run's connection to the provider needs a moment to close, as in takeSlot.
  if (hadRun) await wait(FREE_SLOT_MS);
  if (session.run !== run || !sessions.has(session.id)) return;
  mkdirSync(run.dir, { recursive: true });
  run.reportAt = Date.now();
  const args = session.kept
    ? keptArgs({
        url: sourceUrl(session.q),
        from: keptPreroll(session.keyframes, session.starts, n),
        probe: session.described,
        dir: run.dir,
        audioTrack: session.audioTrack,
        subtitles: session.q.subs,
        previews: session.pictures,
        atomic: atomicPictures,
        userAgent: ffmpegAgent,
      })
    : vodArgs({
        url: sourceUrl(session.q),
        piece: n,
        encoder,
        probe: session.described,
        dir: run.dir,
        audioTrack: session.audioTrack,
        height: session.q.height,
        subtitles: session.q.subs,
        previews: true,
        atomic: atomicPictures,
        userAgent: ffmpegAgent,
        hwaccel: run.hwaccel,
      });
  const child = spawn(ffmpeg.path, args, { windowsHide: true });
  run.child = child;
  active = child;
  child.stderr.on("data", (d) => {
    run.stderr = (run.stderr + d).slice(-20000);
  });
  if (session.kept) child.stdout.on("data", keptReader(session, run));
  child.on("error", (err) => {
    run.failed = "FFmpeg didn't start: " + err.message;
    run.ended = true;
  });
  child.on("close", (code) => {
    if (active === child) active = null;
    clearInterval(run.timer);
    const finished = code === 0 && !child.stoppedByHelper && !run.failed;
    if (session.kept) {
      // Finished: the piece being written is the film's last, and whole.
      if (finished && run.piece >= 0) keptFinish(session, run);
      else keptDrop(run);
      if (finished) run.finished = true;
    } else {
      notePieces(session, run);
      // Finished: the last piece is done too.
      if (code === 0 && !child.stoppedByHelper) {
        if (existsSync(path.join(run.dir, pieceName(run.next)))) {
          session.done.set(run.next, path.join(run.dir, pieceName(run.next)));
          run.next++;
        }
        run.finished = true;
      }
    }
    run.ended = true;
    if (code !== 0 && !child.stoppedByHelper) {
      const why = lastLines(run.stderr) || "FFmpeg stopped (" + code + ").";
      if (run.hwaccel && hwaccel === run.hwaccel && run.next === run.first) {
        // The graphics card couldn't read this file at all: the processor reads from now
        // on, and the piece waited for is made again that way (pieceFile).
        say(`Reading with ${HWACCEL_NAMES[run.hwaccel] || run.hwaccel} failed (${why}), so the processor reads files from now on.`);
        hwaccel = "";
        run.again = true;
      } else {
        run.failed = run.failed || why;
        noteError(run.failed + " (" + session.q.kind + " " + session.q.id + "." + session.q.ext + ")");
      }
    } else if (run.failed && !child.stoppedByHelper) noteError(run.failed + " (" + session.q.kind + " " + session.q.id + "." + session.q.ext + ")");
  });
  if (!session.kept) run.timer = setInterval(() => notePieces(session, run), 200);
}

// --- Kept pieces ---------------------------------------------------------------------------

// FFmpeg's fragmented MP4 from a kept run, into the playlist's pieces (helper/fmp4.mjs):
// the header once for the session (init.mp4; every run writes the same one), then each
// fragment, a keyframe and what follows it, into the piece it starts in. The fragments
// before the run's first piece (its preroll, plan.mjs keptPreroll) are dropped.
function keptReader(session, run) {
  const boxes = new TopBoxes();
  const header = [];
  let dropping = false;
  return (chunk) => {
    if (run.failed) return;
    try {
      for (const box of boxes.push(chunk)) {
        if (!run.tracks) {
          header.push(Buffer.from(box.bytes));
          if (box.type === "moov") {
            run.tracks = moovTracks(box.bytes);
            if (!session.init) session.init = Buffer.concat(header);
          }
          continue;
        }
        if (box.type === "moof") {
          const at = fragmentStart(box.bytes, run.tracks);
          if (at !== null) {
            const film = at - KEPT_OFFSET;
            dropping = run.piece < 0 && film < session.starts[run.first] - 0.01;
            if (dropping) continue;
            let n = Math.max(run.piece, run.first);
            while (n + 1 < session.count && film >= session.starts[n + 1] - 0.01) n++;
            if (n !== run.piece) {
              keptFinish(session, run);
              if (run.piece < 0 && n > 0 && Math.abs(film - session.starts[n]) > 0.05) say(`FFmpeg began piece ${n} at ${film.toFixed(3)} s rather than ${session.starts[n]} s.`);
              keptOpen(run, n);
            }
          } else if (run.piece < 0) dropping = true;
          if (dropping) continue;
          numberFragment(box.bytes, run.piece * 1000 + ++run.fragments);
          keptWrite(run, box.bytes);
        } else if (box.type === "mdat" && !dropping && run.out >= 0) keptWrite(run, box.bytes);
        // Anything else (an index at the end, when FFmpeg writes one) isn't needed.
      }
    } catch (err) {
      // The temp folder full, or FFmpeg writing something odd: this run stops.
      run.failed = "Couldn't put the film into pieces: " + err.message;
      noteError(run.failed + " (" + session.q.kind + " " + session.q.id + "." + session.q.ext + ")");
      stopRun(run.child);
    }
  };
}

function keptOpen(run, n) {
  run.piece = n;
  run.next = n;
  run.fragments = 0;
  run.bytes = 0;
  run.file = path.join(run.dir, keptPieceName(n));
  run.out = openSync(run.file, "w");
}

function keptWrite(run, bytes) {
  writeSync(run.out, bytes);
  run.bytes += bytes.length;
}

// The piece being written is whole: the phone can have it.
function keptFinish(session, run) {
  if (run.out < 0) return;
  closeSync(run.out);
  run.out = -1;
  session.done.set(run.piece, run.file);
  session.sizes.set(run.piece, run.bytes);
  run.next = run.piece + 1;
  keptFlow(session);
  keptPrune(session);
}

// A piece cut short (the run stopped for a jump, or failed) isn't served.
function keptDrop(run) {
  if (run.out < 0) return;
  try {
    closeSync(run.out);
  } catch {
    // Already closed.
  }
  run.out = -1;
}

// A kept run waits once it has made enough ahead of the phone (KEPT_AHEAD_BYTES), by not
// reading what FFmpeg writes (FFmpeg then waits too), and goes on as the phone catches up.
function keptFlow(session) {
  const run = session.run;
  if (!session.kept || !run || !run.child || run.ended) return;
  let ahead = 0;
  for (const [n, size] of session.sizes) if (n > session.asked && n < run.next) ahead += size;
  if (ahead > KEPT_AHEAD_BYTES && !run.paused) {
    run.paused = true;
    run.pausedAt = Date.now();
    run.child.stdout.pause();
  } else if (ahead <= KEPT_AHEAD_BYTES && run.paused) {
    run.paused = false;
    run.pausedMs += Date.now() - run.pausedAt;
    run.child.stdout.resume();
  }
}

// Past KEPT_KEEP_BYTES, the kept pieces furthest from where the phone plays are deleted
// (made again if it goes back there), never the one it plays or those made ahead of it.
function keptPrune(session) {
  let total = 0;
  for (const size of session.sizes.values()) total += size;
  if (total <= KEPT_KEEP_BYTES) return;
  const run = session.run;
  const ahead = run && !run.ended ? run.next : session.asked + 1;
  const far = [...session.sizes.keys()].filter((n) => n < session.asked - 1 || n >= ahead).sort((a, b) => Math.abs(b - session.asked) - Math.abs(a - session.asked));
  for (const n of far) {
    if (total <= KEPT_KEEP_BYTES) break;
    try {
      rmSync(session.done.get(n), { force: true });
    } catch {
      // Removed with the session's folder.
    }
    total -= session.sizes.get(n);
    session.done.delete(n);
    session.sizes.delete(n);
  }
}

// --- How fast a whole film is made ----------------------------------------------------
//
// Once a minute, for each whole film being made for the phone or the Roku, how fast FFmpeg
// makes it against the film's own speed. Under 1x the player catches up with it and
// stops to wait, however fast the network is: the computer is what holds it back. The
// line also says how long the player waited for pieces in that minute.

const PACE_EVERY_MS = 60000;

function paceLine(session, now) {
  const run = session.run;
  const who = session.q.format === "ts" ? "the Roku" : "the phone";
  const waited = Math.round(session.waitedMs / 1000);
  // Too soon after the run began to say, or a run that's done, or a film nobody plays now.
  if (!run || run.ended || !run.child || now - session.lastUsed > 2 * 60000) {
    session.waitedMs = 0;
    return "";
  }
  const span = now - run.reportAt;
  if (span < 20000) return "";
  const paused = run.pausedMs + (run.paused ? now - run.pausedAt : 0);
  const madeTo = pieceStart(session, run.next);
  const made = madeTo - run.reportMade;
  run.reportAt = now;
  run.reportMade = madeTo;
  run.pausedMs = 0;
  if (run.paused) run.pausedAt = now;
  session.waitedMs = 0;
  const title = session.q.kind + " " + session.q.id + "." + session.q.ext;
  const ahead = clock(Math.max(0, Math.floor(madeTo - pieceStart(session, session.asked))));
  const waitedText = waited > 0 ? " " + who.charAt(0).toUpperCase() + who.slice(1) + " waited " + waited + " s for pieces this last minute." : "";
  if (paused > span / 2) {
    const line = `${title} is ready up to ${clock(Math.floor(madeTo))}, ${ahead} ahead of what ${who} has fetched, so copying waits for it.`;
    return line.charAt(0).toUpperCase() + line.slice(1) + waitedText;
  }
  const pace = made / ((span - paused) / 1000);
  const slow = pace < 1 ? `: slower than the film plays, so ${who} stops to wait` : "";
  return `${session.kept ? "Copying" : "Converting"} ${title} for ${who} at ${pace.toFixed(1)}x the film's speed, ready up to ${clock(Math.floor(madeTo))} (${ahead} ahead of what it has fetched)${slow}.${waitedText}`;
}

setInterval(() => {
  const now = Date.now();
  for (const session of sessions.values()) {
    if (!session.vod) continue;
    const line = paceLine(session, now);
    if (line) say(line);
  }
}, PACE_EVERY_MS).unref();

// A piece is finished once FFmpeg has started the next one.
function notePieces(session, run) {
  while (existsSync(path.join(run.dir, pieceName(run.next + 1)))) {
    session.done.set(run.next, path.join(run.dir, pieceName(run.next)));
    run.next++;
  }
}

// Stops this session's FFmpeg; true when one was running.
function stopVodRun(session) {
  const run = session.run;
  if (!run) return false;
  session.run = null;
  clearInterval(run.timer);
  run.ended = true;
  if (run.child && run.child.exitCode === null) {
    if (active === run.child) active = null;
    stopRun(run.child);
    return true;
  }
  return false;
}

// The file holding piece `n`, made first if need be: waited for when FFmpeg will reach
// it shortly, otherwise FFmpeg starts again from it. Null past the end of the film.
async function pieceFile(session, n, { quiet = false } = {}) {
  const deadline = Date.now() + PIECE_WAIT_MS;
  const at = clock(Math.floor(pieceStart(session, n)));
  let restarted = 0;
  let waitFrom = 0; // when this request began waiting for the run to make the piece
  let mine = null; // the run this request started
  for (;;) {
    const file = session.done.get(n);
    if (file) {
      if (restarted && !quiet) say(`Jumped to ${at}: ready after ${((Date.now() - restarted) / 1000).toFixed(1)} s (${tallySince(mine.tally)}).`);
      // Played up to what FFmpeg has made: the phone waited (the pace line says so).
      else if (waitFrom && !quiet) session.waitedMs += Date.now() - waitFrom;
      return file;
    }
    const run = session.run;
    // The piece the run was on when it failed, or after the last one it made (FFmpeg
    // reached the end before this piece: the film is shorter). One it made earlier and
    // isn't kept any more (keptPrune) is made again below.
    if (run && n === run.next) {
      if (run.failed) throw new Error(run.failed);
      if (run.finished) return null;
    }
    const coming = run && !run.ended && run.first <= n && n <= run.next + (session.kept ? KEPT_AHEAD : VOD_AHEAD);
    if (!coming && mine && run === mine && run.again) {
      // This run's graphics card failed: the same piece again, read by the processor.
      const tally = mine.tally;
      await startVodRun(session, n);
      mine = session.run || { failed: "", tally };
      mine.tally = tally;
      continue;
    }
    if (!coming) {
      // Asked for elsewhere since (the player moved on), or stopped (the TV took over).
      if (mine && run !== mine) throw new Error("Another part of the film was asked for.");
      if (mine) throw new Error(mine.failed || "FFmpeg stopped before " + at + ".");
      restarted = Date.now();
      if (!quiet) say(`Jumping to ${at} in ${session.q.kind} ${session.q.id}.${session.q.ext}.`);
      const tally = startTally();
      await startVodRun(session, n);
      mine = session.run || { failed: "", tally };
      mine.tally = tally;
      continue;
    }
    if (Date.now() > deadline) throw new Error("The piece at " + at + " took over " + PIECE_WAIT_MS / 1000 + " seconds; the provider may be slow.");
    if (!waitFrom) waitFrom = Date.now();
    await wait(150);
  }
}

async function serveVodFile(res, session, name, params) {
  const headers = { "Content-Type": sessionFileType(name), "Cache-Control": "no-store", ...CORS };
  if (name === "previews.json") return sendJson(res, 200, picturesNews(session, seqParam(params, "after", 0)));
  if (name === "previews.bif") {
    const data = picturesBif(session, seqParam(params, "after", 0), seqParam(params, "upto", Infinity));
    res.writeHead(200, { ...headers, "Content-Length": data.length });
    return res.end(data);
  }
  if (name === "index.m3u8") {
    if (!session.opened) {
      session.opened = true;
      say("The phone opened the stream.");
    }
    res.writeHead(200, headers);
    if (session.kept) return res.end(keptPlaylist({ starts: session.starts, duration: session.described.duration, start: session.start }));
    return res.end(vodPlaylist({ duration: session.described.duration, start: session.start }));
  }
  if (name === "init.mp4") {
    // The MP4 header the kept pieces share: there once the first run has begun.
    if (!session.kept) return sendJson(res, 404, { error: "No such file." });
    const deadline = Date.now() + PIECE_WAIT_MS;
    while (!session.init && Date.now() < deadline && sessions.has(session.id)) await wait(150);
    if (!session.init) return sendHelperError(res, 502, "FFmpeg didn't start the film within " + PIECE_WAIT_MS / 1000 + " seconds.");
    res.writeHead(200, { ...headers, "Content-Length": session.init.length });
    return res.end(session.init);
  }
  const sub = /^sub(\d)\.vtt$/.exec(name);
  if (sub) {
    // Each run writes the lines from where it started; together they're the film's.
    const texts = [];
    for (let r = 1; r <= session.runs; r++) {
      try {
        texts.push(readFileSync(path.join(session.dir, "r" + r, name), "utf8"));
      } catch {
        // That run has none (yet).
      }
    }
    res.writeHead(200, headers);
    return res.end(mergeVtt(texts));
  }
  if (/^p\d{5}\.jpg$/.test(name)) {
    // A preview picture, from whichever run made it; none (yet) is a quick 404, never a
    // wait or a new run: pictures only come from what's converted already.
    for (let r = session.runs; r >= 1; r--) {
      const file = path.join(session.dir, "r" + r, name);
      if (!existsSync(file)) continue;
      res.writeHead(200, { ...headers, "Cache-Control": "private, max-age=86400", "Content-Length": statSync(file).size });
      return createReadStream(file)
        .on("error", () => res.destroy())
        .pipe(res);
    }
    return sendJson(res, 404, { error: "Not converted yet." });
  }
  // Kept pieces are MP4 (.m4s), converted ones MPEG-TS.
  const piece = (session.kept ? /^seg(\d{5})\.m4s$/ : /^seg(\d{5})\.ts$/).exec(name);
  const n = piece ? Number(piece[1]) : -1;
  if (n < 0 || n >= session.count) return sendJson(res, 404, { error: "No such piece." });
  // Where the phone is now: a kept run waits once far enough ahead of it (keptFlow).
  session.asked = n;
  keptFlow(session);
  let file;
  try {
    file = await pieceFile(session, n);
  } catch (err) {
    return sendHelperError(res, 502, err.message);
  }
  if (!file) return sendJson(res, 404, { error: "The film ends before this." });
  if (!session.playing) {
    session.playing = true;
    say(`The phone is playing (from ${clock(Math.floor(pieceStart(session, n)))}).`);
  }
  let size;
  try {
    size = statSync(file).size;
  } catch {
    return sendJson(res, 404, { error: "No such piece." });
  }
  res.writeHead(200, { ...headers, "Content-Length": size });
  createReadStream(file)
    .on("error", () => res.destroy())
    .pipe(res);
}

// --- The web app -------------------------------------------------------------------------
//
// Served from the web-iptv-player repo's build: "webApp" under "transcoder" in
// personal.json, or the dist folder of a web-iptv-player checkout next to this repo
// (or inside it, where a clone made from this folder lands).

function webAppPlaces() {
  const places = [process.env.ARANPLUS_WEB_APP, settings.webApp ? path.resolve(root, String(settings.webApp)) : ""];
  places.push(path.resolve(root, "..", "web-iptv-player", "dist"), path.resolve(root, "web-iptv-player", "dist"));
  return places.filter((dir) => dir);
}

function findWebApp() {
  for (const dir of webAppPlaces()) if (existsSync(path.join(dir, "index.html"))) return dir;
  return "";
}

// Where the helper looked, in its window: a checkout that isn't built yet says so.
let lastMissingNote = 0;
function explainMissingWebApp() {
  if (Date.now() - lastMissingNote < 60000) return;
  lastMissingNote = Date.now();
  console.log("");
  console.log("The iPhone app isn't built where the helper looks. It looked in:");
  for (const dir of webAppPlaces()) {
    const repo = path.dirname(dir);
    const state = existsSync(path.join(repo, "package.json")) ? "the repo is there, but not built: run npm install, then npm run build, in " + repo : "nothing there";
    console.log("  " + dir + "  (" + state + ")");
  }
  console.log('Build it in one of those places, or set "webApp" under "transcoder" in personal.json to its dist folder.');
  console.log("");
}

let webApp = findWebApp();

const APP_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
};

const NO_APP_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ARAN+</title>
<style>body{font:17px/1.5 -apple-system,system-ui,sans-serif;background:#151028;color:#F7F3FF;padding:24px;max-width:640px;margin:auto}code{color:#FFD98A}</style></head>
<body><h1>ARAN+ isn't on this computer yet</h1><p>The helper is running and this phone reached it, but the helper can't find the iPhone app's build. The helper's window on the computer now lists the folders it looked in.</p>
<p>On the computer, put the <code>web-iptv-player</code> repo next to the <code>Samsung-IPTV-Player</code> folder, and in it run:</p>
<p><code>npm install</code><br><code>npm run build</code></p><p>Then reload this page; the helper needn't restart. (Or set <code>"webApp"</code> under <code>"transcoder"</code> in personal.json to the app's <code>dist</code> folder.)</p></body></html>`;

// The app's files, gzipped once per version.
const zippedApp = new Map(); // file -> { tag, body }

async function serveApp(req, res, pathname) {
  if (!webApp) {
    webApp = findWebApp();
    if (webApp) console.log("Found the iPhone app in " + webApp);
  }
  if (!webApp) {
    explainMissingWebApp();
    res.writeHead(200, { "Content-Type": APP_TYPES[".html"], "Cache-Control": "no-store" });
    return res.end(NO_APP_PAGE);
  }
  let relative;
  try {
    relative = decodeURIComponent(pathname.slice("/app/".length)) || "index.html";
  } catch {
    return sendJson(res, 400, { error: "Odd request." });
  }
  const file = path.resolve(webApp, relative);
  if (!file.startsWith(webApp + path.sep) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    return res.end("Not found");
  }
  // Files named with their hash never change; the rest are checked against the phone's
  // copy each time (an answer of a few bytes when it's the same).
  const stat = statSync(file);
  const tag = 'W/"' + stat.size.toString(16) + "-" + Math.floor(stat.mtimeMs).toString(16) + '"';
  const type = APP_TYPES[path.extname(file).toLowerCase()] || "application/octet-stream";
  const headers = { "Content-Type": type, "Cache-Control": hashedAsset(path.basename(file)) ? "public, max-age=31536000, immutable" : "no-cache", ETag: tag };
  if (req.headers["if-none-match"] === tag) {
    res.writeHead(304, headers);
    return res.end();
  }
  if (compressible(type) && wantsGzip(req.headers["accept-encoding"])) {
    let zipped = zippedApp.get(file);
    if (!zipped || zipped.tag !== tag) {
      zipped = { tag, body: await gzip(readFileSync(file)) };
      zippedApp.set(file, zipped);
    }
    res.writeHead(200, { ...headers, "Content-Encoding": "gzip", Vary: "Accept-Encoding", "Content-Length": zipped.body.length });
    return res.end(zipped.body);
  }
  res.writeHead(200, { ...headers, "Content-Length": stat.size });
  createReadStream(file).pipe(res);
}

// The account and settings the app needs; the password stays here.
function appSettings() {
  const sync = personal.sync && typeof personal.sync === "object" ? personal.sync : null;
  return {
    ok: true,
    service: "aranplus-helper",
    version: VERSION,
    encoder,
    account: { server: login.server, username: login.username },
    languages: Array.isArray(personal.languages) ? personal.languages.map(String) : [],
    sync: sync && sync.url && sync.key ? { url: String(sync.url), key: String(sync.key) } : null,
  };
}

// --- Routes ------------------------------------------------------------------------------

function failed(res, err) {
  if (res.headersSent) return res.destroy();
  sendHelperError(res, 502, err && err.message ? err.message : String(err));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS);
    return res.end();
  }
  const pathname = url.pathname;
  if (pathname === "/") {
    // A browser goes to the app; the TV's check gets the usual answer.
    if (String(req.headers.accept || "").indexOf("text/html") >= 0) {
      res.writeHead(302, { Location: "/app/" + url.search });
      return res.end();
    }
    return sendJson(res, 200, { ok: true, service: "aranplus-helper", version: VERSION, encoder, hwaccel });
  }
  if (pathname === "/app") {
    res.writeHead(301, { Location: "/app/" + url.search });
    return res.end();
  }
  if (pathname.startsWith("/app/")) return serveApp(req, res, pathname).catch((err) => failed(res, err));
  const piece = /^\/v1\/hls\/s\/([0-9a-f]{32})\/([^/]+)$/.exec(pathname);
  if (piece) return serveSessionFile(res, piece[1], piece[2], url.searchParams).catch((err) => failed(res, err));
  if (!keyMatches(url.searchParams.get("key"))) return sendHelperError(res, 401, "Wrong or missing key.");
  // "ago" (seconds) lets a TV tell a fresh reason from an old one.
  if (pathname === "/v1/last-error") return sendJson(res, 200, { ...lastError, ago: lastError.at ? Math.round((Date.now() - lastError.at) / 1000) : -1 });
  if (pathname === "/v1/app") return sendJson(res, 200, appSettings());
  if (pathname === "/v1/xtream") return xtream(req, res, url).catch((err) => failed(res, err));
  if (pathname === "/v1/fetch") return passFetch(req, res, url).catch((err) => failed(res, err));
  if (pathname === "/v1/stop") {
    stopFor(/^[0-9a-f]{32}$/.test(url.searchParams.get("session") || "") ? url.searchParams.get("session") : "");
    return sendJson(res, 200, { ok: true });
  }
  const source = /^\/v1\/source\/(movie|series)\/([0-9A-Za-z_-]{1,40})\.([0-9a-z]{1,5})$/.exec(pathname);
  if (source) {
    // For FFmpeg on this computer only.
    if (!/^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(req.socket.remoteAddress || "")) return sendHelperError(res, 403, "Only for this computer.");
    const q = { kind: source[1], id: source[2], ext: source[3] };
    return serveSource(req, res, sourceFile(q), { exclusive: true, type: FILE_TYPES[q.ext] || "application/octet-stream", what: q.kind + " " + q.id + "." + q.ext }).catch((err) => failed(res, err));
  }
  const picture = /^\/v1\/preview\/(movie|series)\/([0-9A-Za-z_-]{1,40})\/(p\d{5}\.jpg)$/.exec(pathname);
  if (picture) return servePreview(res, picture[1], picture[2], picture[3]);
  const file = /^\/v1\/file\/(movie|series)\/([0-9A-Za-z_-]{1,40})\.([0-9a-z]{1,5})$/.exec(pathname);
  if (file) return passFile(req, res, { kind: file[1], id: file[2], ext: file[3] }).catch((err) => failed(res, err));
  const q = readQuery(url);
  if (!q) return sendJson(res, 400, { error: "Odd request." });
  if (pathname === "/v1/info") {
    // With hash=1, read from the start and end the helper keeps once it's described.
    return info(q).then(
      async (described) => {
        // Where the pictures for choosing a jump will be (with previews=1 on the stream),
        // or none when this computer can't make them in time, so the TV shows just the
        // time.
        const answer = described.video ? { ...described, previews: picturesFit(described, described.videoPlan === "convert" ? "convert" : "copy") ? previewsFor(q) : null } : described;
        sendJson(res, 200, q.hash ? { ...answer, hash: (await fileHash(q)).hash } : answer);
      },
      (err) => {
        noteError("Couldn't read " + q.kind + " " + q.id + "." + q.ext + " from the provider: " + err.message);
        sendJson(res, 502, { error: lastError.error });
      },
    );
  }
  // With kept=1, only from what the helper keeps, never asking the provider (a TV asks
  // while its film plays, on the provider's one connection).
  if (pathname === "/v1/hash" && url.searchParams.get("kept") === "1") return sendJson(res, 200, { hash: keptHash(q) });
  if (pathname === "/v1/hash") return fileHash(q).then((result) => sendJson(res, 200, result), (err) => failed(res, err));
  if (pathname === "/v1/started") return sendJson(res, 200, { startsAt: streamStart(q) });
  if (pathname === "/v1/hls/start") {
    // The phone may give up before the first pieces are ready (it left the player): then
    // the session it never heard about is stopped, not left converting the whole film.
    let gone = false;
    res.on("close", () => {
      if (!res.writableEnded) gone = true;
    });
    return (q.vod ? startVod(q, req.socket.remoteAddress) : startHls(q)).then(
      (started) => {
        const session = sessions.get(started.session);
        if (gone && session) {
          // A whole-film session keeps its pieces for when the phone comes back.
          if (session.vod) stopVodRun(session);
          else dropSession(session);
          return;
        }
        sendJson(res, 200, started);
      },
      (err) => failed(res, err),
    );
  }
  if (pathname === "/v1/hls/index.m3u8") {
    // For players that take a playlist's address and nothing else (the Roku): MPEG-TS
    // pieces unless asked otherwise, then a redirect to the playlist.
    if (url.searchParams.get("format") !== "fmp4") q.format = "ts";
    if (url.searchParams.get("audio") !== "aac") q.audio = "keep";
    return startHls(q).then(
      (started) => {
        res.writeHead(302, { Location: "s/" + started.session + "/index.m3u8", "Cache-Control": "no-store", ...CORS });
        res.end();
      },
      (err) => failed(res, err),
    );
  }
  if (pathname === "/v1/stream") {
    if (req.method === "HEAD") {
      res.writeHead(200, { "Content-Type": "video/mp2t", ...CORS });
      return res.end();
    }
    return stream(req, res, q).catch((err) => {
      noteError(err.message);
      if (!res.headersSent) sendJson(res, 500, { error: lastError.error });
    });
  }
  return sendJson(res, 404, { error: "Nothing here." });
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") fail(`Port ${port} is already in use. Is the helper already running (in another window, or as the service on a Raspberry Pi)?`);
  fail(err.message);
});

// A QR code drawn with block characters, light on the terminal's dark background, so a
// phone's camera opens the link. Nothing when the qrcode-generator package (installed
// by npm install) isn't there.
async function qrLines(text) {
  let qrcode;
  try {
    qrcode = (await import("qrcode-generator")).default;
  } catch {
    return [];
  }
  const code = qrcode(0, "L");
  code.addData(text);
  code.make();
  const size = code.getModuleCount();
  const margin = 2;
  const light = (row, col) => row < 0 || col < 0 || row >= size || col >= size || !code.isDark(row, col);
  const lines = [];
  for (let row = -margin; row < size + margin; row += 2) {
    let line = "  ";
    for (let col = -margin; col < size + margin; col++) {
      const top = light(row, col);
      const bottom = row + 1 >= size + margin ? false : light(row + 1, col);
      line += top && bottom ? "\u2588" : top ? "\u2580" : bottom ? "\u2584" : " ";
    }
    lines.push(line);
  }
  return lines;
}

// The temp folder of earlier runs' HLS pieces.
try {
  rmSync(HLS_ROOT, { recursive: true, force: true });
} catch {
  // In use by an FFmpeg still running from before; it goes next time.
}
mkdirSync(HLS_ROOT, { recursive: true });

server.listen(port, "0.0.0.0", async () => {
  console.log("");
  console.log(`ARAN+ helper ${VERSION} is running.`);
  console.log(`  The TV reaches it at ${settings.url}`);
  const host = new URL(settings.url).hostname;
  if (host !== address && host !== "localhost" && host !== "127.0.0.1") {
    console.log(`  This computer's address looks like ${address} now. If the TV can't reach the helper,`);
    console.log(`  change "url" under "transcoder" in personal.json and run npm run install:tv again.`);
  }
  console.log(`  ${ffmpeg.version}`);
  if (small) console.log(`  Running on ${small}.`);
  console.log(`  Pictures are converted with ${ENCODER_NAMES[encoder]} (${encoder}${encoder === "libx264" ? ", " + x264Preset : ""}).`);
  console.log(`  Files are read with ${hwaccel ? (HWACCEL_NAMES[hwaccel] || hwaccel) + " (" + hwaccel + ")" : "the processor"}.`);
  if (addedSettings) {
    console.log("");
    console.log("  Added the helper's address and key to personal.json. Run npm run install:tv once");
    console.log("  so the TV knows them.");
    if (process.platform === "win32") console.log("  If Windows asks whether Node.js may use the network, allow private networks.");
  }
  // The phone needs this computer's address now, not the one the TV was built with.
  const linkAt = (host) => `http://${host}:${port}/app/?key=${encodeURIComponent(key)}`;
  const tailscale = tailscaleAddress();
  console.log("");
  if (tailscale) {
    // One address for every network the phone is on, so it's the one to add.
    console.log("On your iPhone, with Tailscale on, open this link in Safari, or point the camera at");
    console.log("the code. It works on 5G and on any Wi-Fi. Then Share > Add to Home Screen. The");
    console.log("link holds the helper's key, so keep it to yourself.");
    console.log(`  ${linkAt(tailscale)}`);
    for (const line of await qrLines(linkAt(tailscale))) console.log(line);
    console.log(`  Without Tailscale, on this computer's Wi-Fi only: ${linkAt(address)}`);
  } else {
    console.log("On your iPhone (on the same Wi-Fi), open this link in Safari, or point the camera");
    console.log("at the code. Then Share > Add to Home Screen. The link holds the helper's key, so");
    console.log("keep it to yourself.");
    console.log(`  ${linkAt(address)}`);
    for (const line of await qrLines(linkAt(address))) console.log(line);
    console.log("  To watch on 5G or another Wi-Fi too, put Tailscale (tailscale.com) on this computer");
    console.log("  and the phone, and start the helper again: it then shows a link that works anywhere.");
  }
  if (webApp) console.log("  (The iPhone app is in " + webApp + ")");
  if (!webApp) explainMissingWebApp();
  console.log("");
  // systemd sets INVOCATION_ID for the services it runs (helper/setup-pi.sh).
  if (process.env.INVOCATION_ID) console.log("Running as a service: it starts with this computer and again by itself if it stops.");
  else console.log("Leave this window open while you watch. Ctrl+C stops the helper.");
  console.log("");
});

// A fault in one request (a bug in Node's own code, as with fetch before) mustn't close
// the helper the TV and the phone rely on: say what happened and carry on.
process.on("uncaughtException", (err) => {
  noteError("Something went wrong inside the helper, which carried on: " + (err && err.stack ? err.stack.split("\n").slice(0, 3).join(" / ") : String(err)));
});

// Ctrl+C in the window, or the service being stopped.
function stopHelper() {
  if (active) stopRun(active);
  try {
    rmSync(HLS_ROOT, { recursive: true, force: true });
  } catch {
    // FFmpeg may still hold a file; it goes next time.
  }
  process.exit(0);
}
process.on("SIGINT", stopHelper);
process.on("SIGTERM", stopHelper);
