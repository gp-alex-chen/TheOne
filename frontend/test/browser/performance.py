"""Opt-in Chrome measurements. Assert behavior, report timings without machine-specific limits."""

import json
from contextlib import contextmanager

from playwright.sync_api import sync_playwright

from workspace import HERE, URL, serve


def report(scenario, **metrics):
    print(json.dumps(dict(scenario=scenario, **metrics)), flush=True)


@contextmanager
def workspace(browser, count, projects):
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    errors = []
    try:
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.set_default_timeout(60000)
        page.route("**/*", serve)
        page.add_init_script((HERE / "wails.js").read_text(encoding="utf-8") + """
          const dirs = Array.from({length: %d}, (_, i) => dir + '-' + i);
          window.rows = Array.from({length: %d}, (_, i) => ({
            id: 's' + (i + 1), dir: dirs[i %% dirs.length], provider: 'claude',
            name: i === 0 ? 'needle' : 'session ' + i,
          }));
          methods.ListProjects = () => dirs;
          methods.LoadPreferences = () => ({'terminal-layout-mode': 'grid-2x2'});
          window.frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
        """ % (projects, count))
        page.goto(URL)
        page.wait_for_function("n => document.querySelectorAll('.session-item').length === n", arg=count)
        yield page
        if errors:
            raise AssertionError(errors)
    finally:
        page.context.close()


def snapshot(client):
    client.send("HeapProfiler.collectGarbage")
    stats = client.send("Memory.getDOMCounters")
    stats["heapMiB"] = round(client.send("Runtime.getHeapUsage")["usedSize"] / 2**20, 2)
    obj = client.send("Runtime.evaluate", {"expression": "window"})["result"]["objectId"]
    try:
        listeners = client.send("DOMDebugger.getEventListeners", {"objectId": obj})["listeners"]
        stats["resize"] = sum(item["type"] == "resize" for item in listeners)
    finally:
        client.send("Runtime.releaseObject", {"objectId": obj})
    return stats


def history(browser, count, projects):
    with workspace(browser, count, projects) as page:
        elapsed = page.evaluate("async () => { await frame(); await frame(); return performance.now(); }")
        client = page.context.new_cdp_session(page)
        report("history", sessions=count, projects=projects, readyMs=round(elapsed), **snapshot(client))
        for query, expected in [("needle", 1), ("", count)]:
            result = page.evaluate("""async query => {
              const input = document.querySelector('#session-search');
              const start = performance.now();
              input.value = query;
              input.dispatchEvent(new Event('input', {bubbles: true}));
              const handler = performance.now() - start;
              await frame();
              await frame();
              return {handlerMs: handler, twoFramesMs: performance.now() - start,
                      matches: document.querySelectorAll('.session-item').length};
            }""", query)
            if result["matches"] != expected:
                raise AssertionError(result)
            report("search" if query else "clear", sessions=count, **result)


def expand_project(page):
    # Playwright retains the last locator-click target in _markedElements.
    # An in-page click lets the old project subtree be collected after redraw.
    page.evaluate("document.querySelector('.group-head[aria-expanded=false]')?.click()")


def toggle(page, opening):
    page.evaluate("""async opening => {
      for (const {id} of rows) {
        const row = document.querySelector('.session-item[data-id="' + id + '"]');
        (opening ? row : row.querySelector('.s-close')).click();
        await frame();
      }
    }""", opening)
    page.wait_for_function("n => document.querySelectorAll('.xterm').length === n", arg=4 if opening else 0)


def lifecycle(browser):
    with workspace(browser, 4, 1) as page:
        expand_project(page)
        client = page.context.new_cdp_session(page)
        baseline = snapshot(client)
        report("closed", terminals=0, **baseline)
        for total in range(4, 1001, 4):
            toggle(page, True)
            page.evaluate(r"""async () => {
              for (const {id} of rows) events['term:data'](id, btoa('synthetic data\r\n'.repeat(100)));
              await frame();
            }""")
            toggle(page, False)
            counts = page.evaluate("""() => {
              const result = ['StartSession', 'TermKill'].map(name => calls.filter(c => c[0] === name).length);
              calls.length = 0;
              return result;
            }""")
            if counts != [4, 4]:
                raise AssertionError((total, counts))
            if total in (100, 500, 1000):
                stats = snapshot(client)
                report("closed", terminals=total, **stats)
                if stats["resize"] != baseline["resize"]:
                    raise AssertionError("retained window resize listeners")
        page.evaluate("events['app:prepare-exit']('window', 'probe')")
        page.wait_for_function("() => calls.some(c => c[1] === 'app:exit-ready:probe')")
        if page.evaluate("Object.keys(events).length"):
            raise AssertionError("Wails subscriptions survived shutdown")


