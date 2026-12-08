# Hook Testing

Turn one short talking video into complete variations using its existing footage and dialogue. Suggest a new opening, reorder supporting sections, preview the result, and download an MP4 with audio. No video generation or hosting required.

## Run locally

You'll need Node.js 22.13+ (Node 24 recommended), a recent desktop Chrome or Edge with H.264/AAC WebCodecs support, and an [OpenRouter API key](https://openrouter.ai/keys) with credit or an available provider budget.

```sh
git clone https://github.com/pr4733k/hook-testing.git
cd hook-testing
npm ci
# macOS / Linux
cp .env.example .env.local
# Windows PowerShell: Copy-Item .env.example .env.local
```

Open `.env.local` in a text editor and set `OPENROUTER_API_KEY` to **your** key. Leave `.env.local` out of Git. Then run:

```sh
npm run dev
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). No cloud database, account in the app, or hosted service is needed. For a production build on your own computer, use `npm run build` followed by `npm start`. Keep it bound to loopback; this single-user tool has no multi-user login or quota system.

## Make a variation

1. Select a video with spoken audio, up to 3 minutes and 250 MB. An H.264/AAC MP4 is recommended.
2. Click **Suggest variations**. Pick the complete edits you want to preview and export. The model decides how many are worth suggesting; review the cut sequence before using it.
3. For a custom edit, enter one range per line. Put the clips in the order they should play. Optional words in parentheses help find the intended boundaries.

```text
00:18 (here's what changed) - 00:23
00:06 - 00:14
00:25 - 00:29
```

Review the matches, then create and download your variation.

## Data and costs

- Your key stays in the local server process. The browser never receives the key. No API key is committed or required to install, build, or run tests.
- When you request AI suggestions, the app sends extracted audio and a compressed video copy to **OpenRouter and its upstream providers**. Only use footage you have permission to send. Whisper provides word timings and Gemini 3.1 Pro proposes the edits. `OPENROUTER_VIDEO_MODEL` optionally changes the model; it must support video, text and the Responses API. Restart after configuration changes.
- The original file and generated previews are not saved by the app. They stay in the tab for up to 24 hours; closing or reloading ends the session. Downloaded MP4s stay on your machine until you delete them.
- Transcripts and suggested cuts are cached locally in `.hook-testing-cache/`, keyed by the file's SHA-256. Re-selecting the same file reuses compatible analysis without another paid request. Stop the app and delete that folder to clear the cache.
- Rendering, exporting and unambiguous timestamp matching run without a paid AI request. An ambiguous word match may send a timed transcript and your instructions to OpenRouter. Check [model pricing](https://openrouter.ai/google/gemini-3.1-pro-preview) before running analyses.

## Develop

```sh
npm test
npm run typecheck
npm run build
```

Tests stub the provider and do not spend credits. The app uses [Mediabunny](https://mediabunny.dev/) for browser-side encoding and decoding.
