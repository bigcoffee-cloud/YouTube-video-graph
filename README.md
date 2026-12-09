# YouTube Video Graph

An Obsidian plugin that turns a YouTube link into a note, then into a graph of related videos.

Paste a video URL. The plugin reads the public watch page (no YouTube API key), sends the transcript to the AI provider you choose, and writes:

- a note with the summary, key points, keywords and a linked thumbnail
- a stub note for every related video, linked back to the video that found it
- a keyword note that ties together every video sharing that keyword
- a canvas laid out as a map: the video in the center, keywords around it, related videos beyond those

Open **Video graph** to see the same thing as an interactive map. Thumbnails are the nodes. Click a discovered video and choose **Expand graph** to summarize it and grow the map from there.

## Install

Requires Obsidian 1.5 or newer.

1. Copy `manifest.json`, `main.js` and `styles.css` into `<vault>/.obsidian/plugins/youtube-video-graph/`.
2. Reload Obsidian and enable **YouTube Video Graph** in Settings → Community plugins.
3. Open Settings → YouTube Video Graph and pick a provider. OpenAI, Anthropic and Gemini need an API key. Ollama and any OpenAI-compatible endpoint (OpenRouter, Groq, LM Studio) work too; set the base URL and model if the defaults are wrong.

To build `main.js` yourself: `npm install` then `npm run build`.

## Use it

- Command palette: **YouTube Video Graph: Analyze YouTube video…**
- Ribbon icon (the YouTube mark), or **Open video graph**
- Select a YouTube link in a note and use the right-click item **Summarize & map related videos**
- On a discovered video note, run **Analyze current video note (expand graph)**

Notes land in `YouTube Graph/` (change the folder in settings):

```
YouTube Graph/
  Videos/     one note per video
  Keywords/   one note per keyword, which is what connects videos in the graph
  Graphs/     one .canvas per analyzed video
```

Re-analyzing a video replaces the generated section of its note (between the `yt-graph` markers) and leaves anything you wrote outside that section alone.

In the graph view: drag the background to pan, scroll to zoom, drag a node to pin it, double-click to open the note. Analyzed videos have a solid ring and a play badge. Discovered videos are dashed until you expand them. Keyword nodes are pills; turn them off with the **Keywords** checkbox to see only video-to-video links.

## How videos are fetched

YouTube Data API is not used. Video details and captions come from the same InnerTube endpoint the YouTube Android app calls, and related videos come from the public search results page. Videos without captions are summarized from the title, description and tags, and the note says so.

## Develop

```bash
npm install
npm test          # parsers, prompt and canvas layout
npm run test:live # one real YouTube video and one search
npm run dev       # rebuild main.js on change
npm run build
```
