import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GET, POST } from "../app/api/analysis/route";
import { normalizeTimedWords, resolveCuts } from "../lib/hook-cutter";

const url = "http://127.0.0.1:3000/api/analysis";
const sourceId = "a".repeat(64);

function media(id = sourceId) {
  const body = new FormData();
  body.set("sourceId", id);
  body.set("duration", "12");
  body.set("video", new Blob(["fake video"], { type: "video/mp4" }), "video.mp4");
  body.set("audio", new Blob(["fake audio"], { type: "audio/wav" }), "audio.wav");
  return new Request(url, { method: "POST", body });
}

test("loopback API isolates the key, caches analysis, preserves order, and reuses transcripts on failure", async () => {
  const folder = await mkdtemp(join(tmpdir(), "hook-testing-"));
  const cwd = process.cwd(), fetch = globalThis.fetch;
  const env = { ...process.env };
  const calls: string[] = [];
  let incomplete = false;
  process.chdir(folder);
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_VIDEO_MODEL;
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    calls.push(path);
    assert.match(path, /^https:\/\/openrouter\.ai\/api\/v1\//);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-fixture");
    const request = JSON.parse(String(init?.body));
    assert.equal(init?.cache, "no-store");
    if (path.endsWith("/audio/transcriptions")) {
      assert.equal(request.model, "openai/whisper-1");
      assert.deepEqual(request.timestamp_granularities, ["word"]);
      return Response.json({ words: [
        {word:"Here’s",start:1,end:1.4}, {word:"why",start:1.4,end:2},
        {word:"Try",start:4,end:4.4}, {word:"this",start:4.4,end:5.2},
        {word:"See",start:8,end:8.5}, {word:"more",start:8.5,end:9},
      ] });
    }
    assert.equal(request.model, "google/gemini-3.1-pro-preview");
    assert.equal(request.input[0].content[0].type, "input_video");
    if (incomplete) return Response.json({id:"fixture",status:"incomplete",incomplete_details:{reason:"max_output_tokens"}});
    return Response.json({ status:"completed", output:[{content:[{type:"output_text",text:JSON.stringify({hooks:[
      {first:2,last:3,label:"Lead with the tip",reason:"Tip → context → ending",clips:[{first:2,last:3},{first:0,last:1},{first:4,last:5}]},
    ]})}]}] });
  };
  try {
    assert.equal((await GET(new Request(url, {headers:{host:"external.example"}}))).status, 403);
    assert.equal((await POST(new Request(url, {method:"POST",headers:{origin:"https://external.example"}}))).status, 403);
    assert.equal((await POST(new Request(url, {method:"POST",headers:{"content-type":"multipart/form-data; boundary=test","content-length":"20000000"},body:"x"}))).status, 400);
    assert.equal((await POST(media())).status, 503);
    assert.equal(calls.length, 0);
    process.env.OPENROUTER_API_KEY = "test-fixture";
    const response = await POST(media());
    assert.equal(response.status, 200);
    const analysis = await response.json();
    assert.deepEqual(analysis.selections[0].clips, [{start:4,end:5.2},{start:1,end:2},{start:8,end:9}]);
    assert.equal(calls.length, 2);
    assert.deepEqual(await readdir(".hook-testing-cache"), [sourceId+".json"]);
    const data = await readFile(join(".hook-testing-cache",sourceId+".json"),"utf8");
    assert.doesNotMatch(data, /test-fixture|fake video|fake audio/);
    const cached = await GET(new Request(url+"?sourceId="+sourceId));
    assert.deepEqual((await cached.json()).analysis, analysis);
    assert.deepEqual(await (await POST(media())).json(), analysis);
    const matched = await POST(new Request(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({operation:"match",sourceId,instructions:"00:04 (Try) - 00:05 (this)\n00:01 - 00:02"})}));
    assert.equal(matched.status,200);
    assert.deepEqual((await matched.json()).cuts[0].clips,[{start:4,end:5.2},{start:1,end:2}]);
    assert.equal(calls.length, 2);

    incomplete = true;
    const secondId = "b".repeat(64);
    const failed = await (await POST(media(secondId))).json();
    assert.equal(failed.model,null);
    assert.equal(failed.failure.finishReason,"max_output_tokens");
    assert.equal(failed.words.length,6);
    incomplete = false;
    assert.equal((await POST(media(secondId))).status,200);
    assert.equal(calls.length,5); // Retry only re-runs video analysis, not transcription.
  } finally {
    globalThis.fetch = fetch;
    process.env = env;
    process.chdir(cwd);
    await rm(folder,{recursive:true,force:true});
  }
});

test("timed transcript keeps zero-duration words and approximate cuts follow user order", () => {
  const words = normalizeTimedWords([
    {text:"An",start:0,end:1},{text:"extra",start:1.5,end:1.5},{text:"example",start:2,end:3},
    {text:"And again",start:7,end:8},
  ], 10);
  assert.equal(words[1].text, "extra");
  assert.deepEqual(resolveCuts("00:07 (and again) - 00:08\n00:00 - 00:03 (exampel)",words,10)[0].clips,[{start:7,end:8},{start:0,end:3}]);
});
