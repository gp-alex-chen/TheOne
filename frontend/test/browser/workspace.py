"""Chrome smoke tests for the built workspace with isolated Wails responses."""

import unittest
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

HERE = Path(__file__).resolve().parent
DIST = HERE.parents[1] / "dist"
URL = "http://workspace.invalid/index.html"
FIRST = '.session-item[data-id="s1"]'
SECOND = '.session-item[data-id^="codex:"]'


def serve(route):
    url = urlsplit(route.request.url)
    if url.hostname == "workspace.invalid" and url.path in ("/index.html", "/main.css", "/main.js"):
        route.fulfill(path=DIST / url.path[1:])
    else:
        route.abort()


class Workspace(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pw = sync_playwright().start()
        cls.addClassCleanup(pw.stop)
        cls.browser = pw.chromium.launch(channel="chrome", headless=True)
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.page = self.browser.new_page(viewport={"width": 1280, "height": 800})
        self.addCleanup(self.page.context.close)
        self.page.set_default_timeout(5000)
        self.errors = []
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        self.page.route("**/*", serve)
        self.page.add_init_script(path=HERE / "wails.js")
        self.loc = self.page.locator
        self.press = self.page.keyboard.press

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def start(self, row=FIRST):
        self.page.goto(URL)
        expect(self.loc(".group-head")).to_be_visible()
        if not self.loc(row).is_visible():
            self.loc(".group-head").click()
        self.loc(row).click()
        expect(self.loc(".xterm").first).to_be_visible()

    def calls(self, name):
        return self.page.evaluate("name => calls.filter(c => c[0] === name).map(c => c.slice(1))", name)

    def test_terminal_close_releases_resize_and_dpi_listeners(self):
        self.page.goto(URL)
        expect(self.loc(".group-head")).to_be_visible()
        if not self.loc(FIRST).is_visible():
            self.loc(".group-head").click()
        # Count browser registrations, without retaining callbacks or terminal nodes.
        self.page.evaluate("""() => {
          window.listenerBalance = {resize: 0, media: 0};
          for (const [target, type, key] of [[window, 'resize', 'resize'],
                                              [MediaQueryList.prototype, 'change', 'media']]) {
            for (const [name, delta] of [['addEventListener', 1], ['removeEventListener', -1],
                                        ['addListener', 1], ['removeListener', -1]]) {
              if (!target[name]) continue;
              const fn = target[name];
              target[name] = function(...args) {
                const result = fn.apply(this, args);
                if (!name.includes('Event') || args[0] === type) listenerBalance[key] += delta;
                return result;
              };
            }
          }
        }""")
        for _ in range(3):
            self.loc(FIRST).click()
            expect(self.loc(".xterm")).to_be_visible()
            active = self.page.evaluate("listenerBalance")
            self.assertGreater(active["resize"], 0)
            self.assertGreater(active["media"], 0)
            self.loc(FIRST).hover()
            self.loc(FIRST).locator(".s-close").click()
            expect(self.loc(".xterm")).to_have_count(0)
        self.assertEqual(len(self.calls("StartSession")), 3)
        self.assertEqual(len(self.calls("TermKill")), 3)
        self.assertEqual(self.page.evaluate("listenerBalance"), {"resize": 0, "media": 0})

    def test_folded_history_search_and_live_row(self):
        self.page.goto(URL)
        head = self.loc(".group-head")
        rows = self.loc(".session-item")
        counter = self.loc(".group-count")
        expect(counter).to_have_text("0/2")
        expect(rows).to_have_count(0)
        head.press("Enter")
        expect(rows).to_have_count(2)
        expect(head).to_be_focused()
        # An old transition finishing must never prune a reopened group.
        settled = """() => !document.querySelector('.group').getAnimations({subtree: true})
          .some(a => a.transitionProperty === 'max-height')"""
        self.page.wait_for_function(settled)
        head.evaluate("head => { head.click(); head.click(); }")
        self.page.wait_for_function(settled)
        expect(rows).to_have_count(2)
        self.loc(FIRST).click()
        expect(self.loc(".xterm")).to_be_visible()
        head.click()
        expect(rows).to_have_count(1)
        expect(self.loc(FIRST)).to_have_attribute("aria-current", "true")
        expect(counter).to_have_text("1/2")
        eye = self.loc("#btn-eye")
        eye.click()
        expect(rows).to_have_count(0)
        eye.click()
        expect(self.loc(FIRST)).to_be_visible()
        search = self.loc("#session-search")
        search.fill("no-such-session")
        expect(self.loc(".session-list-empty")).to_have_count(1)
        search.fill("Second")
        expect(self.loc(".session-list-empty")).to_have_count(0)
        expect(self.loc(SECOND)).to_be_visible()
        expect(counter).to_have_text("1/2")
        search.clear()
        expect(head).to_have_attribute("aria-expanded", "false")
        expect(rows).to_have_count(1)
        expect(self.loc(FIRST)).to_be_visible()
        self.assertEqual(len(self.calls("StartSession")), 1)

    def test_large_search_scrolling_focus_and_activation(self):
        self.page.goto(URL + "?large")
        expect(self.loc(".group-count")).to_have_text(["0/180", "0/80"])
        search = self.loc("#session-search")
        search.fill("result")
        root = self.loc("#session-list")
        rows = self.loc(".session-item")
        first = self.loc('.session-item[data-id="r10"]')
        first.focus()
        root.evaluate("root => { root.scrollTop = 428 }")
        expect(self.loc('.session-item[data-id="r27"]')).to_be_attached()
        expect(first).to_be_focused()
        self.press("Tab")
        expect(first.locator(".s-more")).to_be_focused()

        # Both scroll handlers must run: close the menu and update the rendered rows.
        self.loc('.session-item[data-id="r15"]').click(button="right")
        expect(self.loc("#ctx-menu")).to_be_visible()
        root.evaluate("root => { root.scrollTop = 0 }")
        expect(self.loc("#ctx-menu")).to_be_hidden()
        expect(self.loc('.session-item[data-id="r0"]')).to_be_in_viewport()

        # Visit the whole scroll range, including the boundary between projects.
        # Count cards intersecting the viewport, not just buffered cards.
        self.page.set_viewport_size({"width": 1120, "height": 940})
        seen = root.evaluate("""async root => {
          const ids = new Set();
          const height = root.scrollHeight;
          const step = root.clientHeight * .8;
          if (!step) throw Error('empty viewport');
          for (let y = 0; y <= height + step; y += step) {
            root.scrollTop = y;
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
            if (root.scrollHeight !== height) throw Error('scroll extent shifted');
            const bounds = root.getBoundingClientRect();
            const rows = root.querySelectorAll('.session-item');
            if (rows.length > 80) throw Error('mounted too many rows');
            for (const row of rows) {
              const box = row.getBoundingClientRect();
              if (box.top < bounds.bottom && box.bottom > bounds.top) ids.add(row.dataset.id);
            }
            if (root.scrollTop + root.clientHeight >= height - 1) break;
          }
          return [...ids];
        }""")
        self.assertEqual(seen, ["r" + str(i) for i in range(260)])
        last = self.loc('.session-item[data-id="r259"]')
        expect(last).to_be_in_viewport()
        last.click()
        expect(self.loc(".xterm")).to_be_visible()
        self.assertEqual(self.calls("StartSession")[0][0], "r259")
        search.fill("result 259")
        expect(rows).to_have_count(1)
        expect(last).to_have_attribute("aria-current", "true")
        search.fill("no-results")
        expect(self.loc(".session-list-empty")).to_be_visible()
        search.fill("result")
        expect(last).to_be_in_viewport()
        search.clear()
        expect(rows).to_have_count(1)
        expect(last).to_be_visible()
        expect(self.loc(".group-count")).to_have_text(["1/80", "0/180"])

    def test_keyboard_and_menu_focus(self):
        self.start()
        row = self.loc(FIRST)
        row.focus()
        self.press("Shift+F10")
        self.press("Enter")
        expect(self.loc("#review-requirement")).to_be_focused()
        self.press("Escape")
        expect(row).to_be_focused()
        layout = self.loc(".terminal-layout-button")
        layout.click()
        self.press("ArrowDown")
        expect(self.loc(".terminal-layout-option").first).to_be_focused()
        self.press("Escape")
        expect(layout).to_be_focused()
        row.click(button="right")
        close = self.loc("#btn-window-close")
        close.click()
        expect(self.loc("#ctx-menu")).to_be_hidden()
        self.assertEqual(self.calls("Quit"), [])
        close.click()
        self.assertEqual(self.calls("Quit"), [[]])

    def test_review_hover(self):
        self.page.goto(URL + "?review")
        child = self.loc(SECOND)
        if not child.is_visible():
            self.loc(".group-head").click()
        # Expansion moves the child away from the pointer until both rows settle.
        expect(self.loc(".review-connection")).to_have_attribute("data-visible", "true")
        self.loc(".session-item").evaluate_all("""rows => Promise.all(rows.flatMap(row =>
          row.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished)))""")
        circuit = self.loc(".review-connection-circuit")
        expect(circuit).to_have_css("opacity", "0")
        expect(circuit).to_have_css("transition-property", "opacity")
        expect(circuit).to_have_css("transition-duration", "0.15s")
        expect(circuit).to_have_css("transition-timing-function", "ease")
        child.hover()
        expect(circuit).to_have_css("opacity", "0.92")
        self.loc(FIRST).hover()
        expect(circuit).to_have_css("opacity", "0")

    def test_window_close_waits_for_theme_write_and_releases_listeners(self):
        self.start()
        self.page.evaluate("""() => {
            methods.SetPreference = (key) => key === 'ui-theme'
                ? new Promise(resolve => { window.finishTheme = resolve; }) : undefined;
        }""")
        self.loc("#btn-theme-toggle").click()
        self.page.wait_for_function("() => !!window.finishTheme")
        self.page.evaluate("() => { events['app:prepare-exit']('window', 'test-close') }")
        self.assertNotIn(["app:exit-ready:test-close"], self.calls("EventsEmit"))
        self.page.evaluate("() => finishTheme()")
        self.page.wait_for_function("() => calls.some(c => c[0] === 'EventsEmit' && c[1] === 'app:exit-ready:test-close')")
        self.assertEqual(self.page.evaluate("Object.keys(events)"), [])
        self.assertEqual(self.calls("TermKill"), [])

    def test_settings(self):
        self.start()
        self.page.set_viewport_size({"width": 800, "height": 560})
        button = self.loc("#btn-settings")
        button.click()
        tabs = self.loc("#settings-nav").get_by_role("tab")
        expect(tabs).to_have_count(5)
        for name in ("appearance", "terminal", "notifications", "skills", "update"):
            tab = self.loc("#settings-tab-" + name)
            tab.click()
            expect(tab).to_have_attribute("aria-selected", "true")
            expect(tab).to_have_attribute("aria-controls", "settings-panel-" + name)
            expect(self.loc("#settings-panel-" + name)).to_be_visible()
            expect(self.loc("#settings-dialog").get_by_role("tabpanel")).to_have_count(1)
        self.assertTrue(self.calls("GetNotificationConfig"))
        self.assertTrue(self.calls("GetReviewSkillState"))
        self.press("Escape")
        expect(button).to_be_focused()
        self.page.keyboard.down("Control")
        self.page.keyboard.down(",")
        self.page.keyboard.down(",")
        self.page.keyboard.up(",")
        self.page.keyboard.up("Control")
        expect(self.loc("#settings-menu")).to_be_visible()
        self.press("Escape")
        expect(self.loc("#settings-menu")).to_be_hidden()

    def test_archive_cancel_confirm_restore(self):
        self.start()
        row = self.loc(FIRST)
        for confirm in (False, True):
            row.click(button="right")
            self.page.once("dialog", lambda dialog: dialog.accept() if confirm else dialog.dismiss())
            self.loc("#ctx-menu").get_by_text("归档", exact=False).click()
            if not confirm:
                self.assertEqual(self.calls("DeleteSession"), [])
                self.assertEqual(self.calls("TermKill"), [])
                expect(row).to_be_visible()
        expect(row).to_have_count(0)
        self.assertEqual(self.calls("DeleteSession"), [["s1"]])
        self.assertEqual(self.calls("TermKill"), [["s1"]])
        self.loc("#btn-hidden").click()
        expect(self.loc("#archive-search")).to_be_focused()
        self.loc("#archive-dialog").get_by_role("button", name="恢复", exact=True).click()
        expect(row).to_have_count(1)
        self.assertEqual(self.calls("UnhideSession"), [["s1"]])
        self.press("Escape")
        expect(self.loc("#btn-hidden")).to_be_focused()

    def test_open_during_archive_keeps_new_terminal(self):
        self.start()
        self.page.evaluate("""() => {
          const archive = methods.DeleteSession;
          methods.DeleteSession = id => new Promise(resolve => {
            window.finishArchive = () => resolve(archive(id));
          });
        }""")
        row = self.loc(SECOND)
        row.click(button="right")
        self.page.once("dialog", lambda dialog: dialog.accept())
        self.loc("#ctx-menu").get_by_text("归档", exact=False).click()
        row.click()
        expect(self.loc("#btn-opened-only")).to_contain_text("2")
        self.page.evaluate("finishArchive()")
        expect(self.loc("#status-message")).to_contain_text("已归档")
        self.assertEqual(self.calls("TermKill"), [])
        expect(self.loc("#btn-opened-only")).to_contain_text("2")
        expect(self.loc(".terminal-pane-session").first).to_have_value(self.page.evaluate("rows[1].id"))

    def test_usage_event_updates_project(self):
        self.start()
        self.page.evaluate("""() => {
          methods.GetUsageSummary = () => ({project_found: true, session_found: true,
            project_total: {input_tokens: 300}, session_total: {input_tokens: 123}});
          events['usage:changed']([{provider: 'claude', runtimeToken: 's1', sessionId: 's1'}]);
        }""")
        expect(self.loc(".group-usage")).to_be_visible()
        expect(self.loc(".group-usage")).to_contain_text("300")

    def test_restore_switch_and_drag_panes(self):
        self.page.goto(URL + "?restore")
        panes = self.loc(".terminal-pane-session")
        # Providers restore independently. Pane placement follows launch order.
        self.page.wait_for_function("calls.filter(c => c[0] === 'StartSession').length >= 4")
        ids = [args[0] for args in self.calls("StartSession")]
        self.assertCountEqual(ids, self.page.evaluate("rows.map(r => r.id)"))
        for index, source in enumerate([0, 2, 1, 3]):
            expect(panes.nth(index)).to_have_value(ids[source])
        self.loc(".terminal-pane-provider").first.drag_to(self.loc(".terminal-pane-slot").nth(1))
        expect(panes.nth(1)).to_have_value(ids[0])
        expect(panes.nth(0)).to_have_value(ids[2])
        self.press("Alt+x")
        self.loc("#command-palette-input").fill("单屏")
        self.press("Enter")
        expect(self.loc(".terminal-pane-slot:visible")).to_have_count(1)
        self.press("Alt+x")
        self.loc("#command-palette-input").fill("四宫格")
        self.press("Enter")
        expect(self.loc(".terminal-pane-slot:visible")).to_have_count(4)
        self.assertEqual(self.calls("TermKill"), [])

    def test_diff_tree_resize_ignores_other_pointers_and_cancels_on_blur(self):
        self.start()
        self.loc("#btn-git-diff").click()
        bar = self.loc(".gitdiff-resizer")
        tree = self.loc(".gitdiff-sidebar")
        initial = tree.bounding_box()["width"]
        x = bar.bounding_box()["x"]
        bar.dispatch_event("pointerdown", {"pointerId": 4, "button": 0, "clientX": x})
        bar.dispatch_event("pointermove", {"pointerId": 4, "clientX": x + 50})
        bar.dispatch_event("pointerup", {"pointerId": 7})
        self.assertGreater(tree.bounding_box()["width"], initial)
        self.page.evaluate("window.dispatchEvent(new Event('blur'))")
        self.assertEqual(tree.bounding_box()["width"], initial)
        self.assertFalse(any(args[0] == "gitdiff-tree-width" for args in self.calls("SetPreference")))
        bar.hover()
        self.page.mouse.down()
        self.page.mouse.move(x + 70, 250, steps=4)
        self.page.mouse.up()
        width = tree.bounding_box()["width"]
        self.assertGreater(width, initial)
        self.assertIn(["gitdiff-tree-width", str(round(width))], self.calls("SetPreference"))

    def test_diff_drag_cancel_draft_and_send(self):
        self.start(SECOND)
        self.loc("#btn-git-diff").click()
        line = self.loc('.gitdiff-ln[data-line="2"][data-side=right]').first
        end = self.loc('.gitdiff-ln[data-line="3"][data-side=right]').first
        field = self.loc(".gitdiff-composer textarea")
        line.dispatch_event("pointerdown", {"button": 0, "pointerId": 15})
        line.dispatch_event("pointerup", {"pointerId": 16})
        expect(field).to_have_count(0)
        line.dispatch_event("pointercancel", {"pointerId": 15})
        self.page.mouse.click(10, 5)
        expect(field).to_have_count(0)
        a, b = line.bounding_box(), end.bounding_box()
        mouse = self.page.mouse
        mouse.move(a["x"] + 40, a["y"] + 6)
        mouse.down()
        mouse.move(b["x"] + 40, b["y"] + 6, steps=5)
        mouse.up()
        expect(self.loc(".gitdiff-composer-head")).to_contain_text("L2–L3")
        field.fill("保留这个范围")
        self.page.once("dialog", lambda dialog: dialog.dismiss())
        end.click(position={"x": 40, "y": 6})
        expect(field).to_have_value("保留这个范围")
        self.loc('.gitdiff-file-row[data-path="main.go"]').click()
        expect(field).to_have_count(0)
        self.loc('.gitdiff-file-row[data-path="app.go"]').click()
        expect(field).to_have_value("保留这个范围")
        self.press("Control+Enter")
        send = self.loc(".gitdiff-sendbar .primary")
        expect(send).to_be_visible()
        for width in (1280, 1024, 800):
            self.page.set_viewport_size({"width": width, "height": 560})
            self.check_actions()
        self.loc("#sidebar-divider").focus()
        self.press("End")
        self.check_actions()
        send.click()
        expect(self.loc("#gitdiff-view")).to_be_hidden()
        self.assertIn("保留这个范围", self.calls("SaveGitDiffNote")[0][0]["body"])
        self.assertEqual(self.calls("PrepareFileInstruction")[0][0]["target"], self.page.evaluate("rows[1].id"))
        self.assertEqual(self.calls("SendFileInstruction"), [["delivery-1", False]])

    def check_actions(self):
        controls = self.loc(".gitdiff-tabbar button, .gitdiff-sendbar > :is(button, input, select)")
        expect(controls).to_have_count(7)
        for row in self.loc(".gitdiff-file-row").all():
            expect(row).to_be_in_viewport(ratio=1)
        clipped = controls.evaluate_all("""nodes => nodes.filter(node => {
          const r = node.getBoundingClientRect();
          return r.width <= 0 || r.height <= 0 || r.left < 0 || r.top < 0 ||
            r.right > innerWidth || r.bottom > innerHeight ||
            !node.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
        }).map(node => node.className)""")
        self.assertEqual(clipped, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
