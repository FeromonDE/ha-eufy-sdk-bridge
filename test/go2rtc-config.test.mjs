// The generated go2rtc config is what every consumer ends up pulling, so its source lines carry the
// flags that decide whether a stream is usable. `#async` re-stamps frames from the wall clock: without
// it the eufy feed's own timestamps (dts 0, then a jump) make Home Assistant abort a picture that is
// already flowing — "Timestamp discontinuity detected: last dts = 0, dts = 4219155056". Audio is read by
// go2rtc itself: `ffmpeg:…#audio=copy` cannot write raw ADTS to RTSP ("AAC with no global headers"), and
// a failed audio source takes the whole audio track with it.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";

import { restreamCarriesLiveAudio, writeGo2rtcConfig } from "../go2rtc-config.mjs";
import { loadConfig } from "../src/config.mjs";
import { createState } from "../src/state.mjs";
import { createWsServer } from "../src/ws-server.mjs";

const cams = [
  { sn: "CAM1", stream: "/stream/CAM1" },
  { sn: "CAM2", stream: "/stream/CAM2" },
  { sn: "SENSOR1" }, // no stream path → not a camera, must not appear
];

async function generate(extra = {}, devices = cams) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "go2rtc-"));
  const file = path.join(dir, "go2rtc.yaml");
  const sns = await writeGo2rtcConfig({ selfHost: "127.0.0.1", port: 3000, ...extra, go2rtcConfig: file }, devices);
  return { yaml: fs.readFileSync(file, "utf8"), sns };
}

function savedConfig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "go2rtc-discovery-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { selfHost: "127.0.0.1", port: 3000, go2rtcAudio: true, go2rtcConfig: path.join(dir, "go2rtc.yaml") };
}

test("partial discovery preserves the saved camera's complete audio and optical-view sources", async (t) => {
  const cfg = savedConfig(t);
  await writeGo2rtcConfig(cfg, [
    {
      sn: "SAVED",
      model: "T8410",
      stream: "/stream/SAVED",
      views: [{ id: "SAVED_view_1", stream: "/stream/SAVED?view=1" }],
    },
  ]);
  const before = parse(fs.readFileSync(cfg.go2rtcConfig, "utf8")).streams.SAVED_view_1;

  await writeGo2rtcConfig(cfg, [{ sn: "LATE", stream: "/stream/LATE" }]);

  const after = parse(fs.readFileSync(cfg.go2rtcConfig, "utf8"));
  assert.deepEqual(after.streams.SAVED_view_1, before);
  assert.equal(after.streams.LATE.length, 3);
});

test("an empty discovery preserves previously generated streams", async (t) => {
  const cfg = savedConfig(t);
  await writeGo2rtcConfig(cfg, cams);
  const before = parse(fs.readFileSync(cfg.go2rtcConfig, "utf8")).streams;

  await writeGo2rtcConfig(cfg, []);

  assert.deepEqual(parse(fs.readFileSync(cfg.go2rtcConfig, "utf8")).streams, before);
});

test("legacy inline streams survive discovery of a different camera", async (t) => {
  const cfg = savedConfig(t);
  const legacy = "ffmpeg:http://127.0.0.1:3000/stream/LEGACY#video=copy";
  fs.writeFileSync(cfg.go2rtcConfig, `streams:\n  LEGACY: ${legacy}\n`);

  await writeGo2rtcConfig(cfg, [{ sn: "LATE", stream: "/stream/LATE" }]);

  assert.equal(parse(fs.readFileSync(cfg.go2rtcConfig, "utf8")).streams.LEGACY, legacy);
});

test("an unreadable saved registry is reported without overwriting its contents", async (t) => {
  const cfg = savedConfig(t);
  const broken = "streams: [unterminated\n";
  fs.writeFileSync(cfg.go2rtcConfig, broken);

  await assert.rejects(writeGo2rtcConfig(cfg, cams));

  assert.equal(fs.readFileSync(cfg.go2rtcConfig, "utf8"), broken);
});

test("every camera video stream defaults to direct HTTP", async () => {
  const { yaml, sns } = await generate();
  assert.deepEqual(sns, ["CAM1", "CAM2"]);
  assert.match(yaml, /\n {2}CAM1:\n {4}- http:\/\/127\.0\.0\.1:3000\/stream\/CAM1\n/);
});

