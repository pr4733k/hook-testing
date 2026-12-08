import {
  ALL_FORMATS, AudioBufferSink, AudioBufferSource, BlobSource, BufferTarget, CanvasSink, CanvasSource,
  Conversion, Input, Mp4OutputFormat, Output, WavOutputFormat,
} from "mediabunny";
import { MAX_HOOK_AUDIO, MAX_HOOK_SECONDS, MAX_HOOK_VIDEO, type Clip } from "./hook-cutter";

const FPS = 30;

function openMedia(file: Blob) {
  return new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
}

function evenSize(width: number, height: number, maximum: number) {
  const scale = Math.min(1, maximum / Math.max(width, height));
  const even = (size: number) => Math.max(2, Math.round(size * scale / 2) * 2);
  return { width: even(width), height: even(height) };
}

async function getTracks(input: Input) {
  const [video, audio, duration] = await Promise.all([
    input.getPrimaryVideoTrack(), input.getPrimaryAudioTrack(), input.computeDuration(),
  ]);
  if (!video || !audio || !(duration >= .5 && duration <= MAX_HOOK_SECONDS)) {
    throw new Error("Choose a video with dialogue, between half a second and three minutes long.");
  }
  return {video, audio, duration};
}

export async function prepareAnalysis(file: File) {
  if (file.size > 250 * 1024 * 1024) throw new Error("Choose a video under 250 MB.");
  const input = openMedia(file);
  try {
    const { duration, video } = await getTracks(input);
    const videoTarget = new BufferTarget();
    const audioTarget = new BufferTarget();
    const wav = new Output({format: new WavOutputFormat(), target: audioTarget});
    const wavConversion = await Conversion.init({
      input, output: wav, video: { discard: true }, tags: {},
      audio: (_track, n) => n === 1
        ? { codec: "pcm-s16", sampleRate: 16000, numberOfChannels: 1 }
        : { discard: true },
    });
    if (!wavConversion.isValid) throw new Error("The browser could not decode the source audio.");
    await wavConversion.execute();

    const proxy = new Output({format: new Mp4OutputFormat(), target: videoTarget});
    const size = evenSize(video.displayWidth, video.displayHeight, 960);
    const bitrate = Math.min(1_800_000, Math.max(170_000, (MAX_HOOK_VIDEO - 300_000) * 8 / duration - 100_000));
    const videoConversion = await Conversion.init({
      input, output: proxy, tags: {},
      video: (_track, n) => n === 1
        ? {...size, fit: "contain", frameRate: 12, codec: "avc", bitrate: Math.floor(bitrate), forceTranscode: true}
        : {discard: true},
      audio: (_track, n) => n === 1 ? { codec: "aac", bitrate: 64_000, numberOfChannels: 1 } : {discard: true},
    });
    if (!videoConversion.isValid) throw new Error("The browser could not prepare the video. Try an AVC/AAC MP4 in Chrome or Edge.");
    await videoConversion.execute();
    if (!videoTarget.buffer || !audioTarget.buffer || videoTarget.buffer.byteLength > MAX_HOOK_VIDEO ||
      audioTarget.buffer.byteLength > MAX_HOOK_AUDIO) throw new Error("The analysis copy is too large. Use a shorter source.");
    return {
      duration,
      video: new Blob([videoTarget.buffer], {type: "video/mp4"}),
      audio: new Blob([audioTarget.buffer], {type: "audio/wav"}),
    };
  } finally {
    input.dispose();
  }
}

export async function renderClips(file: File, clips: Clip[]) {
  const input = openMedia(file);
  const target = new BufferTarget();
  const output = new Output({format: new Mp4OutputFormat({fastStart: "in-memory"}), target});
  try {
    const { video, audio, duration } = await getTracks(input);
    if (!clips.length || clips.some(clip => !Number.isFinite(clip.start) || !Number.isFinite(clip.end) ||
      clip.start < 0 || clip.end > duration + .05 || clip.end - clip.start < .18)) {
      throw new Error("One or more clips fall outside the source video.");
    }
    const size = evenSize(video.displayWidth, video.displayHeight, 1920);
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d", {alpha:false});
    if (!context) throw new Error("The browser could not create a video canvas.");
    const videoSource = new CanvasSource(canvas, { codec: "avc", bitrate: 7_000_000 });
    const audioSource = new AudioBufferSource({codec: "aac", bitrate: 128_000});
    output.addVideoTrack(videoSource, { frameRate: FPS });
    output.addAudioTrack(audioSource);
    await output.start();

    async function writeVideo() {
      const sink = new CanvasSink(video, {...size, fit: "contain", poolSize: 3});
      let frameOffset = 0;
      for (const clip of clips) {
        const total = Math.ceil((clip.end - clip.start) * FPS - 1e-8);
        const timestamps = Array.from({length: total}, (_, i) => Math.min(duration - .0001, clip.start + i / FPS));
        let frame = 0;
        for await (const wrapped of sink.canvasesAtTimestamps(timestamps)) {
          if (wrapped) context!.drawImage(wrapped.canvas, 0, 0, size.width, size.height);
          else { context!.fillStyle = "#000"; context!.fillRect(0, 0, size.width, size.height); }
          await videoSource.add((frameOffset + frame) / FPS, 1 / FPS, frame === 0 ? {keyFrame:true} : undefined);
          frame++;
        }
        frameOffset += total;
      }
      videoSource.close();
    }

    async function writeAudio() {
      const sink = new AudioBufferSink(audio);
      const rate = audio.sampleRate, channels = audio.numberOfChannels;
      for (const clip of clips) {
        const frames = Math.ceil((clip.end - clip.start) * FPS - 1e-8);
        const length = Math.round(frames * rate / FPS);
        const segment = new AudioBuffer({ length, sampleRate:rate, numberOfChannels:channels });
        for await (const {buffer, timestamp} of sink.buffers(Math.max(0, clip.start - .5), clip.end)) {
          const destination = Math.round((timestamp - clip.start) * rate);
          const from = Math.max(0, -destination), at = Math.max(0, destination);
          const count = Math.min(buffer.length - from, length - at, Math.round((clip.end - clip.start) * rate) - at);
          if (count <= 0) continue;
          for (let channel = 0; channel < channels; channel++) {
            segment.copyToChannel(buffer.getChannelData(channel).subarray(from, from + count), channel, at);
          }
        }
        // A short fade at each edge prevents clicks without obscuring the words.
        const fade = Math.min(Math.floor(rate * .006), length / 2);
        for (let channel = 0; channel < channels; channel++) {
          const data = segment.getChannelData(channel);
          for (let i = 0; i < fade; i++) {
            data[i] *= i / fade;
            data[length - 1 - i] *= i / fade;
          }
        }
        await audioSource.add(segment);
      }
      audioSource.close();
    }

    await Promise.all([writeVideo(), writeAudio()]);
    await output.finalize();
    if (!target.buffer) throw new Error("The browser did not finish the MP4.");
    return new Blob([target.buffer], { type: "video/mp4" });
  } catch (error) {
    if (output.state !== "finalized") await output.cancel().catch(() => {});
    throw error;
  } finally {
    input.dispose();
  }
}
