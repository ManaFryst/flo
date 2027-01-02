"""Desktop/mobile Skills acceptance against an already-running isolated Flo.

Requires FLO_TEST_DISPOSABLE=1, FLO_DATA_DIR, FLO_TEST_SCREENSHOTS, and
Playwright Chromium. The server must already be listening on 127.0.0.1:5173.
Only randomly named fixture skills are created; cleanup is through the UI.
"""
import json
import os
from pathlib import Path
import time
import uuid
from playwright.sync_api import sync_playwright, expect


ROOT = Path(__file__).resolve().parents[1]
ORIGIN = "http://127.0.0.1:5173"


def api(page):
    result = page.evaluate("""async () => {
      const response = await fetch('/api/skills', {
        headers: {'X-Flo': '1'},
        credentials: 'same-origin', cache: 'no-store'
      })
      return {status: response.status, body: await response.json()}
    }""")
    assert result["status"] == 200, "same-origin Skills API request failed"
    assert isinstance(result["body"], list), "Skills API did not return a list"
    return result


def item_by_name(items, name):
    return next((item for item in items if item.get("name") == name), None)


def wait_status(page, name, status):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        item = item_by_name(api(page)["body"], name)
        if item and item["status"] == status:
            return item
        time.sleep(0.1)
    raise AssertionError(f"synthetic skill {name} did not reach {status}")


def write_skill(folder, name, description, marker):
    folder.mkdir(mode=0o700)
    path = folder / "SKILL.md"
    with path.open("x", encoding="utf-8") as file:
        file.write(f"---\nname: {name}\ndescription: {description}\n---\n{marker}\n")
    return path


def edit_manual(path, name):
    path.write_text(
        f"---\nname: {name}\ndescription: Altered synthetic manual fixture\n"
        f"---\nAltered manual marker for {name}.\n", encoding="utf-8")


def settings_skills(page):
    page.get_by_role("button", name="Settings", exact=True).click()
    page.get_by_role("button", name="Skills", exact=True).click()
    expect(page.get_by_role("heading", name="Skills", exact=True)).to_be_visible()


def enter_chat(page):
    page.get_by_role("button", name="Close ×", exact=True).click()
    page.reload()
    page.locator(".chat").click()


def capture(page, directory, name):
    page.screenshot(path=str(directory / name))


def no_horizontal_overflow(page, stage):
    overflow = page.evaluate(
        "() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) "
        "> window.innerWidth + 1")
    assert not overflow, f"horizontal overflow in {stage} at this viewport"