test("each camera's audio is read by go2rtc itself, with an Opus loopback for WebRTC", async () => {
  const { yaml } = await generate({ go2rtcAudio: true });
  assert.ok(
    yaml.includes(
      "/stream/CAM1\n    - http://127.0.0.1:3000/audio/CAM1\n    - ffmpeg:CAM1#audio=opus#raw=eufy_audio_timestamps\n",
    ),
  );
  assert.equal(parse(yaml).ffmpeg.eufy_audio_timestamps, "-af asetpts=N/SR/TB");
  assert.ok(!yaml.includes("audio=copy"), "an ffmpeg copy of raw ADTS fails on RTSP and loses the audio track");
});

test("a camera listed in NO_AUDIO gets no audio source and no Opus loopback, others keep theirs", async () => {
  const { yaml } = await generate({ go2rtcAudio: true, noAudio: ["CAM1"] });
  const { streams } = parse(yaml);
  assert.deepEqual(streams.CAM1, ["http://127.0.0.1:3000/stream/CAM1"]);
  assert.ok(streams.CAM2.includes("http://127.0.0.1:3000/audio/CAM2"));
  assert.equal(restreamCarriesLiveAudio({ go2rtcAudio: true, noAudio: ["CAM1"] }, "CAM1"), false);
  assert.equal(restreamCarriesLiveAudio({ go2rtcAudio: true, noAudio: ["CAM1"] }, "CAM2"), true);
});

test("secondary NVR audio and Opus loopback retain the advertised optical source", async () => {
  const { yaml } = await generate({ go2rtcAudio: true }, [
    {
      sn: "CAMERA_S4",
      model: "T8E00",
      name: "Driveway PoE S4",
      deviceClass: "other",
      stream: "/stream/CAMERA_S4",
      views: [
        { view: 1, id: "CAMERA_S4_view_1", stream: "/stream/CAMERA_S4?view=1", snapshot: "/snapshot/CAMERA_S4?view=1" },
      ],
    },
  ]);
  assert.ok(
    yaml.includes(
      "CAMERA_S4_view_1:\n    - http://127.0.0.1:3000/stream/CAMERA_S4?view=1\n    - http://127.0.0.1:3000/audio/CAMERA_S4?view=1\n    - ffmpeg:CAMERA_S4_view_1#audio=opus#raw=eufy_audio_timestamps\n",
    ),
  );
});

// An H.265 camera plays nowhere that lacks an H.265 decoder (a Pi's Chromium, WebRTC in desktop Chrome),
// so a listed camera is converted to H.264, scaled, with an even height, and rate-capped (go2rtc-config.mjs
// says why: uncapped, the live view froze); the rest are still copied.
const CAP = "#raw=eufy_video_rate_cap";

test("a camera listed for transcoding is converted to H.264 at the set width, rate-capped", async () => {
  const { yaml } = await generate({ transcodeH264: ["CAM2"], transcodeWidth: 1280 });
  assert.ok(
    yaml.includes(`    - ffmpeg:http://127.0.0.1:3000/stream/CAM2#video=h264#width=1280#height=-2${CAP}#async\n`),
  );
  assert.ok(yaml.includes("    - http://127.0.0.1:3000/stream/CAM1\n"));
});

test("a camera listed for transcoding keeps its own size when no width is set, still rate-capped", async () => {
  const { yaml } = await generate({ transcodeH264: ["CAM2"] });
  assert.ok(yaml.includes(`    - ffmpeg:http://127.0.0.1:3000/stream/CAM2#video=h264${CAP}#async\n`));
});

test("a device without a stream path is left out", async () => {
  const { yaml } = await generate();
  assert.ok(!yaml.includes("SENSOR1"), "non-camera devices must not become go2rtc streams");
});

test("go2rtc listens on 1984/8554/8555 by default", async () => {
  const { yaml } = await generate();
  assert.match(yaml, /api:\n  listen: ":1984"\nrtsp:\n  listen: ":8554"\nwebrtc:\n  listen: ":8555"\n/);
});

