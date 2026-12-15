const { describe, it, before, after } = require("node:test");
const assert = require("node:assert");
const {
  TEST_VIDEO,
  TEST_VIDEO_MODERN_UI,
  buildExtension,
  launchFirefoxWithExtension,
  openYouTubeVideo,
  waitForElement,
  waitForVisible,
  revealPlayerControls,
  switchToMainPage,
  saveDiagnostics,
  searchInIframe,
  injectCopyTranscriptMenuItem,
  ensureWatchPageHydrated,
  openVideoMenu,
} = require("./helpers");

async function getTranscriptPanelState(driver) {
  return driver.executeScript(`
    const expandedPanels = [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer')]
      .filter((panel) => panel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');

    // The extension hides panels it scrapes with opacity 0, so only count
    // a transcript panel the user can see.
    const transcriptPanels = expandedPanels.filter((panel) => panel.style.opacity !== '0').filter((panel) =>
      panel.hasAttribute('data-e2e-transcript-panel')
      || panel.querySelector('transcript-segment-view-model, ytd-transcript-segment-renderer')
      || panel.querySelector('ytd-transcript-search-panel-renderer, ytd-transcript-renderer')
      || panel.getAttribute('target-id') === 'PAmodern_transcript_view'
      || panel.getAttribute('target-id') === 'engagement-panel-searchable-transcript'
    );

    return {
      expandedPanelCount: expandedPanels.length,
      transcriptPanelCount: transcriptPanels.length,
      transcriptPanelSummaries: transcriptPanels.map((panel) => ({
        targetId: panel.getAttribute('target-id'),
        textSample: (panel.innerText || '').trim().slice(0, 120),
      })),
    };
  `);
}

function assertExtensionPanelClosed(stateBefore, stateAfter) {
  assert.strictEqual(
    stateAfter.expandedPanelCount,
    stateBefore.expandedPanelCount,
    `The panel the extension opened should be closed again, before: ${JSON.stringify(stateBefore)}, after: ${JSON.stringify(stateAfter)}`
  );
}

// The content script only answers messages from the extension's iframe,
// which exists (hidden) once the player controls render, before anyone opens
// the search UI. Leaves the driver switched into the iframe.
async function switchToLoadedExtensionIframe(driver) {
  const iframe = await waitForElement(driver, "#YTSEARCH_IFRAME", 15000);
  await driver.switchTo().frame(iframe);
  // A condition that throws (e.g. while the iframe is still navigating)
  // would end driver.wait at once instead of polling on.
  await driver.wait(
    () => driver.executeScript("return typeof Utilities !== 'undefined'").catch(() => false),
    10000,
    "The extension's search iframe did not load"
  );
}

// Ask the content script for the transcript the way the search UI does, with
// `count` requests sent `intervalMs` apart. This runs the real scraper: the
// search tests replace Utilities.getSubtitles with a mock, but not the bridge
// call beneath it.
async function requestTranscriptsFromExtension(driver, count, intervalMs = 0) {
  try {
    await switchToLoadedExtensionIframe(driver);
    await driver.manage().setTimeouts({ script: 60000 });
    return await driver.executeAsyncScript(`
      const [count, intervalMs, done] = arguments;
      const request = (_, i) => new Promise((r) => setTimeout(r, i * intervalMs))
        .then(() => Utilities._bridgeCall("YT.GET_PLAYER_CAPTIONS", {}, Utilities.SUBTITLES_TIMEOUT_MS))
        .then(
          (data) => ({ cues: data.transcriptCues || [] }),
          (error) => ({ error: String(error) })
        );
      Promise.all(Array.from({ length: count }, request)).then(done);
    `, count, intervalMs);
  } finally {
    await switchToMainPage(driver);
  }
}

async function requestTranscriptFromExtension(driver) {
  const [result] = await requestTranscriptsFromExtension(driver, 1);
  return result;
}

// Returns false when it skipped the test.
async function reloadVideo(driver, t, url, skeletonDiagnosticsLabel) {
  await openYouTubeVideo(driver, url);
  if (driver._botChallengeDetected || driver._navigationTimedOut) {
    t.skip("YouTube blocked or timed out reloading the video — not an extension bug");
    return false;
  }
  if (!(await ensureWatchPageHydrated(driver))) {
    await saveDiagnostics(driver, skeletonDiagnosticsLabel);
    assert.fail("YouTube watch page failed to hydrate within the wait + reload budget");
  }
  return true;
}

