"""Optional browser regression: run with Playwright Python and Flo on port 5173."""
from playwright.sync_api import sync_playwright, expect


def preview(page, html):
    text = f"```html\n{html}\n```"
    message = dict(id="a", role="assistant", status="complete", content=text, raw=text, reasoning="")
    history = dict(current="sample", threads=[dict(id="sample", messages=[message])])
    page.evaluate("v => localStorage.setItem('personal-chat.v1.history', JSON.stringify(v))", history)
    page.reload()
    page.locator(".chat").click()
    page.get_by_text("View", exact=True).first.click()
    return page.frame_locator('iframe[title="Isolated preview"]').frame_locator('iframe[title="Output"]')


with sync_playwright() as playwright:
    browser = playwright.chromium.launch()
    page = browser.new_page(reduced_motion="reduce")
    page.goto("http://127.0.0.1:5173/")
    for width in (1200, 390):
        page.set_viewport_size(dict(width=width, height=800))
        frame = preview(page, """<!doctype html><html><head><title>Sample</title></head>
            <body><div id="app"></div><script>
            document.getElementById('app').textContent = self.origin === 'null' ? 'Running' : 'Unsafe'
            </script></body></html>""")
        expect(frame.get_by_text("Running")).to_be_visible()
        page.get_by_text("Refresh", exact=True).click()
        expect(frame.get_by_text("Running")).to_be_visible()

    frame = preview(page, """<p>Checking</p><script>
      let isolated = 0;
      try { void document.cookie } catch { isolated++ }
      try { void top.document } catch { isolated++ }
      try { void sessionStorage.length } catch { isolated++ }
      document.querySelector('p').textContent = isolated === 3 ? 'Isolated' : 'Unsafe'
    </script>""")
    expect(frame.get_by_text("Isolated", exact=True)).to_be_visible()

    frame = preview(page, '<div id="app"></div><script src="https://example.invalid/app.js"></script>')
    expect(frame.get_by_role("status")).to_contain_text("inline JavaScript")
    frame = preview(page, "<script>throw Error('Example failure')</script>")
    expect(frame.get_by_role("status")).to_contain_text("Example failure")
    frame = preview(page, "<style>body{background:")
    expect(frame.get_by_role("status")).to_contain_text("No visible HTML")
    frame = preview(page, "<p>First</p>\n```\n\n```html\n<p>Second</p>")
    expect(frame.locator("body")).to_have_text("First")
    browser.close()