test("moved go2rtc ports reach both the YAML and the stream.start RTSP URL", async () => {
  const ctx = loadConfig({
    EUFY_EMAIL: "x@y.z",
    EUFY_PASSWORD: "pw",
    GO2RTC_API_PORT: "11984",
    GO2RTC_RTSP_PORT: "18554",
    GO2RTC_WEBRTC_PORT: "18555",
  });
  const { yaml } = await generate(ctx.cfg);
  assert.match(yaml, /api:\n  listen: ":11984"\nrtsp:\n  listen: ":18554"\nwebrtc:\n  listen: ":18555"\n/);

  ctx.state = createState();
  ctx.state.flags.ready = true; // stream.start needs an authenticated session
  ctx.eufy = {};
  Object.assign(ctx, createWsServer(ctx, http.createServer()));
  const sent = [];
  const ws = { readyState: 1, OPEN: 1, send: (s) => sent.push(JSON.parse(s)) };
  await ctx.handleMessage(ws, Buffer.from(JSON.stringify({ id: 1, cmd: "stream.start", sn: "CAM1" })));
  assert.equal(sent[0].rtsp, "rtsp://127.0.0.1:18554/CAM1");
});

test("known indoor H.264 feeds stay direct", async () => {
  const { yaml, sns } = await generate({}, [
    { sn: "INDOOR1", model: "T8400", stream: "/stream/INDOOR1" },
    { sn: "INDOOR2", model: "T8410", stream: "/stream/INDOOR2" },
    { sn: "OTHER", model: "T8416", stream: "/stream/OTHER" },
    { sn: "UNKNOWN", stream: "/stream/UNKNOWN" },
  ]);
  assert.deepEqual(sns, ["INDOOR1", "INDOOR2", "OTHER", "UNKNOWN"]);
  assert.ok(yaml.includes('ffmpeg:\n  eufy_h264: "-analyzeduration 0 -probesize 32768 -f h264 -i {input}"\n'));
  for (const sn of ["INDOOR1", "INDOOR2"]) {
    assert.ok(yaml.includes(`${sn}:\n    - http://127.0.0.1:3000/stream/${sn}\n`));
  }
  for (const sn of ["OTHER", "UNKNOWN"]) {
    assert.ok(yaml.includes(`${sn}:\n    - http://127.0.0.1:3000/stream/${sn}\n`));
  }
});

test("known H.265 feeds stay direct by default", async () => {
  const { yaml } = await generate({}, [
    { sn: "SOLO", model: "T8170", stream: "/stream/SOLO" },
    { sn: "LOCK", model: "T8530", stream: "/stream/LOCK" },
    { sn: "INDOOR", model: "T8410", stream: "/stream/INDOOR" },
  ]);
  assert.ok(yaml.includes('  eufy_hevc: "-analyzeduration 0 -probesize 32768 -f hevc -i {input}"\n'));
  assert.ok(yaml.includes("SOLO:\n    - http://127.0.0.1:3000/stream/SOLO\n"));
  // The T8530 has sent both H.264 and H.265 depending on how its live view starts: keep the probe.
  assert.ok(yaml.includes("LOCK:\n    - http://127.0.0.1:3000/stream/LOCK\n"));
  assert.ok(yaml.includes("INDOOR:\n    - http://127.0.0.1:3000/stream/INDOOR\n"));
});

test("the input selection also preserves advertised optical-view paths", async () => {
  const { yaml } = await generate({}, [
    {
      sn: "INDOOR",
      model: "T8410",
      stream: "/stream/INDOOR",
      views: [{ id: "INDOOR_MAIN", stream: "/stream/INDOOR?view=main" }],
    },
  ]);
  assert.ok(yaml.includes("INDOOR_MAIN:\n    - http://127.0.0.1:3000/stream/INDOOR?view=main\n"));
});

// TRANSCODE_H264 lists physical cameras, so a dual-lens camera (an S4) has both of its views converted,
// each keeping its own id and query. Shape from fubo08's S4/E40 inventory on #151.
test("a camera listed for transcoding has every optical view converted", async () => {
  const { yaml } = await generate({ transcodeH264: ["DUAL"], transcodeWidth: 1920 }, [
    {
      sn: "DUAL",
      model: "T8E00",
      stream: "/stream/DUAL",
      views: [
        { view: 0, id: "DUAL", stream: "/stream/DUAL" },
        { view: 1, id: "DUAL_view_1", stream: "/stream/DUAL?view=1" },
      ],
    },
    { sn: "SINGLE", model: "T8P00", stream: "/stream/SINGLE" },
  ]);
  assert.ok(
    yaml.includes(`    - ffmpeg:http://127.0.0.1:3000/stream/DUAL#video=h264#width=1920#height=-2${CAP}#async\n`),
  );
  assert.ok(
    yaml.includes(
      `    - ffmpeg:http://127.0.0.1:3000/stream/DUAL?view=1#video=h264#width=1920#height=-2${CAP}#async\n`,
    ),
  );
  assert.ok(yaml.includes("    - http://127.0.0.1:3000/stream/SINGLE\n"));
});

