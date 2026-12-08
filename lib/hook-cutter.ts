export type Word = { text: string; start: number; end: number };
export type Clip = { start: number; end: number };
export type Cut = { title: string; clips: Clip[]; note?: string };
export type Selection = Clip & { first: number; last: number; text: string; label: string; reason: string; clips: Clip[] };
export type HookAnalysis = { words: Word[]; selections: Selection[]; model: string | null; notice: string;
  failure?: { code:string; message:string; requestId:string; model:string; responseStatus?:string; finishReason?:string } };

export const MAX_HOOK_SECONDS = 180;
export const MAX_HOOK_VIDEO = 8 * 1024 * 1024;
export const MAX_HOOK_AUDIO = 6 * 1024 * 1024;
export const EXPORT_LIFETIME = 24 * 60 * 60 * 1000;

// ASR can give audible words zero-width timestamps. Keep their text and use
// the neighbouring timing gap, or merge an unresolvable token with its neighbour.
export function normalizeTimedWords(source:Word[],duration:number):Word[] {
  const rows=source.filter(w=>w.text&&Number.isFinite(w.start)&&Number.isFinite(w.end)&&w.end>=w.start&&w.start<duration)
    .map(w=>({...w,start:Math.max(0,w.start),end:Math.min(duration,w.end)})).sort((a,b)=>a.start-b.start);
  const result:Word[]=[];let pending="";
  for(let i=0;i<rows.length;i++){
    const word={...rows[i]};
    if(word.end===word.start){
      const before=result.at(-1)?.end??0;
      const next=rows.slice(i+1).find(w=>w.end>w.start);
      const after=next?.start??duration;
      if(after>before){word.start=before;word.end=after;}
      else if(result.length){result[result.length-1].text+=" "+word.text;continue;}
      else {pending+=" "+word.text;continue;}
    }
    word.text=(pending+" "+word.text).trim();pending="";result.push(word);
  }
  if(pending&&result.length)result[result.length-1].text+=pending;
  return result;
}

const CLOCK = "(?:\\d{1,2}:)?\\d{1,3}:[0-5]\\d(?:[.,]\\d{1,3})?";
const POINT = "(" + CLOCK + ")(?:\\s*\\(([^()\\r\\n]+)\\))?";
const RANGE = new RegExp("\\s*" + POINT + "\\s*(?:-|–|—|to)\\s*" + POINT + "\\s*", "iy");
const SEPARATOR = new RegExp("\\s*(?:\\+|,)\\s*(?=" + CLOCK + ")", "y");
const CONTEXT_WORDS = /^(?:because|but then|but here|as a result|just like this|that means|and then|which is)\b/i;

export function timestamp(seconds: number) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  return String(Math.floor(ms / 60000)).padStart(2, "0") + ":" + ((ms % 60000) / 1000).toFixed(3).padStart(6, "0");
}

function fromTimestamp(clock: string) {
  return clock.replace(",", ".").split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}

function canonical(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "");
}

function similarity(a: string, b: string) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  let previous = Array.from({length:b.length + 1}, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j-1] + 1, previous[j] + 1, previous[j-1] + Number(a[i-1] !== b[j-1]));
    previous = next;
  }
  return 1 - previous[b.length] / Math.max(a.length, b.length);
}