// Delay (or, with null, stall) the page's fetch of the transcript panel
// contents, to reproduce YouTube's occasionally slow transcript loading.
// Install at most once per page load.
async function delayTranscriptPanelRequests(driver, delayMs) {
  await driver.executeScript(`
    const delayMs = arguments[0];
    const originalFetch = window.fetch;
    window.__e2eTranscriptPanelRequests = 0;
    window.fetch = function (input, init) {
      if (String((input && input.url) || input).includes('/youtubei/v1/get_panel')) {
        window.__e2eTranscriptPanelRequests++;
        if (delayMs === null) return new Promise(() => {});
        return new Promise((r) => setTimeout(r, delayMs)).then(() => originalFetch.call(window, input, init));
      }
      return originalFetch.call(window, input, init);
    };
  `, delayMs);
}

describe("YouTube Subtitle Search Extension", { timeout: 600000 }, () => {
  let driver;
  let skipReason = null;

  function skipIfBotBlocked(ctx) {
    if (skipReason) {
      ctx.skip(`${skipReason} — skipping (not an extension bug)`);
    }
  }

  // Click the description's transcript button and tag the panel it opens
  // with data-e2e-transcript-panel.
  async function openTranscriptPanelFromPage() {
    // The description, which holds the button, can render after the page counts as hydrated.
    await waitForElement(driver, "ytd-video-description-transcript-section-renderer button", 15000);
    return driver.executeScript(`
      return new Promise(async (resolve) => {
        try {
          const btn = document.querySelector('ytd-video-description-transcript-section-renderer button');
          if (!btn) {
            resolve({ ok: false, error: 'no transcript button' });
            return;
          }

          btn.scrollIntoView({ block: 'center' });
          await new Promise((r) => setTimeout(r, 500));

          const isExpanded = (panel) =>
            panel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
          const expandedBefore = new Set(
            [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer')].filter(isExpanded)
          );

          btn.click();

          const start = Date.now();
          while (Date.now() - start < 15000) {
            const expandedPanels = [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer')]
              .filter(isExpanded);

            // YouTube's combined "In this video" panel has no target-id and
            // shows only a spinner until its segments load, so recognise it as
            // the panel our click expanded.
            const openedPanel = expandedPanels.find((panel) => !expandedBefore.has(panel));
            const transcriptPanel = openedPanel || expandedPanels.find((panel) =>
              panel.querySelector('transcript-segment-view-model, ytd-transcript-segment-renderer')
              || panel.querySelector('ytd-transcript-search-panel-renderer, ytd-transcript-renderer')
              || panel.getAttribute('target-id') === 'PAmodern_transcript_view'
              || panel.getAttribute('target-id') === 'engagement-panel-searchable-transcript'
            );

            if (transcriptPanel) {
              transcriptPanel.setAttribute('data-e2e-transcript-panel', '');
              resolve({ ok: true });
              return;
            }

            await new Promise((r) => setTimeout(r, 250));
          }

          const allPanels = [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer')].map((panel) => ({
            id: panel.getAttribute('target-id'),
            vis: panel.getAttribute('visibility'),
          }));
          resolve({ ok: false, error: 'transcript panel did not open. Panels: ' + JSON.stringify(allPanels) });
        } catch (error) {
          resolve({ ok: false, error: error.message });
        }
      });
    `);
  }

  before(async () => {
    const extensionPath = buildExtension();
    driver = await launchFirefoxWithExtension(extensionPath);
    await openYouTubeVideo(driver, TEST_VIDEO.url);
    if (driver._botChallengeDetected) {
      skipReason = "YouTube bot challenge detected";
      await saveDiagnostics(driver, "00-bot-challenge-primary");
    } else if (driver._navigationTimedOut) {
      skipReason = "YouTube navigation timed out";
      await saveDiagnostics(driver, "00-navigation-timeout-primary");
    }
  });

  after(async () => {
    if (driver) {
      await driver.quit().catch(() => {});
    }
  });

  it("should inject the search button into YouTube player controls", async (t) => {
    skipIfBotBlocked(t);
    try {
      const searchBtn = await waitForElement(driver, "#subtitle-search-button", 20000);
      assert.ok(searchBtn, "Search button element should exist");

      // Verify it's inside the player controls area
      const parent = await driver.executeScript(`
        const btn = document.querySelector('#subtitle-search-button');
        if (!btn) return null;
        // Walk up to check it's inside the right controls area
        let el = btn.parentElement;
        while (el) {
          if (el.classList.contains('ytp-right-controls') || el.id === 'movie_player') return el.className;
          el = el.parentElement;
        }
        return null;
      `);
      assert.ok(parent, "Search button should be inside the player controls hierarchy");
    } catch (e) {
      await saveDiagnostics(driver, "01-search-button-injection");
      throw e;
    }
  });

  it("should not open the transcript panel on page load", async (t) => {
    skipIfBotBlocked(t);
    try {
      await switchToMainPage(driver);
      await driver.sleep(3000);
      const transcriptState = await getTranscriptPanelState(driver);

      assert.strictEqual(
        transcriptState.transcriptPanelCount,
        0,
        `Transcript panel should stay closed until user action, got: ${JSON.stringify(transcriptState)}`
      );
    } catch (e) {
      await saveDiagnostics(driver, "01a-no-transcript-on-load");
      throw e;
    }
  });

  it("should open the search iframe when the search button is clicked", async (t) => {
    skipIfBotBlocked(t);
    try {
      await switchToMainPage(driver);
      await revealPlayerControls(driver);

      const searchBtn = await waitForVisible(driver, "#subtitle-search-button", 10000);
      await searchBtn.click();

      // Wait for iframe to become visible
      const iframe = await waitForVisible(driver, "#YTSEARCH_IFRAME", 15000);

      // Verify display is not "none"
      const display = await iframe.getCssValue("display");
      assert.notStrictEqual(display, "none", "Iframe should not have display:none after clicking search button");

      // Verify src is non-empty (iframe actually loaded something)
      const src = await iframe.getAttribute("src");
      assert.ok(src && src.length > 0, `Iframe should have a non-empty src, got: "${src}"`);
      assert.ok(
        src.includes("app/index.html"),
        `Iframe src should reference the extension's app/index.html, got: "${src}"`
      );
    } catch (e) {
      await saveDiagnostics(driver, "02-search-iframe-opens");
      throw e;
    }
  });

  it("should not open the transcript panel when only opening search UI", async (t) => {
    skipIfBotBlocked(t);
    try {
      await switchToMainPage(driver);
      const iframeAlreadyVisible = await driver.executeScript(`
        const iframe = document.getElementById('YTSEARCH_IFRAME');
        return !!(
          iframe &&
          iframe.offsetWidth > 0 &&
          iframe.offsetHeight > 0 &&
          getComputedStyle(iframe).display !== 'none' &&
          getComputedStyle(iframe).visibility !== 'hidden'
        );
      `);

      if (!iframeAlreadyVisible) {
        await revealPlayerControls(driver);
        const searchBtn = await waitForVisible(driver, "#subtitle-search-button", 10000);
        await searchBtn.click();
        await waitForVisible(driver, "#YTSEARCH_IFRAME", 15000);
      }
      await driver.sleep(1500);

      const transcriptState = await getTranscriptPanelState(driver);

      assert.strictEqual(
        transcriptState.transcriptPanelCount,
        0,
        `Opening search UI should not open transcript panel, got: ${JSON.stringify(transcriptState)}`
      );
    } catch (e) {
      await saveDiagnostics(driver, "02a-no-transcript-on-search-open");
      throw e;
    }
  });

  it("should return search results when typing a known subtitle word", async (t) => {
    skipIfBotBlocked(t);
    try {
      const results = await searchInIframe(driver, TEST_VIDEO.searchTerm);

      assert.ok(results.length > 0, "Should have at least one search result");

      const firstResultText = await results[0].getText();
      assert.ok(
        firstResultText.trim().length > 0,
        `First search result should have non-empty text, got: "${firstResultText}"`
      );

      await switchToMainPage(driver);
    } catch (e) {
      try { await switchToMainPage(driver); } catch { /* ignore */ }
      await saveDiagnostics(driver, "03-search-results");
      throw e;
    }
  });

  it("should seek the video when clicking a search result", async (t) => {
    skipIfBotBlocked(t);
    try {
      // Record current video time
      const timeBefore = await driver.executeScript(
        "return document.querySelector('video')?.currentTime || 0"
      );

      const results = await searchInIframe(driver, TEST_VIDEO.searchTerm);
      await results[0].click();

      // Switch back to main page to check video time
      await switchToMainPage(driver);

      // Wait for currentTime to change (the click sends a SKIP message to seek)
      await driver.wait(async () => {
        const timeAfter = await driver.executeScript(
          "return document.querySelector('video')?.currentTime || 0"
        );
        return Math.abs(timeAfter - timeBefore) > 1;
      }, 10000, "Video currentTime did not change after clicking search result");
    } catch (e) {
      try { await switchToMainPage(driver); } catch { /* ignore */ }
      await saveDiagnostics(driver, "04-seek-on-click");
      throw e;
    }
  });

  // NOTE: this verifies the Copy-transcript item RENDERS correctly inside
  // YouTube's real popup DOM. It does not verify the extension's own
  // auto-injection: a WebDriver click never sets off the extension's
  // popup-observer path (confirmed headed and headless — only a genuine human
  // click does, verified manually), and the fallback below uses a test-side
  // reimplementation of the injection. Real auto-injection coverage is manual.
  it("should render a 'Copy transcript' item correctly in the three-dot menu", async (t) => {
    skipIfBotBlocked(t);
    try {
      // Make sure we're on the main page
      await switchToMainPage(driver);

      // This test needs the below-player page content. Hydration reliably
      // completes within ~23s (we wait 60s + a reload), so a miss here is a
      // real anomaly worth failing on, not headless noise.
      if (!(await ensureWatchPageHydrated(driver))) {
        await saveDiagnostics(driver, "05-skeleton-page");
        assert.fail("YouTube watch page failed to hydrate within the wait + reload budget");
      }

      // Close the search iframe first (if open) so it doesn't block clicks
      await driver.executeScript(`
        const iframe = document.getElementById('YTSEARCH_IFRAME');
        if (iframe) iframe.style.display = 'none';
      `);
      await driver.sleep(300);

      const popupOpen = await openVideoMenu(driver);
      if (!popupOpen) {
        // Opening the three-dot menu is pure YouTube machinery (the extension
        // only reacts after the dropdown appears). Some headless sessions get
        // an arm where the button is inert across all click strategies —
        // environment noise, same category as bot challenges.
        await saveDiagnostics(driver, "05-menu-inert");
        t.skip("YouTube's own three-dot menu did not open this session — not an extension bug");
        return;
      }

      // A WebDriver click doesn't trigger the extension's auto-injection, so
      // inject the item ourselves to verify it renders correctly in YouTube's
      // popup. (If a future change makes auto-injection WebDriver-reachable,
      // this becomes a no-op and the item will already be present.)
      const autoInjected = await driver.executeScript(
        "return !!document.querySelector('#yt-copy-transcript-item')"
      );
      if (!autoInjected) {
        await injectCopyTranscriptMenuItem(driver);
      }

      const copyItem = await waitForElement(
        driver,
        "#yt-copy-transcript-item",
        5000
      );
      assert.ok(copyItem, "Copy transcript menu item should be injected");

      const isDisplayed = await copyItem.isDisplayed();
      assert.ok(isDisplayed, "Copy transcript menu item should be visible");

      // Verify it has the expected label text
      const text = await copyItem.getText();
      assert.ok(
        text.toLowerCase().includes("copy transcript"),
        `Menu item should contain "Copy transcript", got: "${text}"`
      );

      // Close the menu by pressing Escape
      await driver.executeScript(
        'document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))'
      );
    } catch (e) {
      await saveDiagnostics(driver, "05-copy-transcript-menu");
      throw e;
    }
  });

  // Runs before the already-open-panel test below, which fills the
  // extension's transcript cache: with a cached transcript nothing is scraped.
  it("should close the transcript panel it opened when the transcript never loads", async (t) => {
    skipIfBotBlocked(t);
    try {
      await switchToMainPage(driver);

      if (!(await ensureWatchPageHydrated(driver))) {
        await saveDiagnostics(driver, "06-skeleton-page");
        assert.fail("YouTube watch page failed to hydrate within the wait + reload budget");
      }

      const stateBefore = await getTranscriptPanelState(driver);
      await delayTranscriptPanelRequests(driver, null);
      await driver.executeScript(`
        const expandedPanels = () => [...document.querySelectorAll('ytd-engagement-panel-section-list-renderer')]
          .filter((panel) => panel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
        const expandedBefore = new Set(expandedPanels());
        window.__e2ePanelExpanded = false;
        window.__e2ePanelObserver = new MutationObserver(() => {
          if (expandedPanels().some((panel) => !expandedBefore.has(panel))) window.__e2ePanelExpanded = true;
        });
        window.__e2ePanelObserver.observe(document.body, {
          subtree: true, childList: true, attributes: true, attributeFilter: ['visibility'],
        });
      `);
      const result = await requestTranscriptFromExtension(driver);
      assert.ok(!result.error, `Transcript request failed: ${result.error}`);
      assert.strictEqual(result.cues.length, 0, "No cues expected while the transcript request is stalled");

      const [stalledRequests, panelExpanded] = await driver.executeScript(`
        window.__e2ePanelObserver.disconnect();
        return [window.__e2eTranscriptPanelRequests, window.__e2ePanelExpanded];
      `);
      assert.ok(stalledRequests > 0, "The extension should have requested the transcript panel");
      assert.ok(panelExpanded, "The extension should have expanded a panel");

      assertExtensionPanelClosed(stateBefore, await getTranscriptPanelState(driver));
    } catch (e) {
      await saveDiagnostics(driver, "06-close-stalled-transcript-panel");
      throw e;
    }
  });

  // Some page loads get a transcript button that opens the standalone
  // PAmodern_transcript_view panel instead of the combined one, and that panel
  // has no close button until its contents load. The click hook opens it with
  // YouTube's own command, which doesn't request the contents, so it stays in
  // that loading state.
  it("should close a loading standalone modern transcript panel that has no close button", async (t) => {
    skipIfBotBlocked(t);
    try {
      await switchToMainPage(driver);
      // Reload to drop the previous test's stalled request and fetch wrapper.
      if (!(await reloadVideo(driver, t, TEST_VIDEO.url, "06b-skeleton-page"))) return;

      // The engagement panels can render after the page counts as hydrated.
      await waitForElement(
        driver,
        'ytd-engagement-panel-section-list-renderer[target-id="PAmodern_transcript_view"]',
        15000
      ).catch(() => {});
      const stateBefore = await getTranscriptPanelState(driver);
      const hasStandalonePanel = await driver.executeScript(`
        const panel = document.querySelector('ytd-engagement-panel-section-list-renderer[target-id="PAmodern_transcript_view"]');
        if (!panel) return false;
        window.__e2eStandalonePanel = panel;
        window.__e2eStandalonePanelHideActions = 0;
        panel.addEventListener('yt-action', (event) => {
          const visibility = event.detail?.args?.[0]?.changeEngagementPanelVisibilityAction?.visibility;
          if (visibility === 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN') window.__e2eStandalonePanelHideActions++;
        });
        const openStandalonePanel = (event) => {
          if (!event.target.closest('ytd-video-description-transcript-section-renderer button')) return;
          window.removeEventListener('click', openStandalonePanel, true);
          event.stopImmediatePropagation();
          event.preventDefault();
          panel.dispatchEvent(new CustomEvent('yt-action', { bubbles: true, composed: true, detail: {
            actionName: 'yt-change-engagement-panel-visibility-action',
            args: [{ changeEngagementPanelVisibilityAction: {
              targetId: 'PAmodern_transcript_view', visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
            } }],
            optionalAction: false,
            returnValue: [],
          } }));
          window.__e2eStandalonePanelExpanded = panel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
        };
        window.addEventListener('click', openStandalonePanel, true);
        return true;
      `);
      if (!hasStandalonePanel) {
        t.skip("YouTube served a page without the standalone transcript panel — not an extension bug");
        return;
      }

      const result = await requestTranscriptFromExtension(driver);
      assert.ok(!result.error, `Transcript request failed: ${result.error}`);
      assert.strictEqual(result.cues.length, 0, "No cues expected while the panel is loading");

      const [panelExpanded, hasCloseButton, hideActions] = await driver.executeScript(`
        return [
          window.__e2eStandalonePanelExpanded,
          !!window.__e2eStandalonePanel.querySelector('#visibility-button button'),
          window.__e2eStandalonePanelHideActions,
        ];
      `);
      assert.ok(panelExpanded, "The transcript button should have expanded the standalone panel");
      assert.ok(!hasCloseButton, "The loading standalone panel should have no close button");
      assert.strictEqual(hideActions, 1, "The extension should close the panel with YouTube's visibility action");

      assertExtensionPanelClosed(stateBefore, await getTranscriptPanelState(driver));
    } catch (e) {
      await saveDiagnostics(driver, "06b-close-headerless-transcript-panel");
      throw e;
    }
  });

  it("should leave an already open, still loading transcript panel open when scraping it", async (t) => {
    skipIfBotBlocked(t);
    try {
      await switchToMainPage(driver);
      // Reload to drop the previous tests' page patches.
      if (!(await reloadVideo(driver, t, TEST_VIDEO.url, "07-skeleton-page"))) return;

      // Load the extension's iframe first, so the scrape starts while the
      // user's panel is still loading.
      try {
        await switchToLoadedExtensionIframe(driver);
      } finally {
        await switchToMainPage(driver);
      }

      // The extension gives a panel it didn't open 10s to show transcript
      // markup; the delay plus YouTube's own latency must fit inside that.
      await delayTranscriptPanelRequests(driver, 4000);
      const openResult = await openTranscriptPanelFromPage();
      assert.ok(openResult.ok, `Failed to open transcript panel: ${openResult.error}`);

      // Otherwise the extension would just find a loaded transcript panel,
      // and this test would not exercise the loading case at all.
      const [delayedRequests, stillLoading] = await driver.executeScript(`
        const panel = document.querySelector('[data-e2e-transcript-panel]');
        return [
          window.__e2eTranscriptPanelRequests,
          !!panel && !panel.querySelector('transcript-segment-view-model, ytd-transcript-segment-renderer'),
        ];
      `);
      assert.ok(delayedRequests > 0, "Opening the panel should have requested its contents");
      assert.ok(stillLoading, "The panel should still be loading when the extension scrapes it");

      const result = await requestTranscriptFromExtension(driver);
      assert.ok(!result.error, `Transcript request failed: ${result.error}`);
      assert.ok(result.cues.length > 0, `Expected transcript cues once the panel loads, got ${result.cues.length}`);

      const stateAfter = await getTranscriptPanelState(driver);
      assert.strictEqual(
        stateAfter.transcriptPanelCount,
        1,
        `The user's transcript panel should stay open and visible, got: ${JSON.stringify(stateAfter)}`
      );
    } catch (e) {
      await saveDiagnostics(driver, "07-keep-user-transcript-panel");
      throw e;
    }
  });
});