def check_viewport(browser, width, skills_root, screenshots):
    mobile = width < 500
    token = uuid.uuid4().hex[:12]
    prefix = f"flo-check-{width}-{token}"
    names = {kind: f"{prefix}-{kind}" for kind in ("approved", "manual", "delete")}
    folders = {kind: skills_root / name for kind, name in names.items()}
    if any(path.exists() or path.is_symlink() for path in folders.values()):
        raise RuntimeError("Random fixture name already exists; refusing to overwrite it")

    markers = {
        "approved": f"Review body marker for {names['approved']}: <script>not-run()</script>",
        "manual": f"Original manual marker for {names['manual']}.",
        "delete": f"Delete fixture marker for {names['delete']}.",
    }
    for kind, name in names.items():
        write_skill(folders[kind], name, f"Synthetic {kind} acceptance fixture", markers[kind])

    page = browser.new_page(viewport={"width": width, "height": 860},
                            is_mobile=mobile, has_touch=mobile,
                            reduced_motion="reduce")

    def mock_run(route):
        request_data = route.request.post_data_json
        totals = {"requests": 1, "input": 50, "output": 10}
        context = {
            "count": {"tokens": 50, "source": "estimated", "generic": 50},
            "window": 8192, "source": "fixture", "reserve": 500, "hard": 7000,
            "threshold": 6000, "auto": False, "recent": 4, "summary": 0,
            "tokenizer": False, "mode": "all", "available": 1, "selected": [],
            "reasons": {}, "activated": [], "schemaBytes": 0, "breakdown": {},
            "attempts": [], "run": totals, "session": totals,
            "skills": {"listed": [names["approved"]],
                       "loaded": [f'{names["approved"]}: SKILL.md']},
        }
        run = {"id": request_data["id"], "state": "completed", "provider": "Fixture",
               "model": "fixture", "iterations": 1, "executed": 0, "steps": [],
               "localData": True, "context": context}
        route.fulfill(content_type="application/x-ndjson",
                      body=json.dumps({"raw": "Synthetic acceptance response.",
                                       "separate": "", "run": run}) + "\n")

    page.route("**/api/run", mock_run)
    page.goto(ORIGIN + "/")
    provider = {"id": "fixture", "name": "Fixture", "enabled": True,
                "url": "https://example.org/v1", "model": "fixture",
                "models": [{"id": "fixture"}]}
    settings = {"providers": [provider], "selected": "fixture",
                "generation": {"stream": True}, "prompt": {"enabled": False}}
    page.evaluate(
        "v => localStorage.setItem('personal-chat.v1.settings', JSON.stringify(v))",
        settings)
    page.reload()

    # Validate the actual same-origin service identity and just our synthetic
    # entries before opening or interacting with Skills UI.
    listed = api(page)
    for kind, name in names.items():
        item = item_by_name(listed["body"], name)
        assert item and item["status"] == "pending", f"API did not recognize fixture {name}"
        assert item["description"] == f"Synthetic {kind} acceptance fixture"

    settings_skills(page)
    for name in names.values():
        expect(page.locator(".skill-item").filter(has_text=name)).to_be_visible()
    no_horizontal_overflow(page, "Skills list")
    capture(page, screenshots, f"skills-{width}-list.png")

    # View and approve the primary fixture only after reading its complete text.
    approved_card = page.locator(".skill-item").filter(has_text=names["approved"])
    approved_card.get_by_role("button", name="View & review").click()
    review = page.locator(".skill-review")
    expect(review.locator("pre")).to_contain_text(markers["approved"])
    expect(review.locator("script")).to_have_count(0)
    approval = page.get_by_role("checkbox", name="I have read this entire proposed file")
    expect(page.get_by_role("button", name="Approve skill")).to_be_disabled()
    review.locator("h3").scroll_into_view_if_needed()
    no_horizontal_overflow(page, "skill review")
    capture(page, screenshots, f"skills-{width}-review.png")
    approval.check()
    page.get_by_role("button", name="Approve skill").click()
    wait_status(page, names["approved"], "approved")

    # Inspect a synthetic response and require both listed and loaded details.
    enter_chat(page)
    field = page.get_by_label("Message", exact=True)
    field.fill("Inspect the synthetic skill context.")
    page.get_by_role("button", name="Send ↑").click()
    expect(page.get_by_text("Synthetic acceptance response.", exact=True)).to_be_visible()
    page.get_by_role("button", name="Inspect", exact=True).click()
    details = page.locator(".run-inspector")
    expect(details.get_by_text("Skills · 1 listed / 1 loaded", exact=True)).to_be_visible()
    details.get_by_text("Skills · 1 listed / 1 loaded", exact=True).click()
    listed_value = details.locator("dt").filter(has_text="Listed").locator(
        "xpath=following-sibling::dd[1]")
    loaded_value = details.locator("dt").filter(has_text="Loaded").locator(
        "xpath=following-sibling::dd[1]")
    expect(listed_value).to_have_text(names["approved"])
    expect(loaded_value).to_have_text(f"{names['approved']}: SKILL.md")
    no_horizontal_overflow(page, "run inspector")
    capture(page, screenshots, f"skills-{width}-inspector.png")
    details.get_by_role("button", name="Close ×", exact=True).click()
    page.get_by_role("button", name="Close ×", exact=True).click()
    settings_skills(page)

    # Approve then alter a manual file; wait for the approved state first.
    manual_card = page.locator(".skill-item").filter(has_text=names["manual"])
    manual_card.get_by_role("button", name="View & review").click()
    manual_review = page.locator(".skill-review")
    expect(manual_review.locator("pre")).to_contain_text(markers["manual"])
    page.get_by_role("checkbox", name="I have read this entire proposed file").check()
    page.get_by_role("button", name="Approve skill").click()
    wait_status(page, names["manual"], "approved")
    edit_manual(folders["manual"] / "SKILL.md", names["manual"])
    page.get_by_role("button", name="Refresh skills").click()
    wait_status(page, names["manual"], "pending")
    manual_card = page.locator(".skill-item").filter(has_text=names["manual"])
    manual_card.get_by_role("button", name="View & review").click()
    manual_review = page.locator(".skill-review")
    expect(manual_review.get_by_text("Previous · SKILL.md", exact=True)).to_be_visible()
    expect(manual_review.get_by_text("Proposed · SKILL.md", exact=True)).to_be_visible()
    expect(manual_review.locator("pre").nth(0)).to_contain_text(markers["manual"])
    expect(manual_review.locator("pre").nth(1)).to_contain_text("Altered manual marker")
    manual_review.get_by_role("button", name="Reject").click()
    wait_status(page, names["manual"], "disabled")
    assert item_by_name(api(page)["body"], names["manual"]), "Reject incorrectly removed manual skill"

    # A disabled skill has no previous file. Delete only this fixture, then
    # delete the separate pending fixture; no other listed entry is targeted.
    approved_card = page.locator(".skill-item").filter(has_text=names["approved"])
    approved_card.get_by_role("button", name="Disable").click()
    wait_status(page, names["approved"], "disabled")
    approved_card.get_by_role("button", name="View & review").click()
    disabled_review = page.locator(".skill-review")
    expect(disabled_review.get_by_text("Previous · SKILL.md", exact=True)).to_have_count(0)
    page.get_by_role("button", name="Close review").click()
    page.once("dialog", lambda dialog: dialog.accept())
    approved_card = page.locator(".skill-item").filter(has_text=names["approved"])
    approved_card.get_by_role("button", name="Delete").click()
    expect(approved_card).to_have_count(0)
    assert item_by_name(api(page)["body"], names["approved"]) is None

    delete_card = page.locator(".skill-item").filter(has_text=names["delete"])
    page.once("dialog", lambda dialog: dialog.accept())
    delete_card.get_by_role("button", name="Delete").click()
    expect(delete_card).to_have_count(0)
    assert item_by_name(api(page)["body"], names["delete"]) is None
    # Finish cleanup of the rejected/disabled manual fixture through its UI.
    page.once("dialog", lambda dialog: dialog.accept())
    manual_card = page.locator(".skill-item").filter(has_text=names["manual"])
    manual_card.get_by_role(
        "button", name="Delete").click()
    expect(manual_card).to_have_count(0)
    assert all(item_by_name(api(page)["body"], name) is None for name in names.values())
    page.close()