function resolveTime(hint: number, anchor: string | undefined, words: Word[], edge: "start" | "end", duration: number) {
  if (hint > duration + (anchor ? 8 : .05)) throw new Error(timestamp(hint) + " falls outside the source video.");
  hint = Math.min(duration, hint);
  if (!anchor) {
    const inside = words.find(word => word.start < hint && hint < word.end);
    if (inside) return inside[edge];
    const nearest = words.reduce<number>((best, word) => {
      return Math.abs(word[edge] - hint) < Math.abs(best - hint) ? word[edge] : best;
    }, Infinity);
    return Math.abs(nearest - hint) <= .13 ? nearest : hint;
  }
  const target = canonical(anchor);
  const hits: Array<{time:number; score:number}> = [];
  for (let index = 0; target && index < words.length; index++) {
    if (words[index].start > hint + 8) break;
    if (words[index].end < hint - 10) continue;
    let phrase = "";
    for (let tail = index; tail < Math.min(words.length, index + 12); tail++) {
      phrase += canonical(words[tail].text);
      const exact = edge === "start" ? words[index].start : words[tail].end;
      const match = similarity(phrase, target);
      if (Math.abs(exact - hint) <= 8 && match >= (target.length < 4 ? 1 : .7)) hits.push({time:exact,score:match - Math.abs(exact-hint)*.018});
      if (phrase.length > target.length * 1.5 + 3) break;
    }
  }
  const sorted = hits.sort((a,b)=>b.score-a.score).filter((hit,index,all)=>all.findIndex(other=>other.time===hit.time)===index);
  if (!sorted.length) throw new Error("Couldn’t find “" + anchor + "” near " + timestamp(hint) + ".");
  if (sorted.length > 1 && sorted[0].score - sorted[1].score <= .015 && Math.abs(sorted[0].time-sorted[1].time) > .3) {
    throw new Error("“" + anchor + "” has close matches at " + timestamp(sorted[0].time) + " and " +
      timestamp(sorted[1].time) + ". Review an AI match or use a longer phrase.");
  }
  return sorted[0].time;
}

export function dialogue(clip: Clip, words: Word[]) {
  return words.filter(word => word.start < clip.end - .025 && word.end > clip.start + .025)
    .map(word => word.text).join(" ");
}

export function parseClipHints(instructions: string) {
  const source=instructions.trim().split(/\r?\n/).filter(line=>line.trim()).join(" + ");
  if(!source || instructions.length>4000)throw new Error("Enter clip ranges, one per line, for one variation.");
  const hints:Array<{start:number;end:number;startWords?:string;endWords?:string}>=[];
  let position=0;
  while(position<source.length && hints.length<12){
    RANGE.lastIndex=position;const match=RANGE.exec(source);
    if(!match)throw new Error("Use a range like 00:05 (here’s why) - 00:08, one clip per line.");
    position=RANGE.lastIndex;
    const start=fromTimestamp(match[1]),end=fromTimestamp(match[3]);
    if(start>=end)throw new Error("A range must end after it starts.");
    hints.push({start,end,startWords:match[2],endWords:match[4]});
    if(position===source.length)break;
    SEPARATOR.lastIndex=position;
    if(!SEPARATOR.exec(source))throw new Error("Separate clips with a new line, + or a comma.");
    position=SEPARATOR.lastIndex;
  }
  if(position<source.length)throw new Error("Use at most twelve clips in one variation.");
  return hints;
}

export function resolveCuts(instructions: string, words: Word[], duration: number): Cut[] {
  const warnings=new Set<string>(),clips:Clip[]=[];
  for(const hint of parseClipHints(instructions)){
    const start=resolveTime(hint.start,hint.startWords,words,"start",duration);
    const end=resolveTime(hint.end,hint.endWords,words,"end",duration);
    if(end-start<.35)throw new Error("A resolved clip is shorter than 0.35 seconds. Review its timestamps and words.");
    if(CONTEXT_WORDS.test(dialogue({start,end},words)))warnings.add("An opening phrase may need the preceding line for context.");
    if(clips.some(clip=>clip.start<end-.02&&clip.end>start+.02))warnings.add("Overlapping ranges can repeat dialogue.");
    clips.push({start,end});
  }
  if(clips.reduce((sum,clip)=>sum+clip.end-clip.start,0)>MAX_HOOK_SECONDS)throw new Error("Keep the assembled variation under three minutes.");
  warnings.add("Matched using approximate timestamps and dialogue. Review the resolved clips before creating the variation.");
  return [{title:"Custom variation",clips,note:[...warnings].join(" ")}];
}