// The search tests in the first suite use mock subtitles, and its real-scraper
// tests assert panel handling rather than the scraped cues. This suite checks
// the cues' text and timestamps and holds the tests that need YouTube's
// combined "In this video" panel, on a video whose transcript renders reliably
// in headless Firefox (YouTube serves it the modern segment UI,
// transcript-segment-view-model, rather than the old one).
describe("Modern Transcript UI", { timeout: 600000 }, () => {
  let driver;
  let skipReason = null;

  function skipIfBotBlocked(ctx) {
    if (skipReason) {
      ctx.skip(`${skipReason} — skipping (not an extension bug)`);
    }
  }

  before(async () => {
    const extensionPath = buildExtension();
    driver = await launchFirefoxWithExtension(extensionPath);
    await openYouTubeVideo(driver, TEST_VIDEO_MODERN_UI.url);
    if (driver._botChallengeDetected) {
      skipReason = "YouTube bot challenge detected";
      await saveDiagnostics(driver, "10-bot-challenge-modern");
    } else if (driver._navigationTimedOut) {
      skipReason = "YouTube navigation timed out";
      await saveDiagnostics(driver, "10-navigation-timeout-modern");
    }
  });

  after(async () => {
    if (driver) {
      await driver.quit().catch(() => {});
    }
  });

  it("should scrape transcript cues with timestamps", async (t) => {
    skipIfBotBlocked(t);
    try {
      // The transcript button lives in the video description, which needs
      // the watch page hydrated. Hydration reliably completes within ~23s
      // (we wait 60s + a reload), so a miss here is worth failing on.
      if (!(await ensureWatchPageHydrated(driver))) {
        await saveDiagnostics(driver, "11-skeleton-page");
        assert.fail("YouTube watch page failed to hydrate within the wait + reload budget");
      }

      // Without the button the extension returns no cues at once, which
      // would look like a broken scraper.
      await waitForElement(driver, "ytd-video-description-transcript-section-renderer button", 15000);

      const stateBefore = await getTranscriptPanelState(driver);
      const result = await requestTranscriptFromExtension(driver);
      assert.ok(!result.error, `Transcript request failed: ${result.error}`);

      const { cues } = result;
      assert.ok(cues.length > 0, "The extension should have scraped transcript cues");
      assert.ok(cues.every((cue) => cue.text?.trim()), "Every cue should have text");
      // The scraper maps a missing timestamp to 0, so a broken timestamp
      // selector shows up as every cue starting at 0.
      assert.ok(
        cues.some((cue) => cue.startMs > 0),
        `Cues should carry timestamps, got: ${JSON.stringify(cues.slice(0, 3))}`
      );
      assert.ok(
        cues.every((cue, i) => i === 0 || cue.startMs >= cues[i - 1].startMs),
        "Cue start times should not decrease"
      );

      assertExtensionPanelClosed(stateBefore, await getTranscriptPanelState(driver));
    } catch (e) {
      await saveDiagnostics(driver, "11-modern-transcript-scrape");
      throw e;
    }
  });

  // A second scrape only goes wrong on a panel it can't recognise while it
  // loads, such as the combined "In this video" panel this video opens.
  it("should share one scrape between overlapping transcript requests", async (t) => {
    skipIfBotBlocked(t);
    try {
      await switchToMainPage(driver);
      // Reload to drop the transcript the previous test cached.
      if (!(await reloadVideo(driver, t, TEST_VIDEO_MODERN_UI.url, "12-skeleton-page"))) return;
      await waitForElement(driver, "ytd-video-description-transcript-section-renderer button", 15000);

      const stateBefore = await getTranscriptPanelState(driver);
      // Keeps the panel spinner-only when the second request arrives, as when
      // "Copy transcript" is clicked while a search is still loading.
      await delayTranscriptPanelRequests(driver, 4000);
      await driver.executeScript(`
        window.__e2eTranscriptButtonClicks = 0;
        document.addEventListener('click', (event) => {
          if (event.target.closest?.('ytd-video-description-transcript-section-renderer button')) {
            window.__e2eTranscriptButtonClicks++;
          }
        }, true);
      `);

      const results = await requestTranscriptsFromExtension(driver, 2, 1000);
      for (const result of results) {
        assert.ok(!result.error, `Transcript request failed: ${result.error}`);
        assert.ok(result.cues.length > 0, `Each request should get the transcript, got: ${results.map((r) => r.cues?.length)}`);
      }

      const [delayedRequests, clicks] = await driver.executeScript(
        "return [window.__e2eTranscriptPanelRequests, window.__e2eTranscriptButtonClicks]"
      );
      assert.ok(delayedRequests > 0, "Opening the panel should have requested its contents");
      assert.strictEqual(clicks, 1, "Overlapping requests should click the transcript button once");

      assertExtensionPanelClosed(stateBefore, await getTranscriptPanelState(driver));
    } catch (e) {
      await saveDiagnostics(driver, "12-overlapping-transcript-requests");
      throw e;
    }
  });
});
