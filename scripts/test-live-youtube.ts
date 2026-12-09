import assert from "node:assert/strict";
import { parseTimedText, YouTubeClient, type HttpClient } from "../src/youtube";

const http: HttpClient = async (req) => {
  const res = await fetch(req.url, { method: req.method ?? "GET", headers: req.headers, body: req.body });
  return { status: res.status, text: await res.text() };
};

async function main(): Promise<void> {
const id = process.argv[2] ?? "dQw4w9WgXcQ";
const yt = new YouTubeClient(http, "en");
const { info, transcript } = await yt.getVideo(id);
assert.ok(info.title.length > 0, "missing title");
assert.ok(info.channel.length > 0, "missing channel");
assert.equal(info.id, id);
console.log(`video  ${info.title} — ${info.channel} (${info.durationSeconds}s, ${transcript?.segments.length ?? 0} captions)`);
if (transcript) {
  assert.ok(transcript.segments.length > 3);
  assert.ok(transcript.segments[0].text.length > 0);
  console.log(`caption sample: ${transcript.segments.slice(0, 2).map((s) => s.text).join(" / ")}`);
}

const results = await yt.search("rust ownership", 5);
assert.ok(results.length >= 3, `expected search hits, got ${results.length}`);
for (const r of results) assert.match(r.id, /^[A-Za-z0-9_-]{11}$/);
console.log(`search ${results.length} hits, first: ${results[0].title}`);

const sample = parseTimedText(`<p t="1000" d="500">ok</p>`);
assert.equal(sample[0].text, "ok");
console.log("live youtube checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