test("GO2RTC_AUDIO=0 removes AAC and Opus sources from all streams, including optical outputs", async () => {
  const devices = [
    ...cams,
    {
      sn: "DUAL",
      model: "T8E00",
      stream: "/stream/DUAL",
      views: [
        {
          id: "DUAL",
          stream: "/stream/DUAL",
          outputs: [{ id: "DUAL_HD", stream: "/stream/DUAL?quality=hd" }],
        },
        { id: "DUAL_view_1", stream: "/stream/DUAL?view=1" },
      ],
    },
  ];
  const { cfg } = loadConfig({ GO2RTC_AUDIO: "0", TRANSCODE_H264: "DUAL" });
  const { yaml, sns } = await generate(cfg, devices);
  assert.deepEqual(sns, ["CAM1", "CAM2", "DUAL"]);
  assert.doesNotMatch(yaml, /\/audio\/|#audio=/);
  assert.ok(yaml.includes("CAM1:\n    - http://127.0.0.1:3000/stream/CAM1\n"));
  for (const [id, stream] of [
    ["DUAL", "/stream/DUAL"],
    ["DUAL_HD", "/stream/DUAL?quality=hd"],
    ["DUAL_view_1", "/stream/DUAL?view=1"],
  ]) {
    assert.ok(yaml.includes(`${id}:\n    - ffmpeg:http://127.0.0.1:3000${stream}#video=h264`));
  }
});

test("GO2RTC_AUDIO=1 restores the original generated audio sources", async () => {
  const { yaml } = await generate(loadConfig({ GO2RTC_AUDIO: "1" }).cfg);
  assert.equal(yaml, (await generate({ go2rtcAudio: true })).yaml);
  assert.match(yaml, /\/audio\/CAM1/);
});

test("audio sources are absent by default", async () => {
  const { yaml } = await generate(loadConfig({}).cfg);
  assert.doesNotMatch(yaml, /\/audio\/|#audio=/);
  assert.equal(yaml, (await generate()).yaml);
});

test("go2rtc config includes the backchannel source only for talkback-capable cameras (primary view)", async () => {
  const { yaml } = await generate({}, [
    {
      sn: "TALKCAM",
      model: "T8200",
      stream: "/stream/TALKCAM",
      canTalk: true,
      views: [
        { view: 0, id: "TALKCAM", stream: "/stream/TALKCAM" },
        { view: 1, id: "TALKCAM_view_1", stream: "/stream/TALKCAM?view=1" },
      ],
    },
    { sn: "SILENTCAM", model: "T8500", stream: "/stream/SILENTCAM", canTalk: false },
  ]);
  const streams = parse(yaml).streams;
  assert.ok(streams.TALKCAM.some((s) => s.includes("/talkback/TALKCAM#backchannel=1#format=pcm#audio=alaw/8000")));
  assert.ok(!streams.TALKCAM_view_1.some((s) => s.includes("#backchannel=1")));
  assert.ok(!streams.SILENTCAM.some((s) => s.includes("#backchannel=1")));
});

test("turning audio off removes old audio sources even while discovery is incomplete", async (t) => {
  const cfg = savedConfig(t);
  await writeGo2rtcConfig(cfg, cams);
  assert.equal(parse(fs.readFileSync(cfg.go2rtcConfig, "utf8")).streams.CAM1.length, 3);
  cfg.go2rtcAudio = false;
  await writeGo2rtcConfig(cfg, []);
  const { streams } = parse(fs.readFileSync(cfg.go2rtcConfig, "utf8"));
  assert.deepEqual(streams.CAM1, ["http://127.0.0.1:3000/stream/CAM1"]);
  assert.deepEqual(streams.CAM2, ["http://127.0.0.1:3000/stream/CAM2"]);
});
