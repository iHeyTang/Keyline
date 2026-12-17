import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPollElementPickerScript,
  buildStartElementPickerScript,
  buildStopElementPickerScript,
} from "./browser/page-scripts.ts";
import { EmbeddedWebViewDriver } from "./browser/webview-driver.ts";

test("Browser element picker scripts compile as valid JavaScript and EmbeddedWebViewDriver wraps start/poll/stop cleanly", async () => {
  const startJs = buildStartElementPickerScript();
  const pollJs = buildPollElementPickerScript();
  const stopJs = buildStopElementPickerScript();

  // Verify syntactic validity without DOM
  assert.doesNotThrow(() => new Function(startJs));
  assert.doesNotThrow(() => new Function(pollJs));
  assert.doesNotThrow(() => new Function(stopJs));

  const calls = [];
  const driver = new EmbeddedWebViewDriver(async (method, args) => {
    calls.push({ method, args });
    if (method === "browser_tab_eval" && String(args.script).includes("__keylineElementPickerResult")) {
      if (String(args.script).includes("window.addEventListener")) {
        return { result: JSON.stringify({ ok: true }) };
      }
      if (String(args.script).includes("cleanup(false)")) {
        return { result: JSON.stringify({ ok: true }) };
      }
      return {
        result: JSON.stringify({
          active: false,
          picked: {
            url: "http://localhost:5173/",
            pageTitle: "Demo",
            cssSelector: "button.cta",
            tagName: "button",
            textPreview: "提交",
            outerHtmlSnippet: "<button class=\"cta\">提交</button>",
            computedStyles: { borderRadius: "6px" },
            rect: { x: 10, y: 20, width: 100, height: 36 },
          },
        }),
      };
    }
    return { result: "{}" };
  });

  const started = await driver.startElementPicker("tab-1");
  assert.equal(started.ok, true);

  const polled = await driver.pollElementPicker("tab-1");
  assert.equal(polled.active, false);
  assert.equal(polled.picked?.cssSelector, "button.cta");
  assert.equal(polled.picked?.rect.width, 100);

  const stopped = await driver.stopElementPicker("tab-1");
  assert.equal(stopped.ok, true);
  assert.equal(calls.length, 3);
});
