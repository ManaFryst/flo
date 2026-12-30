"""Playwright regression. Use a disposable local service; inference is intercepted."""
import json
import os
from playwright.sync_api import sync_playwright, expect

origin = os.getenv("FLO_TEST_ORIGIN", "http://127.0.0.1:5173")
red = bytes.fromhex(
    "89504e470d0a1a0a0000000d494844520000001000000010080200000090916836"
    "00000009704859730000000100000001004f25c4d60000001749444154789c63fc"
    "cb401a602151fda886510d434803006800013bf5a029020000000049454e44ae426082")


def check(browser, mobile):
    page = browser.new_page(viewport={"width": 390 if mobile else 1200, "height": 840},
                            is_mobile=mobile, has_touch=mobile, reduced_motion="reduce")
    calls = []

    def reply(route):
        data = route.request.post_data_json
        calls.append(data["history"][-1])
        run = dict(id=data["id"], state="completed", model="fixture", steps=[], iterations=1)
        route.fulfill(body=json.dumps(dict(raw="Done", separate="", run=run)) + "\n")

    page.route("**/api/run", reply)
    page.goto(origin)
    provider = dict(id="p", name="Fixture", enabled=True, url="https://example.org/v1",
                    model="fixture", models=[dict(id="fixture", image=True)])
    settings = dict(selected="p", providers=[provider], generation=dict(stream=True), prompt=dict(enabled=False))
    page.evaluate("s => localStorage.setItem('personal-chat.v1.settings',JSON.stringify(s))", settings)
    page.reload()
    page.locator(".chat").click()
    field = page.get_by_label("Message", exact=True)
    for kind in ["paste", "drop"]:
        field.evaluate("""(el, [kind, bytes]) => {
          const dt = new DataTransfer()
          dt.items.add(new File([new Uint8Array(bytes)], 'fixture.png', {type:'image/png'}))
          el.dispatchEvent(kind === 'drop' ? new DragEvent(kind,{dataTransfer:dt,bubbles:true}) :
            new ClipboardEvent(kind,{clipboardData:dt,bubbles:true}))
        }""", [kind, list(red)])
        expect(page.locator(".draft-attachments img")).to_be_visible()
        if kind == "paste":
            page.get_by_role("button", name="Remove image 1").click()
            expect(page.locator(".draft-attachments")).to_have_count(0)
    send = page.get_by_role("button", name="Send ↑")
    send.click()
    regenerate = page.get_by_role("button", name="Regenerate")
    expect(regenerate).to_be_visible()
    regenerate.click()
    expect(regenerate).to_be_visible()
    page.get_by_role("button", name="Edit", exact=True).click()
    expect(page.locator(".draft-attachments img")).to_be_visible()
    field.fill("Edited")
    send.click()
    expect(regenerate).to_be_visible()
    assert len(calls) == 3 and calls[-1]["content"] == "Edited"
    assert calls[0]["media"] == calls[1]["media"] == calls[2]["media"]
    page.reload()
    page.locator(".chat").click()
    expect(page.locator(".user .attachments img")).to_be_visible()
    assert page.evaluate("()=>!/(;base64,|iVBORw0KGgo|blob:)/.test(JSON.stringify(localStorage))")
    page.close()


with sync_playwright() as playwright:
    browser = playwright.chromium.launch()
    for mobile in (False, True):
        check(browser, mobile)
    browser.close()
