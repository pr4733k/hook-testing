"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { dialogue, EXPORT_LIFETIME, timestamp, type Cut, type HookAnalysis } from "../lib/hook-cutter";

type SavedExport = { id: string; filename: string; title: string; blob: Blob; expires: number };

function errorText(error: unknown) {
  return error instanceof Error ? error.message : "Variations could not complete this step.";
}

function elapsed(item: SavedExport) {
  const hours = Math.max(0, Math.ceil((item.expires - Date.now()) / 3_600_000));
  return hours ? "Expires in " + hours + (hours === 1 ? " hour" : " hours") : "Expired";
}

export default function HookCutter({ configured }: { configured: boolean }) {
  const [file, setFile] = useState<File>();
  const [sourceUrl, setSourceUrl] = useState("");
  const [preview, setPreview] = useState<SavedExport>();
  const [exportUrl, setExportUrl] = useState("");
  const [sourceId,setSourceId]=useState("");
  const sourceExpires=useRef(0);
  const uploadInput=useRef<HTMLInputElement>(null);
  const [duration, setDuration] = useState(0);
  const [analysis, setAnalysis] = useState<HookAnalysis>();
  const [selected, setSelected] = useState<number[]>([]);
  const [instructions, setInstructions] = useState("");
  const [draft, setDraft] = useState<Cut[]>();
  const [outputs, setOutputs] = useState<SavedExport[]>([]);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const player = useRef<HTMLVideoElement>(null);
  const pending = useRef<{start: number; end: number} | null>(null);
  const busy = !!status;

  useEffect(() => {
    if (!file) { setSourceUrl(""); return; }
    const url = URL.createObjectURL(file);
    setSourceUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  useEffect(() => {
    if (!preview) { setExportUrl(""); return; }
    const url = URL.createObjectURL(preview.blob);
    setExportUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [preview]);

  useEffect(() => {
    function refresh() {
      const now = Date.now();
      setOutputs(items => items.some(item=>item.expires<=now)?items.filter(item => item.expires > now):items);
      setPreview(item => item && item.expires > now ? item : undefined);
      if(sourceExpires.current && sourceExpires.current<=now){
        sourceExpires.current=0;pending.current=null;setFile(undefined);setSourceId("");setDraft(undefined);
        if(uploadInput.current)uploadInput.current.value="";
        setNotice("The source video expired and was removed. Its saved analysis can be reused by uploading the video again.");
      }
    }
    refresh();
    const timer = window.setInterval(refresh, 1000);
    document.addEventListener("visibilitychange",refresh);window.addEventListener("focus",refresh);
    return () => { window.clearInterval(timer);document.removeEventListener("visibilitychange",refresh);window.removeEventListener("focus",refresh); };
  }, []);

  async function openFile(next?: File) {
    if (!next || busy) return;
    if (next.size > 250 * 1024 * 1024) {
      setError("Choose a video under 250 MB.");
      return;
    }
    pending.current = null;
    setFile(next);
    setSourceId("");sourceExpires.current=Date.now()+EXPORT_LIFETIME;
    setAnalysis(undefined);
    setDraft(undefined);
    setSelected([]);
    setInstructions("");
    setDuration(0);
    setPreview(undefined);
    setError("");
    setNotice("");
    setStatus("Checking saved analysis…");
    try{
      const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",await next.arrayBuffer())),n=>n.toString(16).padStart(2,"0")).join("");
      setSourceId(hash);
      const response=await fetch(`/api/analysis?sourceId=${hash}`),result=await response.json();
      if(!response.ok)throw new Error(result.error||"Could not check saved analysis.");
      if(result.analysis){setAnalysis(result.analysis);setDuration(result.duration);setNotice(result.analysis.notice||"Saved analysis loaded—no AI credits used. Select suggestions or enter custom clip ranges.");}
    }catch(problem){setError(errorText(problem));}finally{setStatus("");}
  }

  async function analyse(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || !sourceId || busy || sourceExpires.current<=Date.now()) return;
    setError("");
    setNotice("");
    setStatus("Preparing the analysis copy…");
    try {
      const media = await import("../lib/hook-cutter-media");
      const prepared = await media.prepareAnalysis(file);
      const form = new FormData();
      form.set("video", prepared.video, "analysis.mp4");
      form.set("audio", prepared.audio, "speech.wav");
      form.set("sourceId", sourceId);
      form.set("duration", String(prepared.duration));
      setStatus("Matching the dialogue and analysing the footage…");
      const response = await fetch("/api/analysis", {method:"POST", body:form});
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Could not analyse this reel.");
      const next = result as HookAnalysis;
      setAnalysis(next);
      setDuration(prepared.duration);
      setSelected([]);
      setDraft(undefined);
      setNotice(next.notice);
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setStatus("");
    }
  }

  async function generate(cuts: Cut[]) {
    if (!file || !cuts.length || busy || sourceExpires.current<=Date.now()) return;
    setError("");
    setNotice("");
    setStatus("Preparing MP4 previews…");
    const rendered: SavedExport[] = [];
    try {
      const media = await import("../lib/hook-cutter-media");
      for (const [index, cut] of cuts.entries()) {
        setStatus("Rendering variation " + (index + 1) + " of " + cuts.length + "…");
        const blob = await media.renderClips(file, cut.clips);
        if(sourceExpires.current<=Date.now())throw new Error("The source video expired. Upload it again to reuse its analysis.");
        const stem = file.name.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 55) || "reel";
        const filename = stem + "-" + cut.title.replace(/[^a-zA-Z0-9]+/g,"-").slice(0,45) + "-" + String(index + 1).padStart(2, "0") + ".mp4";
        const item = { id: crypto.randomUUID(), filename, title:cut.title, blob, expires:Date.now() + EXPORT_LIFETIME };
        rendered.push(item);
        setOutputs(previous => [item, ...previous]);
      }
      setNotice("Variations are kept in this session only, for at most 24 hours. Download them before closing this page.");
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      if (rendered.length) {
        pending.current = null;
        setPreview(rendered[0]);
      }
      setStatus("");
    }
  }

  function playRange(start: number, end: number) {
    pending.current = {start, end};
    if (preview) {
      setPreview(undefined);
      return;
    }
    seekToPending();
  }

  function seekToPending() {
    if (!pending.current || !player.current || !player.current.readyState) return;
    player.current.currentTime = pending.current.start;
    void player.current.play().catch(() => undefined);
  }

  function download(item: SavedExport) {
    if (item.expires <= Date.now()) return;
    const url = URL.createObjectURL(item.blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = item.filename;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function matchCuts() {
    if (!analysis || !sourceId || busy) return;
    setError("");
    setStatus("Matching approximate timestamps and dialogue…");
    try {
      const response=await fetch("/api/analysis",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({operation:"match",sourceId,instructions})});
      const result=await response.json();if(!response.ok)throw new Error(result.error||"Could not match these clips.");
      setDraft(result.cuts);
    } catch (problem) {
      setDraft(undefined);
      setError(errorText(problem));
    }finally{setStatus("");}
  }

  return <main className="hook-workspace">
    <header className="hook-heading">
      <h1>Hook Testing</h1>
      <p>Make new openings from a reel’s existing dialogue and footage.</p>
    </header>
    {!configured && <p className="hook-status" role="status">Set <code>OPENROUTER_API_KEY</code> in <code>.env.local</code> and restart to enable new AI analysis.</p>}
    <form className="hook-panel hook-import" onSubmit={analyse}>
      <label htmlFor="hook-upload">Source video
        <input ref={uploadInput} id="hook-upload" type="file" accept="video/*,.mkv,.mov" disabled={busy}
          onChange={event => void openFile(event.target.files?.[0])} />
      </label>
      <button className="hook-primary" type="submit" disabled={!configured || !file || !sourceId || busy || !!analysis?.model}>{analysis?.model?"Saved analysis ready":analysis?"Retry AI suggestions":"Suggest variations"}</button>
      <small>Analysis sends a compressed video and audio to OpenRouter. Only the transcript and edit suggestions are cached on your computer. Source video and rendered previews stay in this tab for up to 24 hours. Download before closing. Up to 3 minutes and 250 MB.</small>
    </form>
    {status && <p className="hook-status" role="status">{status}</p>}
    {error && <p className="hook-status hook-error" role="alert">{error}</p>}
    {notice && <p className="hook-status" role="status">{notice}</p>}

    {(sourceUrl || analysis || outputs.length > 0) && <div className="hook-grid">
      <section className="hook-panel hook-preview">
        <h2>{preview?.title || "Source preview"}</h2>
        {(preview ? exportUrl : sourceUrl) && <video ref={player} key={preview ? exportUrl : sourceUrl}
          controls playsInline src={preview ? exportUrl : sourceUrl} onLoadedMetadata={seekToPending}
          onTimeUpdate={() => {
            if (pending.current && player.current && player.current.currentTime >= pending.current.end) {
              player.current.pause();
              pending.current = null;
            }
          }} />}
        {preview && sourceUrl && <button type="button" onClick={() => { pending.current = null; setPreview(undefined); }}>Back to source</button>}
      </section>
      <div className="hook-column">
        {outputs.length > 0 && <section className="hook-panel">
          <h2>Generated variations</h2>
          <p>Available in this session for at most 24 hours. Download before closing.</p>
          <ul className="hook-list">{outputs.map(item => <li key={item.id}>
            <div><strong>{item.title}</strong><small>{elapsed(item)}</small></div>
            <div className="hook-actions">
              <button type="button" onClick={() => { pending.current = null; setPreview(item); }}>Preview</button>
              <button type="button" onClick={() => download(item)}>Download MP4</button>
            </div>
          </li>)}</ul>
        </section>}
        {analysis && <section className="hook-panel">
          <h2>{analysis.model?`AI suggested ${analysis.selections.length} ${analysis.selections.length===1?"variation":"variations"}`:"Video analysis unavailable"}</h2>
          <p>{!analysis.model?"The transcript is ready, but video analysis did not complete. Retry AI suggestions or match custom cuts below.":analysis.selections.length ? "Choose complete edits to render. Each includes an opening, supporting sections and an ending." : "AI found no standalone hooks in a completed analysis. You can still assemble timestamp edits below."}</p>
          {analysis.failure&&<details><summary>Analysis diagnostic</summary><p>{analysis.failure.code} · {analysis.failure.model}</p><p>{analysis.failure.message}</p><p>Request: {analysis.failure.requestId} · {analysis.failure.responseStatus} {analysis.failure.finishReason}</p></details>}
          <ul className="hook-list">{analysis.selections.map((hook, index) => <li key={hook.first}>
            <label className="hook-choice"><input type="checkbox" checked={selected.includes(index)} disabled={busy}
              onChange={event => setSelected(values => event.target.checked ? [...values, index] : values.filter(value => value !== index))} />
              <span><strong>{hook.label}</strong><small>{timestamp(hook.start)}–{timestamp(hook.end)}</small>
                {hook.text}{hook.clips&&<small>{hook.clips.reduce((n,clip)=>n+clip.end-clip.start,0).toFixed(1)}s full video · {hook.clips.length} sections</small>}{hook.reason && <small>{hook.reason}</small>}</span>
            </label>
            <button type="button" onClick={() => playRange(hook.start, hook.end)}>Play line</button>
            {hook.clips&&<details><summary>Edit sequence</summary>{hook.clips.map((clip,i)=><p key={i}>{timestamp(clip.start)}–{timestamp(clip.end)} · {dialogue(clip,analysis.words)}</p>)}</details>}
          </li>)}</ul>
          {selected.length > 0 && <button className="hook-primary" type="button" disabled={busy || !file}
            onClick={() => void generate(analysis.selections.filter((_, index) => selected.includes(index))
              .map(hook => ({ title: hook.label, clips: hook.clips, note: hook.reason })))}>
            Create {selected.length} {selected.length === 1 ? "variation" : "variations"}
          </button>}
        </section>}
        {analysis && <section className="hook-panel">
          <h2>Timestamp edits</h2>
          <p>One clip per line, joined into one variation in that order. Approximate timestamps and words are both used to find the dialogue. Review the matches before creating.</p>
          <label htmlFor="hook-instructions">Cut instructions</label>
          <textarea id="hook-instructions" value={instructions} maxLength={4000} rows={4} disabled={busy} spellCheck={false}
            placeholder={"00:18 (here’s what changed) - 00:23\n00:06 - 00:14\n00:25 - 00:29"}
            onChange={event => {setInstructions(event.target.value);setDraft(undefined);}} />
          <div className="hook-actions">
            <button type="button" onClick={()=>void matchCuts()} disabled={busy || !file || !instructions.trim()}>Match dialogue</button>
            {draft && <button type="button" className="hook-primary" disabled={busy || !file} onClick={() => void generate(draft)}>Create matched variation</button>}
          </div>
          {draft && <ul className="hook-list">{draft.map(cut => <li key={cut.title} className="hook-draft">
            <strong>{cut.title}</strong>
            {cut.clips.map((clip, index) => <p key={index}>
              <button type="button" onClick={() => playRange(clip.start, clip.end)}>{timestamp(clip.start)}–{timestamp(clip.end)}</button>
              {" "}{dialogue(clip, analysis.words)}
            </p>)}
            {cut.note && <small>{cut.note}</small>}
          </li>)}</ul>}
          <details className="hook-transcript"><summary>Word-timed transcript</summary>
            <p>{analysis.words.map((word, index) => <button key={index} type="button" title={timestamp(word.start)}
              onClick={() => playRange(word.start, Math.min(duration, word.end + .25))}>{word.text}</button>)}</p>
          </details>
        </section>}
      </div>
    </div>}
  </main>;
}