def main():
    if os.getenv("FLO_TEST_DISPOSABLE") != "1":
        raise RuntimeError("Set FLO_TEST_DISPOSABLE=1 to authorize disposable skill fixtures")
    data_value = os.getenv("FLO_DATA_DIR")
    screenshot_value = os.getenv("FLO_TEST_SCREENSHOTS")
    if not data_value or not screenshot_value:
        raise RuntimeError("FLO_DATA_DIR and FLO_TEST_SCREENSHOTS must be provided")
    data_dir = Path(data_value)
    if data_dir.is_symlink() or not data_dir.is_dir():
        raise RuntimeError("FLO_DATA_DIR must be an existing, non-symlink directory")
    skills_root = data_dir / "skills"
    if skills_root.is_symlink() or not skills_root.is_dir():
        raise RuntimeError("FLO_DATA_DIR/skills must be an existing, non-symlink directory")
    try:
        skills_root.resolve().relative_to(ROOT.resolve())
    except ValueError:
        pass
    else:
        raise RuntimeError("FLO_DATA_DIR/skills must be outside the checkout")
    screenshots = Path(screenshot_value)
    try:
        screenshots.resolve().relative_to(ROOT.resolve())
    except ValueError:
        pass
    else:
        raise RuntimeError("Screenshots must be saved outside the checkout")
    screenshots.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            for width in (1200, 390):
                check_viewport(browser, width, skills_root, screenshots)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