def usage_burst(page, n):
    # Keep one promise in flight for the entire synchronous event burst.
    result = page.evaluate("""async count => {
      const original = methods.GetUsageSummary;
      let release, reads = 0;
      const first = new Promise(resolve => { release = resolve; });
      methods.GetUsageSummary = (id, dir) => {
        if (id === 's1' && ++reads === 1) return first;
        return original(id, dir);
      };
      const change = [{provider: 'claude', sessionId: 's1', runtimeToken: 's1'}];
      const start = performance.now();
      const pending = [];
      for (let i = 0; i < count; i++) pending.push(events['usage:changed'](change));
      const leading = reads;
      release({});
      await Promise.all(pending);
      methods.GetUsageSummary = original;
      return {leading, reads, ms: performance.now() - start};
    }""", n)
    report("usage", events=n, **result)
    if (result["leading"], result["reads"]) != (1, 2):
        raise AssertionError(result)


def output(page, rate):
    # Drive pane 1 for one second. Send a real key to pane 4 during output.
    # The stub echoes it on term:data, so this includes xterm and the DOM,
    # but excludes native IPC, PTY and model latency.
    page.evaluate(r"""rate => {
      const marker = 'END_' + rate;
      const echo = 'ECHO_' + rate;
      const data = (id, text) => events['term:data'](id, btoa(text));
      const visible = text => [...document.querySelectorAll('.xterm-rows')]
        .some(node => node.textContent.includes(text));
      let keyTime, writeTime;
      document.addEventListener('keydown', () => { keyTime = performance.now(); }, {once: true, capture: true});
      methods.TermWrite = (token, b64) => {
        if (token === 's4' && atob(b64) === 'k') {
          writeTime = performance.now();
          data(token, '\r\n' + echo);
        }
      };
      window.sending = false;
      window.outputDone = (async () => {
        const block = ('x'.repeat(62) + '\r\n').repeat(1024);
        const frames = [];
        const start = performance.now();
        let prev = start, sent = 0, end, echoTime;
        while (true) {
          await frame();
          const now = performance.now();
          if (now - start > 30000) throw Error('missing terminal output or key echo');
          frames.push(now - prev);
          prev = now;
          const target = Math.min(rate, Math.floor((now - start) * rate / 1000));
          while (sent < target) {
            const packet = block.slice(0, target - sent);
            data('s1', packet);
            sent += packet.length;
          }
          window.sending = sent >= rate * .4;
          if (sent === rate && !end) {
            data('s1', '\r\n' + marker);
            end = performance.now();
          }
          if (writeTime && !echoTime && visible(echo)) echoTime = performance.now();
          if (end && echoTime && visible(marker)) break;
        }
        frames.sort((a, b) => a - b);
        return {bytes: sent, sendMs: end - start, drainMs: performance.now() - end,
                p95FrameMs: frames[Math.ceil(frames.length * .95) - 1],
                keyToWriteMs: writeTime - keyTime, keyToDomMs: echoTime - keyTime};
      })();
    }""", rate)
    page.wait_for_function("window.sending")
    page.keyboard.press("k")
    result = page.evaluate("window.outputDone")
    if result["bytes"] != rate or result["keyToDomMs"] is None:
        raise AssertionError(result)
    report("output", **{k: round(v, 2) for k, v in result.items()})


def idle(page, panes, seconds):
    readings = page.evaluate("""async seconds => {
      calls.length = 0;
      const start = performance.now();
      await new Promise(resolve => setTimeout(resolve, seconds * 1000));
      const counts = {};
      for (const [name] of calls) counts[name] = (counts[name] || 0) + 1;
      return {elapsedMs: Math.round(performance.now() - start), counts};
    }""", seconds)
    report("idle", panes=panes, **readings)
    if not panes and readings["counts"].get("GetUsageSummary"):
        raise AssertionError("usage polling continued after closing all panes")


def traffic(browser):
    with workspace(browser, 4, 1) as page:
        expand_project(page)
        toggle(page, True)
        idle(page, 4, 60)
        for n in (100, 1000, 10000):
            usage_burst(page, n)
        for rate in (100 * 1024, 2**20, 10 * 2**20):
            output(page, rate)
        toggle(page, False)
        idle(page, 0, 10)


if __name__ == "__main__":
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(channel="chrome", headless=True)
        for n, dirs in [(100, 10), (1000, 50), (10000, 200)]:
            history(chrome, n, dirs)
        traffic(chrome)
        lifecycle(chrome)
        chrome.close()
