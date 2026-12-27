"""Run with Playwright Python, Chromium and Flo on port 5173. All API calls are intercepted."""
from playwright.sync_api import sync_playwright, expect


def check(browser, mobile):
    page = browser.new_page(viewport={"width": 390, "height": 800}, reduced_motion="reduce",
                            is_mobile=mobile, has_touch=mobile)
    models = []
    sent = []

    def paired(route):
        response = route.fetch()
        html = response.text().replace("<head>", '<head><meta name="flo-remote" content="paired">')
        route.fulfill(response=response, body=html)

    def api(route):
        if route.request.url.endswith("/providers"):
            route.fulfill(json=models)
            return
        if route.request.url.endswith("/run"):
            sent.append(route.request.post_data_json["history"][-1]["content"])
        route.fulfill(status=403, json={"error": "Fixture finished."})

    page.route("http://127.0.0.1:5173/", paired)
    page.route("**/api/**", api)
    page.goto("http://127.0.0.1:5173/")
    page.locator(".chat").click()
    field = page.get_by_label("Message", exact=True)
    send = page.get_by_role("button", name="Send ↑")
    field.fill("First")
    field.press("Enter")
    expect(field).to_have_value("First\n" if mobile else "First")
    expect(send).to_be_disabled()
    expect(page.get_by_text("Share a model", exact=False)).to_be_visible()
    models.append(dict(id="sample", name="Fixture", model="model", models=[{"id":"model"}],
                       url="", enabled=True))
    page.get_by_role("button", name="Refresh models").click()
    expect(send).to_be_enabled()
    expect(field).to_have_value("First\n" if mobile else "First")
    field.fill("First")
    field.press("Enter" if mobile else "Shift+Enter")
    expect(field).to_have_value("First\n")
    assert not sent
    field.press_sequentially("Second")
    if mobile:
        send.tap()
    else:
        field.press("Enter")
    expect(field).to_have_value("")
    expect(page.get_by_text("Fixture finished.", exact=False)).to_be_visible()
    assert sent == ["First\nSecond"]
    page.close()


with sync_playwright() as playwright:
    browser = playwright.chromium.launch()
    for mobile in (True, False):
        check(browser, mobile)
    browser.close()
