"""Browser regression with synthetic history and intercepted API calls. Run against local Flo."""
import json
import os
from playwright.sync_api import sync_playwright, expect


def check(browser, width):
    page = browser.new_page(viewport=dict(width=width, height=820), is_mobile=width < 500,
                            has_touch=width < 500)
    calls = []
    images = []
    held = []
    image = "https://example.org/resource.png"

    def api(route):
        if not route.request.url.endswith("/run"):
            route.fulfill(status=403, json={})
            return
        data = route.request.post_data_json
        calls.append(data)
        compact = data["manual"]
        usage = dict(input=400, output=20, cached=120)
        totals = dict(requests=1, input=400, output=20)
        count = dict(source="estimated", tokens=200 if compact else 500, generic=500)
        context = dict(count=count, window=8192, source="override", hard=6200, reserve=900,
                       threshold=5300, auto=True, available=2, selected=[], mode=data["context"]["mode"],
                       schemaBytes=0, breakdown={}, run=totals, session=totals, attempts=[
                           dict(kind="summary" if compact else "chat", status="complete", model="One",
                                count=count, usage=usage)])
        run = dict(id=data["id"], model="One", provider="Fixture", iterations=1, steps=[],
                   localData=True,
                   state="failed" if compact else "completed", context=context, executed=0)
        if compact:
            run["error"] = "No older complete turns to compact."
        event = dict(run=run, raw="" if compact else f"**Answer**: $x^2 = 9$\n\n![Hidden]({image})", separate="")
        def respond():
            route.fulfill(body=json.dumps(event) + "\n", content_type="application/x-ndjson")
        if len(calls) == 1:
            held.append(respond)
        else:
            respond()

    page.route("**/api/**", api)
    page.route(image, lambda route: images.append(route.request.url) or route.abort())
    page.goto("http://127.0.0.1:5173/")
    provider = dict(id="p", name="Fixture", enabled=True, url="https://example.org/v1",
                    model="One", models=[dict(id="One"), dict(id="Two")])
    settings = dict(providers=[provider], selected="p", generation=dict(stream=True), prompt=dict(enabled=False))
    page.evaluate("v => localStorage.setItem('personal-chat.v1.settings', JSON.stringify(v))", settings)
    page.reload()
    page.get_by_role("button", name="Settings", exact=True).first.click()
    page.get_by_role("button", name="Context", exact=True).click()
    page.locator(".context-options select").first.select_option("dynamic")
    page.get_by_label("Context window").fill("8192")
    page.reload()
    page.locator(".chat").click()
    field = page.get_by_label("Message", exact=True)
    field.fill("Explain this.")
    page.get_by_role("button", name="Send ↑").click()
    expect(page.get_by_role("button", name="Stop")).to_be_visible()
    held.pop()()
    expect(page.locator(".katex")).to_be_visible()
    expect(page.get_by_text("Load image · " + image)).to_be_visible()
    assert not images
    if folder := os.getenv("FLO_TEST_SCREENSHOTS"):
        page.screenshot(path=f"{folder}/context-{width}.png")
    inspect = page.get_by_role("button", name="Inspect", exact=True)
    expect(inspect).to_contain_text("~500 / 8.2k")
    field.fill("Keep my draft")
    inspect.click()
    expect(page.get_by_text("Cached input", exact=True)).to_be_visible()
    page.get_by_text("Compact now", exact=True).click()
    expect(page.get_by_text("No older complete turns", exact=False)).to_be_visible()
    expect(field).to_have_value("Keep my draft")
    assert calls[0]["context"] == {"mode": "dynamic", "window": 8192}
    assert calls[1]["manual"] and len(calls[1]["history"]) == 2
    assert calls[1]["history"][-1]["localData"]
    # Exercise both older archive shapes, including a saved run and a private reply.
    page.wait_for_function("""() => JSON.parse(localStorage.getItem('personal-chat.v1.history'))?.threads[0].compact""")
    page.evaluate("""legacy => {
        const key = 'personal-chat.v1.history'
        const archive = JSON.parse(localStorage.getItem(key))
        const thread = archive.threads[0]
        if (legacy) {
            thread.agentMode = 'Plan'
            thread.messages[1].run.agentMode = 'Chat'
        }
        localStorage.setItem(key, JSON.stringify(archive))
    }""", width < 500)
    page.reload()
    page.locator(".chat").click()
    expect(page.locator(".katex")).to_be_visible()
    page.get_by_text("Regenerate", exact=True).click()
    expect(page.locator(".katex")).to_be_visible()
    assert calls[-1]["history"][0]["content"] == "Explain this."
    page.get_by_text("Edit", exact=True).click()
    field.fill("Updated request")
    page.get_by_role("button", name="Send ↑").click()
    expect(page.locator(".katex")).to_be_visible()
    assert calls[-1]["history"][0]["content"] == "Updated request"
    assert all("agentMode" not in call for call in calls)
    page.locator(".chat-model").click()
    page.locator(".ids").get_by_text("Two", exact=True).click()
    expect(inspect).to_have_text("Inspect")
    page.get_by_text("New chat", exact=True).click()
    page.close()


with sync_playwright() as playwright:
    browser = playwright.chromium.launch()
    for width in (1200, 390):
        check(browser, width)
    browser.close()
