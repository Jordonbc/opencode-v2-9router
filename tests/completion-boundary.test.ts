import assert from "node:assert/strict";
import test from "node:test";
import { createCompletionBoundary } from "../src/omniroute/completion-boundary.js";

const frame = (choices: unknown[], extra = {}) => `data: ${JSON.stringify({ choices, ...extra })}\n\n`;
const choice = (delta: unknown, finish_reason: unknown = null, index = 0) => ({ index, delta, finish_reason });
const run = (input: string, width = input.length) => {
  const boundary = createCompletionBoundary();
  let out = "";
  for (let i = 0; i < input.length; i += width) out += boundary.transform(input.slice(i, i + width));
  return out + boundary.flush();
};

test("terminal choice rejects late content and refusal, retaining usage and DONE", () => {
  const before = frame([choice({ content: "Hello go-plus" })]) + frame([choice({}, "stop")]);
  const usage = frame([], { usage: { prompt_tokens: 10, opencode: { billing_source: "go-plus" } } });
  const late = frame([choice({ content: "go-plus", refusal: "go-plus", reasoning_content: "kept" })]);
  const expected = before + usage + frame([choice({ reasoning_content: "kept" })]) + "data: [DONE]\n\n";
  const input = before + usage + late + "data: [DONE]\n\n";
  for (const width of [1, 2, 7, input.length]) assert.equal(run(input, width), expected);
});

test("accepts genuine text and refusal before finish and text on the finish event", () => {
  const input = frame([choice({ content: "go-plus", refusal: "a genuine refusal" })]) + frame([choice({ content: " go-plus" }, "stop")]);
  assert.equal(run(input), input);
});

test("tracks choices separately and preserves non-text fields and token counts", () => {
  const before = frame([choice({}, "tool_calls", 0)]);
  const late = frame([choice({ content: "late", tool_calls: [{ index: 0 }] }, null, 0), choice({ content: "go-plus" }, null, 1)], { usage: { completion_tokens: 5 } });
  const expected = before + frame([choice({ tool_calls: [{ index: 0 }] }, null, 0), choice({ content: "go-plus" }, null, 1)], { usage: { completion_tokens: 5 } });
  assert.equal(run(before + late), expected);
});

test("preserves empty deltas, invalid JSON, malformed shapes, comments, and CRLF", () => {
  const input = ': comment\r\ndata: nope\r\n\r\ndata: null\n\ndata: {}\n\n' + frame([null, 1, { index: "0" }, choice({}, ""), choice({}, 1)]) + frame([choice({}, "stop")]) + frame([choice(null), choice([], null), choice({ content: "", refusal: 42 })]);
  assert.equal(run(input, 1), input);
  assert.equal(run(input.replaceAll('\n\n', '\r\r'), 2), input.replaceAll('\n\n', '\r\r'));
});

test("flush handles unterminated frames and does not leak state to another response", () => {
  const input = frame([choice({}, "stop")]) + frame([choice({ content: "late" })]).trimEnd();
  assert.equal(run(input), frame([choice({}, "stop")]) + frame([choice({})]).trimEnd());
  const boundary = createCompletionBoundary();
  assert.equal(boundary.flush(), "");
  const fresh = frame([choice({ content: "go-plus" })]);
  assert.equal(run(fresh), fresh);
});

test("filters the exact usage_evidence corruption sequence", () => {
  const content = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hello." } }] })}\n\n`;
  const finish = `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`;
  const usage = `data: ${JSON.stringify({
    choices: [],
    usage: {
      prompt_tokens: 359,
      completion_tokens: 38,
      total_tokens: 397,
      usage_evidence: {
        input: { source: "" },
        output: { source: "" },
        cacheRead: { source: "" },
        cacheCreation: { source: "" },
      },
    },
  })}\n\n`;
  const late = `data: ${JSON.stringify({
    choices: [{ index: 0, delta: { content: "reportedreportedreportedunknown" } }],
  })}\n\n`;
  const expectedLate = `data: ${JSON.stringify({ choices: [{ index: 0, delta: {} }] })}\n\n`;
  const input = content + finish + usage + late + "data: [DONE]\n\n";
  const expected = content + finish + usage + expectedLate + "data: [DONE]\n\n";
  for (const width of [1, 13, input.length]) assert.equal(run(input, width), expected);
});

test("tracks non-null finish reasons per choice and accepts interleaved indexes", () => {
  const before = frame([choice({ content: "a0" }, null, 0), choice({ content: "b0" }, null, 1)]);
  const bFinish = frame([choice({ content: "b-final" }, "stop", 1)]);
  const interleaved = frame([
    choice({ content: "a1" }, null, 0),
    choice({ content: "b-late" }, null, 1),
  ]);
  const aFinish = frame([choice({ content: "a-final" }, "tool_calls", 0)]);
  const late = frame([
    choice({ content: "a-late" }, null, 0),
    choice({ content: "b-late2" }, null, 1),
  ]);
  const expected =
    before +
    bFinish +
    frame([choice({ content: "a1" }, null, 0), choice({}, null, 1)]) +
    aFinish +
    frame([choice({}, null, 0), choice({}, null, 1)]);
  assert.equal(run(before + bFinish + interleaved + aFinish + late), expected);
});

test("handles different valid finish reasons and preserves finish-event content", () => {
  for (const reason of ["stop", "length", "tool_calls", "content_filter", "function_call"]) {
    const finish = frame([choice({ content: `finish-${reason}` }, reason)]);
    const late = frame([
      choice({
        content: "late",
        reasoning_content: "kept",
        tool_calls: [{ index: 0, id: "call-1" }],
      }),
    ]);
    const expected =
      finish +
      frame([choice({ reasoning_content: "kept", tool_calls: [{ index: 0, id: "call-1" }] })]);
    assert.equal(run(finish + late), expected, reason);
  }
});

test("treats non-null finish reasons as terminal and missing ones as open", () => {
  for (const reason of ["", 0]) {
    const input = frame([choice({}, reason)]) + frame([choice({ content: "late" })]);
    assert.equal(run(input), frame([choice({}, reason)]) + frame([choice({})]));
  }
  const open = 'data: {"choices":[{"index":0,"delta":{}}]}\n\n';
  const content = frame([choice({ content: "kept" })]);
  assert.equal(run(open + content), open + content);
});

test("discards repeated late content while preserving metadata, usage and keepalives", () => {
  const finish = frame([choice({ content: "final" }, "length")]);
  const lateOne = frame([choice({ content: "extra", metadata: { kept: true } })], {
    id: "evt-1",
    usage: { total_tokens: 9, usage_evidence: { input: { source: "" } } },
  });
  const lateTwo = frame([
    choice({ content: "more", reasoning_content: "why", tool_calls: [{ id: "call" }] }),
  ]);
  const keepalive = ": keepalive\n\n";
  const expected =
    finish +
    frame([choice({ metadata: { kept: true } })], {
      id: "evt-1",
      usage: { total_tokens: 9, usage_evidence: { input: { source: "" } } },
    }) +
    keepalive +
    frame([choice({ reasoning_content: "why", tool_calls: [{ id: "call" }] })]) +
    "data: [DONE]\n\n";
  assert.equal(
    run(finish + lateOne + keepalive + lateTwo + "data: [DONE]\n\n"),
    expected,
  );
});
