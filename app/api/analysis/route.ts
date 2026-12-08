import { loadAnalysis, saveAnalysis, validSourceId } from "../../../lib/analysis-cache";
import { analyseHookFootage, analysisModel, matchHookCuts, OpenRouterError } from "../../../lib/openrouter";
import { MAX_HOOK_AUDIO, MAX_HOOK_SECONDS, MAX_HOOK_VIDEO, type HookAnalysis } from "../../../lib/hook-cutter";

export const runtime = "nodejs";

const maxUpload = MAX_HOOK_VIDEO + MAX_HOOK_AUDIO + 8192;
const inFlight = new Map<string, Promise<HookAnalysis>>();

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

function allowed(request: Request) {
  const host = request.headers.get("host") ?? new URL(request.url).host;
  const origin = request.headers.get("origin");
  return /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(host)
    && (!origin || origin === "http://" + host)
    && request.headers.get("sec-fetch-site") !== "cross-site";
}

async function readBody(request: Request, limit: number) {
  if (!request.body || Number(request.headers.get("content-length")) > limit) {
    throw new Error("The request is too large or empty.");
  }
  const chunks: Buffer[] = [];
  let length = 0;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new Error("The request is too large.");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

export async function GET(request: Request) {
  if (!allowed(request)) return json({ error: "Open this app locally." }, 403);
  const id = new URL(request.url).searchParams.get("sourceId");
  if (!validSourceId(id)) return json({ error: "Choose a video first." }, 400);
  try {
    const saved = await loadAnalysis(id);
    if (!saved) return json({ analysis: null });
    const { analysis, duration } = saved;
    if (analysis.model && analysis.model !== analysisModel()) {
      return json({ analysis: { ...analysis, model: null, selections: [], notice: "Saved transcript ready. Run suggestions with the configured model." }, duration });
    }
    return json(saved);
  } catch {
    return json({ error: "Could not read the local analysis cache." }, 500);
  }
}

export async function POST(request: Request) {
  if (!allowed(request)) return json({ error: "Open this app locally." }, 403);
  const type = request.headers.get("content-type") || "";
  try {
    if (type.startsWith("application/json")) {
      const input = JSON.parse((await readBody(request, 20_000)).toString("utf8"));
      if (input?.operation !== "match" || !validSourceId(input?.sourceId)
        || typeof input.instructions !== "string" || !input.instructions.trim() || input.instructions.length > 4000) {
        return json({ error: "Enter clip ranges for an analysed video." }, 400);
      }
      const saved = await loadAnalysis(input.sourceId);
      if (!saved) return json({ error: "Analyse this video before matching custom cuts." }, 400);
      return json({ cuts: await matchHookCuts(input.instructions, saved.analysis.words, saved.duration) });
    }

    if (!/^multipart\/form-data;\s*boundary=[-A-Za-z0-9]{1,100}$/.test(type)) {
      return json({ error: "Expected a video and audio upload." }, 415);
    }
    const form = await new Response(await readBody(request, maxUpload), { headers: { "Content-Type": type } }).formData();
    const id = form.get("sourceId");
    const duration = Number(form.get("duration"));
    const video = form.get("video"), audio = form.get("audio");
    if (!validSourceId(id) || !Number.isFinite(duration) || duration < .5 || duration > MAX_HOOK_SECONDS
      || !(video instanceof Blob) || video.type !== "video/mp4" || !video.size || video.size > MAX_HOOK_VIDEO
      || !(audio instanceof Blob) || audio.type !== "audio/wav" || !audio.size || audio.size > MAX_HOOK_AUDIO) {
      return json({ error: "Choose a video with readable audio, up to three minutes long." }, 400);
    }
    const saved = await loadAnalysis(id);
    const model = analysisModel();
    if (saved?.analysis.model === model) return json(saved.analysis);
    const pending = inFlight.get(id);
    if (pending) return json(await pending);
    const work = (async () => {
      const analysis = await analyseHookFootage(video, audio, duration, saved?.analysis.words, model);
      await saveAnalysis(id, { duration, analysis });
      return analysis;
    })();
    inFlight.set(id, work);
    try { return json(await work); }
    finally { inFlight.delete(id); }
  } catch (error) {
    if (error instanceof OpenRouterError) return json({ error: error.message }, error.status);
    // Never echo provider payloads, file paths, credentials, or request contents.
    return json({ error: error instanceof Error && /^(A range|A resolved|Use a range|Separate clips|Use at most|Keep the|\d+:\d+|The request is too large)/.test(error.message)
      ? error.message : "Could not complete this request. Check the clip ranges or try again." }, 400);
  }
}
